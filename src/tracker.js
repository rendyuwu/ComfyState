import { MODULE, TOOLS, outfitsAt, applyToolCalls, buildPositivePrompt, visibleOutfit, fillWorkflow, workflowValues } from "./state.js";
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

// By identity, not send_date alone: legacy (minute precision) and imported
// chats share send_dates. A changed send_date means a swipe or continue.
function locate(msg, sendDate) {
    const index = ctx().chat.indexOf(msg);
    return index >= 0 && msg.send_date === sendDate ? index : -1;
}

/** Card(s) and persona for the seeding pass, when no NPC is registered yet. */
async function seedSources() {
    const c = ctx();
    if (c.groupId) await c.unshallowGroupMembers(c.groupId);
    else await c.unshallowCharacter(c.characterId);
    const fields = c.getCharacterCardFields();
    let card = fields.description.trim();
    if (c.groupId) {
        const group = c.groups.find((g) => g.id === c.groupId);
        card = (group?.members ?? [])
            .map((avatar) => c.characters.find((ch) => ch.avatar === avatar))
            .filter(Boolean)
            // {{char}} in a member's card means that member, not the current speaker.
            .map((ch) => `### ${ch.name}\n${c.substituteParams(ch.description ?? "", { name2Override: ch.name }).trim()}`)
            .join("\n\n");
    }
    return { card, persona: fields.persona.trim() };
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
 * One tracker run for `msg`, as it was when the run was queued (`sendDate`).
 * @param {{ image: "always" | "if-none" | "rerun" }} opts  "if-none" = continue path: no second
 *   image, and user[] is carried over from the pre-continue patch whatever its stamp.
 */
async function track(msg, sendDate, runEpoch, { image }) {
    const { signal } = controller;
    const s = getSettings();
    if (locate(msg, sendDate) < 0) return;
    const mes = msg.mes;

    const npcs = getNpcs();
    const seed = Object.values(npcs).some((n) => !n.blocked) ? null : await seedSources();
    if (runEpoch !== epoch) return;
    let c = ctx();
    let index = locate(msg, sendDate);
    if (index < 0) return;
    const outfits = outfitsAt(c.chat, index - 1);
    let prev = null;
    for (let i = index - 1; i >= 0 && !prev; i--) if (!c.chat[i].is_system && c.chat[i].mes) prev = c.chat[i];

    const user = buildUserBlock({ npcs, outfits, seed, prev, msg });
    const [known, { calls, warning }] = await Promise.all([
        knownTags(),
        callTools(s, { system: ctx().substituteParams(s.system_prompt), user, tools: TOOLS, signal }),
    ]);

    // The chat, the message or its text may have changed while the LLM ran.
    if (runEpoch !== epoch) return;
    c = ctx();
    index = locate(msg, sendDate);
    if (index < 0 || msg.mes !== mes) {
        console.warn("[ComfyState] Message changed while tracking; result dropped. Use Re-run.");
        return;
    }
    if (warning) toastr.error(warning, "ComfyState");

    const messageText = [prev?.mes, mes].filter(Boolean).join("\n");
    const seedText = seed ? `${seed.card}\n${seed.persona}` : "";
    const result = applyToolCalls(calls, { npcs, outfits, messageText, seedText, known });
    for (const add of result.npcAdds) {
        npcs[add.key] = { name: add.name, appearance: add.appearance, lora: "", blocked: false };
    }

    // user[] belongs to the editor: keep it when the old patch is this version
    // of the message, or when this is a continue of it.
    const old = msg.extra?.[MODULE];
    const keepUser = image === "if-none" || old?.send_date === msg.send_date;
    msg.extra ??= {};
    msg.extra[MODULE] = { send_date: msg.send_date, ops: result.ops, user: keepUser ? old?.user ?? [] : [] };
    await c.saveChat();
    if (runEpoch !== epoch) return;
    onChange();

    if (!result.image) {
        if (image === "rerun") toastr.info("The LLM did not ask for an image.", "ComfyState");
        return;
    }
    if (image === "if-none" && msg.extra.media?.length) return;
    enqueueImage(msg, result.image, runEpoch);
}

function enqueueTrack(msg, opts) {
    const runEpoch = epoch;
    const sendDate = msg.send_date;
    trackerQueue(() => (runEpoch === epoch ? track(msg, sendDate, runEpoch, opts) : null)).catch((err) => fail(err, runEpoch));
}

/** Renders one image for the message and attaches it the way the built-in SD extension does. */
function enqueueImage(msg, { characters, visible, scene, ar }, runEpoch = epoch) {
    const sendDate = msg.send_date;
    comfyQueue(async () => {
        if (runEpoch !== epoch) return;
        const { signal } = controller;
        const s = getSettings();
        const known = await knownTags();
        let index = locate(msg, sendDate);
        if (index < 0) return;

        const npcs = getNpcs();
        const chars = characters.filter((k) => npcs[k] && !npcs[k].blocked);
        const outfits = outfitsAt(ctx().chat, index);
        // Images made before visible outfits existed have no `visible`: their outfits were already visible-only.
        if (visible) {
            const unknown = [];
            for (const k of chars) {
                const shown = visibleOutfit(outfits[k], visible[k], known);
                if (shown === null) unknown.push(npcs[k].name);
                else outfits[k] = shown;
            }
            if (unknown.length) {
                toastr.warning(`No usable visible outfit for ${unknown.join(", ")}; image skipped. Use Re-run.`, "ComfyState");
                return;
            }
        }
        const positive = buildPositivePrompt(s.prepend_prompt, chars, npcs, outfits, scene);
        const [width, height] = SIZES[ar] ?? SIZES.portrait;
        const seed = Math.floor(Math.random() * 2 ** 32);
        const text = s.workflow.trim() || (await loadDefaultWorkflowText());
        let template;
        try {
            template = JSON.parse(text);
        } catch (err) {
            throw new Error(`Workflow is not valid JSON: ${err.message}`);
        }
        const workflow = fillWorkflow(template, workflowValues(s, { positive, width, height, seed }));
        const url = await render(s, workflow, { signal });

        if (runEpoch !== epoch) return;
        const c = ctx();
        index = locate(msg, sendDate);
        if (index < 0) return;
        const extra = (msg.extra ??= {});
        if (!Array.isArray(extra.media)) extra.media = [];
        if (!extra.media.length && !extra.media_display) extra.media_display = "gallery";
        extra.inline_image = !(extra.media.length && !extra.inline_image);
        extra.media.push({
            url, type: "image", source: "generated", title: positive,
            [MODULE]: { characters: chars, visible, scene, ar, seed },
        });
        extra.media_index = extra.media.length - 1;
        c.appendMediaToMessage(msg, $(`#chat .mes[mesid="${index}"]`));
        await c.saveChat();
    }).catch((err) => fail(err, runEpoch));
}

function fail(err, runEpoch) {
    if (runEpoch !== epoch) return; // aborted by a chat change
    console.error("[ComfyState]", err);
    toastr.error(err.message, "ComfyState");
}

/** Re-run button: like continue, but always illustrates and honours the patch stamp for user[]. */
export function rerun(index) {
    const message = ctx().chat[index];
    if (message) enqueueTrack(message, { image: "rerun" });
}

/** New image button: no LLM; reuse the last image's characters/visible/scene/ar with the outfits at that message. */
export function newImage(index) {
    const message = ctx().chat[index];
    const last = message?.extra?.media?.findLast((m) => m[MODULE])?.[MODULE];
    if (!last) {
        toastr.info("This message has no ComfyState image to redo yet. Use Re-run.", "ComfyState");
        return;
    }
    enqueueImage(message, last);
}

function onRendered(index, type) {
    const s = getSettings();
    const message = ctx().chat[index];
    if (!s.enabled || !s.llm_url || !s.llm_model) return;
    if (!message || message.is_user || message.is_system || !message.mes) return;
    // Already tracked. An editor-only patch has no ops and does not count.
    const patch = message.extra?.[MODULE];
    if (patch?.send_date === message.send_date && Array.isArray(patch.ops)) return;
    // Not awaited: ST awaits listeners inside Generate, which would lock the composer.
    enqueueTrack(message, { image: ["continue", "append", "appendFinal"].includes(type) ? "if-none" : "always" });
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
