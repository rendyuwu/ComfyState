import { MODULE, TOOLS, outfitsAt, applyToolCalls, buildPositivePrompt, fillWorkflow } from "./state.js";
import { getSettings } from "./settings.js";
import { callTools } from "./llm.js";
import { makeQueue, render, SIZES } from "./comfy.js";

const ctx = () => SillyTavern.getContext();

// Tracker runs serially so message N+1 sees N's patch; renders get their own
// chain so the LLM never waits on the GPU.
const trackerQueue = makeQueue();
const comfyQueue = makeQueue();
let epoch = 0;
let controller = new AbortController();
let onChange = () => {};

let tagsPromise = null;
/** Danbooru general tags in popularity order, or null when the file is missing. */
export function knownTags() {
    return (tagsPromise ??= fetch(new URL("../data/tags.txt", import.meta.url))
        .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
        })
        .then((text) => new Set(text.split("\n").filter(Boolean)))
        .catch((err) => {
            console.warn("[ComfyState] Tag list unavailable, tags are not checked:", err.message);
            return null;
        }));
}

let defaultWorkflow = null;
export function loadDefaultWorkflowText() {
    return (defaultWorkflow ??= fetch(new URL("../workflows/default.json", import.meta.url)).then((res) => {
        if (!res.ok) throw new Error(`Default workflow missing (HTTP ${res.status})`);
        return res.text();
    }));
}

export function getNpcs() {
    const metadata = ctx().chatMetadata;
    return (metadata[MODULE] ??= { npcs: {} }).npcs;
}

function findIndex(sendDate) {
    return ctx().chat.findIndex((m) => m.send_date === sendDate);
}

function substitute(text) {
    const c = ctx();
    return typeof c.substituteParams === "function" ? c.substituteParams(text) : text;
}

/** Card(s) and persona for the seeding pass, when no NPC is registered yet. */
async function seedSources() {
    const c = ctx();
    try {
        if (c.groupId) await c.unshallowGroupMembers?.(c.groupId);
        else if (c.characterId !== undefined) await c.unshallowCharacter?.(c.characterId);
    } catch (err) {
        console.warn("[ComfyState] Could not load the full card:", err);
    }
    let fields = {};
    try {
        fields = c.getCharacterCardFields?.() ?? {};
    } catch { /* raw card below */ }
    let card;
    if (c.groupId) {
        const group = c.groups.find((g) => g.id === c.groupId);
        card = (group?.members ?? [])
            .map((avatar) => c.characters.find((ch) => ch.avatar === avatar))
            .filter(Boolean)
            .map((ch) => `### ${ch.name}\n${substitute(ch.description ?? "").trim()}`)
            .join("\n\n");
    } else {
        card = fields.description?.trim() || substitute(c.characters[c.characterId]?.description ?? "").trim();
    }
    const persona = fields.persona?.trim() || substitute(c.powerUserSettings?.persona_description ?? "").trim();
    return { card, persona };
}

function buildUserBlock({ npcs, outfits, seed, prev, msg }) {
    const lines = Object.entries(npcs)
        .filter(([, n]) => !n.blocked)
        .map(([key, n]) => `- ${n.name} | appearance: ${n.appearance} | outfit: ${outfits[key] || "(unknown)"}`);
    const parts = [`## NPC STATE\n${lines.join("\n") || "(none yet)"}`];
    if (seed) parts.push(`## CHARACTER CARD\n${seed.card}`, `## PERSONA\n${seed.persona}`);
    if (prev) parts.push(`## PREVIOUS MESSAGE (${prev.name})\n${prev.mes}`);
    parts.push(`## NEW MESSAGE (${msg.name})\n${msg.mes}`);
    return parts.join("\n\n");
}

/**
 * One tracker run for the message with this send_date.
 * @param {{ image: "always" | "if-none" | "rerun" }} opts  "if-none" = continue path (no second image);
 *   "rerun" = Re-run button. Both carry user[] from the old patch whatever its stamp.
 */
async function track(sendDate, { image }) {
    const runEpoch = epoch;
    const { signal } = controller;
    const s = getSettings();
    let c = ctx();
    let index = findIndex(sendDate);
    if (index < 0) return;
    const msg = c.chat[index];
    const mes = msg.mes;

    const npcs = getNpcs();
    const outfits = outfitsAt(c.chat, index - 1);
    const seed = Object.values(npcs).some((n) => !n.blocked) ? null : await seedSources();
    let prev = null;
    for (let i = index - 1; i >= 0 && !prev; i--) if (!c.chat[i].is_system && c.chat[i].mes) prev = c.chat[i];

    const user = buildUserBlock({ npcs, outfits, seed, prev, msg });
    const [known, { calls, warning }] = await Promise.all([
        knownTags(),
        callTools(s, { system: substitute(s.system_prompt), user, tools: TOOLS, signal }),
    ]);

    // The chat, the message or its text may have changed while the LLM ran.
    if (runEpoch !== epoch) return;
    c = ctx();
    index = findIndex(sendDate);
    if (index < 0 || c.chat[index].mes !== mes) {
        console.warn("[ComfyState] Message changed while tracking; result dropped. Use Re-run.");
        return;
    }
    if (warning) toastr.error(warning, "ComfyState");

    const messageText = [prev?.mes, mes].filter(Boolean).join("\n");
    const seedText = seed ? `${seed.card}\n${seed.persona}` : "";
    const freshNpcs = getNpcs();
    const result = applyToolCalls(calls, { npcs: freshNpcs, messageText, seedText, known });
    for (const add of result.npcAdds) {
        freshNpcs[add.key] = { name: add.name, appearance: add.appearance, lora: "", blocked: false };
    }

    // user[] belongs to the editor: keep it when the old patch is this version
    // of the message, or when this is a continue/re-run of it.
    const target = c.chat[index];
    const old = target.extra?.[MODULE];
    const keepUser = image === "if-none" || image === "rerun" || old?.send_date === target.send_date;
    target.extra ??= {};
    target.extra[MODULE] = { send_date: target.send_date, ops: result.ops, user: keepUser ? old?.user ?? [] : [] };
    await c.saveChat();
    onChange();

    if (!result.image) {
        if (image === "rerun") toastr.info("The LLM did not ask for an image.", "ComfyState");
        return;
    }
    if (image === "if-none" && target.extra.media?.length) return;
    enqueueImage(sendDate, result.image);
}

function enqueueTrack(sendDate, opts) {
    const runEpoch = epoch;
    trackerQueue(() => (runEpoch === epoch ? track(sendDate, opts) : null)).catch((err) => fail(err, runEpoch));
}

/** Renders one image for the message and attaches it the way the built-in SD extension does. */
export function enqueueImage(sendDate, { characters, scene, ar }) {
    const runEpoch = epoch;
    comfyQueue(async () => {
        if (runEpoch !== epoch) return;
        const { signal } = controller;
        const s = getSettings();
        let index = findIndex(sendDate);
        if (index < 0) return;

        const npcs = getNpcs();
        const chars = characters.filter((k) => npcs[k] && !npcs[k].blocked);
        const positive = buildPositivePrompt(s.prepend_prompt, chars, npcs, outfitsAt(ctx().chat, index), scene);
        const [width, height] = SIZES[ar] ?? SIZES.portrait;
        const seed = Math.floor(Math.random() * 2 ** 32);
        let template;
        try {
            template = JSON.parse(s.workflow.trim() || (await loadDefaultWorkflowText()));
        } catch (err) {
            throw new Error(`Workflow is not valid JSON: ${err.message}`);
        }
        const workflow = fillWorkflow(template, {
            POSITIVE_PROMPT: positive, NEGATIVE_PROMPT: s.negative_prompt, WIDTH: width, HEIGHT: height, SEED: seed,
        });
        const url = await render(s, workflow, { signal });

        if (runEpoch !== epoch) return;
        const c = ctx();
        index = findIndex(sendDate);
        if (index < 0) return;
        const message = c.chat[index];
        const extra = (message.extra ??= {});
        if (!Array.isArray(extra.media)) extra.media = [];
        if (!extra.media.length && !extra.media_display) extra.media_display = "gallery";
        extra.inline_image = !(extra.media.length && !extra.inline_image);
        extra.media.push({
            url, type: "image", source: "generated", title: positive,
            [MODULE]: { characters: chars, scene, ar, seed },
        });
        extra.media_index = extra.media.length - 1;
        c.appendMediaToMessage(message, $(`#chat .mes[mesid="${index}"]`));
        await c.saveChat();
    }).catch((err) => fail(err, runEpoch));
}

function fail(err, runEpoch) {
    if (runEpoch !== epoch) return; // aborted by a chat change
    console.error("[ComfyState]", err);
    toastr.error(err.message, "ComfyState");
}

/** Re-run button: same path as continue, but always illustrates. */
export function rerun(index) {
    const sendDate = ctx().chat[index]?.send_date;
    if (sendDate) enqueueTrack(sendDate, { image: "rerun" });
}

/** New image button: no LLM; reuse the last image's characters/scene/ar with today's outfits. */
export function newImage(index) {
    const message = ctx().chat[index];
    const last = message?.extra?.media?.findLast((m) => m[MODULE])?.[MODULE];
    if (!last) {
        toastr.info("This message has no ComfyState image to redo yet. Use Re-run.", "ComfyState");
        return;
    }
    enqueueImage(message.send_date, last);
}

function onRendered(index, type) {
    const message = ctx().chat[index];
    if (!getSettings().enabled || !message || message.is_user || message.is_system || !message.mes) return;
    if (message.extra?.[MODULE]?.send_date === message.send_date) return; // already tracked
    // Not awaited: ST awaits listeners inside Generate, which would lock the composer.
    enqueueTrack(message.send_date, { image: ["continue", "append", "appendFinal"].includes(type) ? "if-none" : "always" });
}

function onChatChanged() {
    epoch++;
    controller.abort();
    controller = new AbortController();
}

export function initTracker(hooks) {
    onChange = hooks.onChange;
    const { eventSource, event_types } = ctx();
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, onRendered);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
}
