import { MODULE, TOOLS, outfitsAt, applyToolCalls, buildPositivePrompt, visibleOutfit, fillWorkflow, workflowValues, parseTags } from "./state.js";
import { getSettings, systemPrompt } from "./settings.js";
import { callTools } from "./llm.js";
import { makeQueue, render, sleep, SIZES } from "./comfy.js";
import { keepShown } from "./images.js";

const ctx = () => SillyTavern.getContext();
const NO_IMAGE_TOOLS = TOOLS.filter((t) => t.name !== "generate_image");
const NO_IMAGE_NOTE = "## NOTE\nThe NEW MESSAGE already has an image: do not call generate_image.";

// Tracker runs serially so message N+1 sees N's patch; renders get their own
// chain so the LLM never waits on the GPU.
const trackerQueue = makeQueue();
const comfyQueue = makeQueue();
let epoch = 0;
let controller = new AbortController();
let onChange = () => {};

const RETRIES = 2; // ponytail: fixed 3 attempts with 2s/4s backoff; a setting if some endpoint needs more

/** Runs `task`; an error marked `retryable` (network, timeout, overload, 5xx) gets RETRIES more tries. */
async function retry(task, signal, say) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await task();
        } catch (err) {
            if (!err?.retryable || attempt > RETRIES || signal.aborted) throw err;
            say(`${err.message} Retry ${attempt}/${RETRIES}…`);
            await sleep(2000 * attempt, signal);
        }
    }
}

/** A sticky toast while `task(say)` runs, so slow work never looks like nothing happens; `say` replaces its text. */
async function withStatus(text, task) {
    const $toast = toastr.info(text, "ComfyState", { timeOut: 0, extendedTimeOut: 0, tapToDismiss: false });
    try {
        return await task((t) => $toast.find(".toast-message").text(t));
    } finally {
        toastr.clear($toast, { force: true }); // force: a hovered toast ignores a plain clear
    }
}

let tagsPromise = null;
/** Danbooru general tags (most-used first) and their aliases, each mapped to its tag; null when the file is missing. */
export function knownTags() {
    return (tagsPromise ??= fetch(new URL("../data/tags.txt", import.meta.url))
        .then((res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.text();
        })
        .then(parseTags)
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
    const npcs = (metadata[MODULE] ??= { npcs: {} }).npcs;
    // Delete used to leave a `blocked` entry that kept the name out for good; those are deleted now.
    for (const [key, npc] of Object.entries(npcs)) if (npc.blocked) delete npcs[key];
    return npcs;
}

// By identity, not send_date alone: legacy (minute precision) and imported
// chats share send_dates. A changed send_date means a swipe or continue.
function locate(msg, sendDate) {
    const index = ctx().chat.indexOf(msg);
    return index >= 0 && msg.send_date === sendDate ? index : -1;
}

/** Card(s) and persona for the seeding pass, when no NPC is registered yet. */
export async function seedSources() {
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

function npcState(npcs, outfits) {
    const lines = Object.entries(npcs)
        .map(([key, n]) => `- ${n.name}${n.gender ? ` | gender: ${n.gender}` : ""} | appearance: ${n.appearance} | outfit: ${outfits[key] || "(unknown)"}`);
    return `## NPC STATE\n${lines.join("\n") || "(none yet)"}`;
}

/**
 * The message before `index`; for the first AI reply, also the greeting(s) before the first user
 * message. Greetings are never tracked, so their clothes reach NPC STATE through this turn.
 */
export function previousMessages(chat, index) {
    const said = (m) => !m.is_system && m.mes;
    const prev = chat.slice(0, index).findLast(said);
    if (!prev) return [];
    const firstUser = chat.findIndex((m) => m.is_user && !m.is_system);
    const firstReply = firstUser >= 0 && firstUser < index && !chat.slice(firstUser, index).some((m) => !m.is_user && !m.is_system);
    const greetings = firstReply ? chat.slice(0, firstUser).filter((m) => said(m) && m !== prev) : [];
    return [...greetings, prev];
}

// WORLD INFO first and alone: activated lore often repeats between messages, so its cache entry is reused.
function buildUserBlocks({ npcs, outfits, seed, lore, prev, msg }) {
    const parts = [npcState(npcs, outfits)];
    if (seed) parts.push(`## CHARACTER CARD\n${seed.card}`, `## PERSONA\n${seed.persona}`);
    for (const p of prev) parts.push(`## PREVIOUS MESSAGE (${p.name})\n${p.mes}`);
    parts.push(`## NEW MESSAGE (${msg.name})\n${msg.mes}`);
    return [lore && `## WORLD INFO\n${lore}`, parts.join("\n\n")].filter(Boolean);
}

/** Lorebook text ST would activate at `index`. Dry run: no events, sticky/cooldown state untouched. */
async function worldInfo(index) {
    const c = ctx();
    const scan = c.chat.slice(0, index + 1).filter((m) => !m.is_system && m.mes).map((m) => m.mes).reverse();
    if (!scan.length) return "";
    const r = await c.getWorldInfoPrompt(scan, Number(c.maxContext) || 4096, true);
    return [r.worldInfoBefore, r.worldInfoAfter, ...r.anBefore, ...r.anAfter, ...r.worldInfoDepth.flatMap((d) => d.entries)]
        .map((t) => t.trim()).filter(Boolean).join("\n\n");
}

/** Every enabled entry in the lorebooks ST scans for this chat (global, character, chat, persona), activated or not. */
export async function allWorldInfo() {
    // ponytail: whole lorebooks, no token budget; cap it if a huge lorebook overflows the tracker's context
    const { getSortedEntries, world_info } = await import("../../../../world-info.js");
    const c = ctx();
    const entries = await getSortedEntries();
    if (c.groupId) {
        // A group has no current character outside a generation, so ST leaves the members' lorebooks out.
        const seen = new Set(entries.map((e) => e.world));
        const members = c.groups.find((g) => g.id === c.groupId)?.members ?? [];
        const books = members.flatMap((avatar) => [
            c.characters.find((ch) => ch.avatar === avatar)?.data?.extensions?.world,
            ...(world_info.charLore?.find((l) => l.name === avatar.replace(/\.[^/.]+$/, ""))?.extraBooks ?? []),
        ]);
        for (const name of new Set(books)) {
            if (name && !seen.has(name)) entries.push(...Object.values((await c.loadWorldInfo(name))?.entries ?? {}));
        }
    }
    return entries
        .filter((e) => !e.disable)
        .map((e) => c.substituteParams(e.content ?? "").trim())
        .filter(Boolean)
        .join("\n\n");
}

/** A user-set outfit (editor or Sync): user[] of the last message's patch, which wins over the tracker's ops there. */
export function setUserOutfit(chat, key, outfit) {
    const message = chat.at(-1);
    if (!message) return;
    const extra = (message.extra ??= {});
    let patch = extra[MODULE];
    // No ops: an editor-only patch must not look tracked to the tracker's guard.
    if (patch?.send_date !== message.send_date) patch = extra[MODULE] = { send_date: message.send_date, user: [] };
    patch.user = [...patch.user.filter((op) => op.name !== key), { name: key, outfit }];
}

const SYNC_MESSAGES = 10;
const SYNC_TASK = `## TASK
Sync, no image. RECENT MESSAGES stand in for PREVIOUS MESSAGE and NEW MESSAGE; the last one is now.
- Call add_npc for every named character in CHARACTER CARD, PERSONA, WORLD INFO or RECENT MESSAGES who is missing from NPC STATE, whether or not they are in the scene now. Sync seeds the whole cast ahead of time: never skip someone for being absent, offscreen or only mentioned. Skip only people without a name (someone's mother, a TV host).
- Their outfit is what RECENT MESSAGES show them wearing now; otherwise their CHARACTER CARD or WORLD INFO outfit. Evidence quotes RECENT MESSAGES or the line that describes them.
- Call set_outfit for a character in NPC STATE whose outfit RECENT MESSAGES contradict: other clothes worn now, or card or world info clothes the messages replace. Evidence quotes RECENT MESSAGES.`;

/** Sync button: registers every named character in the card(s), persona, every lorebook entry and last messages, and corrects outfits those messages contradict. No image. */
export function sync() {
    const runEpoch = epoch;
    return trackerQueue(() => withStatus("Syncing NPCs…", async (say) => {
        if (runEpoch !== epoch) return null;
        const { signal } = controller;
        const s = getSettings();
        const [seed, lore] = await Promise.all([seedSources(), allWorldInfo()]);
        if (runEpoch !== epoch) return null;
        let c = ctx();
        const npcs = getNpcs();
        const outfits = outfitsAt(c.chat, c.chat.length - 1);
        const recent = c.chat.filter((m) => !m.is_system && m.mes).slice(-SYNC_MESSAGES);
        // One uncached block: the whole lorebooks are not what tracking activates, and Sync rarely runs twice within
        // the hour, so a 1-hour write (2x input) of them would go unread.
        const user = [[
            npcState(npcs, outfits),
            `## CHARACTER CARD\n${seed.card}`,
            `## PERSONA\n${seed.persona}`,
            lore && `## WORLD INFO\n${lore}`,
            `## RECENT MESSAGES\n${recent.map((m) => `### ${m.name}\n${m.mes}`).join("\n\n")}`,
            SYNC_TASK,
        ].filter(Boolean).join("\n\n")];
        const [known, { calls, warning }] = await Promise.all([
            knownTags(),
            retry(() => callTools(s, { system: c.substituteParams(systemPrompt(s)), user, tools: NO_IMAGE_TOOLS, signal }), signal, say),
        ]);
        if (runEpoch !== epoch) return null;
        c = ctx();
        const result = applyToolCalls(calls, {
            npcs, outfits, messageText: recent.map((m) => m.mes).join("\n"), seedText: [seed.card, seed.persona, lore].join("\n"), known,
        });
        for (const { key, ...npc } of result.npcAdds) npcs[key] = { ...npc, lora: "" };
        for (const op of result.ops) setUserOutfit(c.chat, op.name, op.outfit);
        await c.saveChat();
        onChange();
        return { ...result, warning };
    }));
}

/**
 * One tracker run for `msg`, as it was when the run was queued (`sendDate`).
 * @param {{ image: "always" | "if-none" | "rerun" }} opts  "if-none" = continue path: no second
 *   image, and user[] is carried over from the pre-continue patch whatever its stamp.
 */
async function track(msg, sendDate, runEpoch, { image }, say) {
    const { signal } = controller;
    const s = getSettings();
    const scanIndex = locate(msg, sendDate);
    if (scanIndex < 0) return;
    const mes = msg.mes;

    const npcs = getNpcs();
    const [seed, lore] = await Promise.all([
        Object.keys(npcs).length ? null : seedSources(),
        worldInfo(scanIndex),
    ]);
    if (runEpoch !== epoch) return;
    let c = ctx();
    let index = locate(msg, sendDate);
    if (index < 0) return;
    const outfits = outfitsAt(c.chat, index - 1);
    // Kept editor edits win at render, so the LLM must pick visible_outfit tags from them.
    for (const op of keptUser(msg, image)) outfits[op.name] = op.outfit;
    const prev = previousMessages(c.chat, index);

    const user = buildUserBlocks({ npcs, outfits, seed, lore, prev, msg });
    // Continue of an illustrated message: no second image. Every tool stays, so the cached tools and system prompt
    // still match; the note goes in the last block, which is not cached, and keeps the model from planning one.
    if (image === "if-none" && msg.extra?.media?.length) user[user.length - 1] += `\n\n${NO_IMAGE_NOTE}`;
    const [known, { calls, warning }] = await Promise.all([
        knownTags(),
        retry(() => callTools(s, { system: ctx().substituteParams(systemPrompt(s)), user, tools: TOOLS, signal }), signal, say),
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

    const messageText = [...prev.map((p) => p.mes), mes].join("\n");
    const seedText = [seed?.card, seed?.persona, lore].filter(Boolean).join("\n");
    const result = applyToolCalls(calls, { npcs, outfits, messageText, seedText, known });
    for (const { key, ...npc } of result.npcAdds) npcs[key] = { ...npc, lora: "" };

    msg.extra ??= {};
    msg.extra[MODULE] = { send_date: msg.send_date, ops: result.ops, user: keptUser(msg, image) };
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

// user[] belongs to the editor: keep it when the old patch is this version
// of the message, or when this is a continue of it.
function keptUser(msg, image) {
    const old = msg.extra?.[MODULE];
    return image === "if-none" || old?.send_date === msg.send_date ? old?.user ?? [] : [];
}

function enqueueTrack(msg, opts) {
    const runEpoch = epoch;
    const sendDate = msg.send_date;
    trackerQueue(() => (runEpoch === epoch ? withStatus("Tracking outfits…", (say) => track(msg, sendDate, runEpoch, opts, say)) : null))
        .catch((err) => fail(err, runEpoch));
}

/** Renders one image for the message and attaches it the way the built-in SD extension does. */
function enqueueImage(msg, { characters, visible, count, scene, ar, rating, action }, runEpoch = epoch) {
    const sendDate = msg.send_date;
    comfyQueue(() => withStatus("Drawing the image…", async (say) => {
        if (runEpoch !== epoch) return;
        const { signal } = controller;
        const s = getSettings();
        const known = await knownTags();
        let index = locate(msg, sendDate);
        if (index < 0) return;

        const npcs = getNpcs();
        const chars = characters.filter((k) => npcs[k]);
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
        const positive = buildPositivePrompt(s.prepend_prompt, { characters: chars, count, scene, rating, action }, npcs, outfits);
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
        const url = await retry(() => render(s, workflow, { signal }), signal, say);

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
            [MODULE]: { characters: chars, visible, count, scene, ar, rating, action, seed },
        });
        extra.media_index = extra.media.length - 1;
        const $mes = $(`#chat .mes[mesid="${index}"]`);
        keepShown($mes[0]);
        c.appendMediaToMessage(msg, $mes);
        await c.saveChat();
    })).catch((err) => fail(err, runEpoch));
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

/** New image button: no LLM; reuse the last image's characters/visible/count/scene/ar with the outfits at that message. */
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
    // Greetings (new chat, group members, card edit) are the starting scenario: the first AI reply is the first turn.
    if (type === "first_message") return;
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
