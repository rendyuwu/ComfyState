import { MODULE } from "./state.js";
import { getSettings } from "./settings.js";
import { chatTurn } from "./llm.js";
import { getNpcs, knownTags, seedSources, allWorldInfo, setUserOutfit } from "./tracker.js";
import { GENERATOR_PROMPT, GEN_TOOLS, parseVocab, checkProposal, statsBlock, applyCast } from "./cast.js";

const ctx = () => SillyTavern.getContext();
const CAST_KEY = "comfystate_cast";
const GEN_MESSAGES = 10;

/** Accepted sheets in this chat: { name, sheet, anchor: { index } | null, created, ledgerKey } by NPC key. */
export function getCast() {
    return ((ctx().chatMetadata[MODULE] ??= { npcs: {} }).cast ??= {});
}

let vocab = null;

function loadVocab() {
    const get = async (file) => {
        const res = await fetch(new URL(`../data/${file}`, import.meta.url));
        if (!res.ok) throw new Error(`data/${file} missing (HTTP ${res.status})`);
        return res.text();
    };
    return (vocab ??= Promise.all([get("kinks.txt"), get("personalities.txt")])
        .then(([k, p]) => ({ kinks: parseVocab(k, "kinks.txt"), personalities: parseVocab(p, "personalities.txt") }))
        .catch((err) => {
            vocab = null;
            throw err;
        }));
}

// One thread per chat; the open chat's discussion is saved in its metadata between turns, so a reload keeps it.
const threads = new Map();

/** `chatId` must be the open chat: a thread not in memory yet starts from the copy saved in its metadata. */
export function getThread(chatId) {
    let t = threads.get(chatId);
    if (!t) threads.set(chatId, t = { messages: [], log: [], draft: null, ...structuredClone(ctx().chatMetadata[MODULE]?.gen), chatId, busy: false, abort: null });
    return t;
}

export function clearThread(chatId) {
    threads.delete(chatId);
    const meta = ctx().chatMetadata[MODULE];
    if (meta?.gen) {
        delete meta.gen;
        ctx().saveMetadata();
    }
}

// A copy, taken between turns: an autosave during a turn would otherwise store half of it (a tool_use without its result).
// Saved at once, not debounced: ST drops a pending debounced save when the author switches chats.
// ponytail: the whole discussion (thinking, tool inputs, a draft per author turn) sits in the chat file until Clear; trim old turns if chat files grow too big.
function persist(thread) {
    const c = ctx();
    if (thread.chatId !== c.chatId) return; // the author switched chats during the turn; it stays in memory for this session
    const { messages, log, draft } = thread;
    (c.chatMetadata[MODULE] ??= { npcs: {} }).gen = structuredClone({ messages, log, draft });
    c.saveMetadata();
}

async function buildContext() {
    const c = ctx();
    const [seed, lore, v] = await Promise.all([seedSources(), allWorldInfo(), loadVocab()]);
    const recent = c.chat.filter((m) => !m.is_system && m.mes).slice(-GEN_MESSAGES);
    const cast = getCast();
    const cards = Object.values(cast).sort((a, b) => a.created - b.created).map((e) => e.sheet);
    const others = Object.entries(getNpcs()).filter(([key]) => !cast[key])
        .map(([, n]) => `- ${n.name}${n.gender ? ` (${n.gender})` : ""}: ${n.appearance}`);
    return [
        `## CHARACTER CARD\n${seed.card}`,
        `## PERSONA\n${seed.persona}`,
        lore && `## WORLD INFO\n${lore}`,
        `## RECENT MESSAGES\n${recent.map((m) => `### ${m.name}\n${m.mes}`).join("\n\n")}`,
        `## CAST\n${[...cards, ...others].join("\n\n") || "(none yet)"}`,
        statsBlock(getSettings().usage ?? {}, v),
    ].filter(Boolean).join("\n\n");
}

async function onTool(thread, name, input, onUpdate) {
    if (name !== "propose_npc") return { content: `Unknown tool ${name}.`, is_error: true };
    const [v, known] = await Promise.all([loadVocab(), knownTags()]);
    const { problems, draft } = checkProposal(input, { known, ...v, ledger: getSettings().usage ?? {}, cast: getCast() });
    if (problems.length) {
        const list = problems.join("\n- ");
        thread.log.push({ who: "note", text: `Proposal ${input?.name ?? ""} rejected:\n- ${list}` });
        onUpdate();
        return { content: `REJECTED. Fix every problem, then call propose_npc again:\n- ${list}`, is_error: true };
    }
    thread.draft = draft;
    thread.log.push({ who: "note", text: `${draft.name} is ready for review below.` });
    onUpdate();
    const replaces = existsInChat(draft.key) ? ` ${draft.name} already exists in this chat; accepting makes this their updated sheet. Tell the author so.` : "";
    const hot = draft.hot.length ? ` HOT items shown to the author with it: ${draft.hot.map((h) => `${h.item} (${h.uses} of ${h.total})`).join(", ")}.` : "";
    return { content: `Shown to the author for review.${replaces}${hot} Ask in one line whether to change anything, then stop.`, is_error: false };
}

/** True when `key` already has a sheet or a tracker NPC here; accepting a draft for it updates them. */
export const existsInChat = (key) => !!(getCast()[key] || getNpcs()[key]);

// The author's next message merges into a trailing user message, so the model reads both at once.
// Returns where the text went: messages[msg].content[block].
function addUserText(thread, text) {
    const last = thread.messages.at(-1);
    if (last?.role === "user") return { msg: thread.messages.length - 1, block: last.content.push({ type: "text", text }) - 1 };
    thread.messages.push({ role: "user", content: [{ type: "text", text }] });
    return { msg: thread.messages.length - 1, block: 0 };
}

/** Takes the thread back to just before the author's turn at log index `i`: its text, every reply and note after it, and the draft it changed. An accepted sheet stays in the chat. */
export function rewind(thread, i) {
    const { msg, block, draft } = thread.log[i];
    thread.log.length = i;
    thread.messages.length = msg + 1;
    // block > 0: the text was merged into a trailing user message (tool_result or rejection note), whose earlier blocks stay.
    if (block) thread.messages[msg].content.length = block;
    else thread.messages.pop();
    thread.draft = draft;
}

/** Replaces the text of the reply at log index `i`; its thinking and tool calls stay. The model reads the edit from the next turn on (the cached prefix breaks there). */
export function editReply(thread, i, text) {
    if (thread.busy) return;
    const e = thread.log[i];
    const m = thread.messages[e.msg];
    const at = m.content.findIndex((b) => b.type === "text");
    m.content = m.content.flatMap((b, j) => (b.type !== "text" ? [b] : j === at ? [{ type: "text", text }] : []));
    e.text = text;
    persist(thread);
}

/**
 * One author turn; false when busy, stopped or failed (the thread is then exactly as before).
 * `from`: log index of an author turn to replace with this one; it and everything after it go (edit and resend, regenerate).
 */
export async function sendMessage(thread, text, onUpdate, from = thread.log.length) {
    if (thread.busy) return false;
    thread.busy = true;
    const abort = (thread.abort = new AbortController());
    const saved = { messages: structuredClone(thread.messages), log: [...thread.log], draft: thread.draft };
    try {
        if (from < thread.log.length) rewind(thread, from);
        const draft = thread.draft;
        thread.log.push({ who: "you", text, ...addUserText(thread, text), draft });
        const start = thread.log.length;
        onUpdate();
        const r = await chatTurn(getSettings(), {
            system: GENERATOR_PROMPT,
            context: await buildContext(),
            messages: thread.messages,
            tools: GEN_TOOLS,
            onTool: (n, i) => onTool(thread, n, i, onUpdate),
            signal: abort.signal,
        });
        if (r.text) thread.log.push({ who: "ai", text: r.text, msg: thread.messages.findLastIndex((m) => m.role === "assistant") });
        else if (!r.warning && !thread.log.slice(start).some((e) => e.who === "note")) {
            thread.log.push({ who: "note", text: "The generator returned an empty reply; send again." });
        }
        if (r.warning) thread.log.push({ who: "note", text: r.warning });
        return true;
    } catch (err) {
        Object.assign(thread, saved);
        if (abort.signal.aborted) return false; // Stop: no error, the caller puts the text back
        console.error("[ComfyState] NPC generator:", err);
        thread.log.push({ who: "note", text: `Error: ${err.message}` });
        toastr.error(err.message, "ComfyState");
        return false;
    } finally {
        thread.busy = false;
        thread.abort = null;
        persist(thread);
        onUpdate();
    }
}

/** Drops the draft without applying anything; the model hears it with the author's next message. */
export function rejectDraft(thread) {
    const d = thread.draft;
    if (!d || thread.busy) return;
    thread.draft = null;
    addUserText(thread, `(The author rejected the sheet for ${d.name}.)`);
    thread.log.push({ who: "note", text: `${d.name} rejected.` });
    persist(thread);
}

/**
 * Freezes the reviewed draft into the chat: cast sheet, tracker NPC, outfit and usage stats.
 * The author's Accept is the decision: an existing NPC with that name gets this sheet as an update (their LoRA stays).
 */
export async function commitDraft(thread) {
    const d = thread.draft;
    if (!d) return false;
    const c = ctx();
    const cast = getCast();
    const npcs = getNpcs();
    // Replacing: the earlier sheets stay in the prompt where they are, so its cached part never changes; their usage stats go.
    const { earlier = [], ledgerKey: oldLedgerKey, ...previous } = cast[d.key] ?? {};
    if (oldLedgerKey) delete getSettings().usage?.[oldLedgerKey];
    const created = Date.now();
    const ledgerKey = `npc:${c.chatId}:${d.key}:${created}`;
    // A system note or hidden message would park the sheet in the system block for good.
    const index = c.chat.findLastIndex((m) => !m.is_system);
    cast[d.key] = {
        name: d.name, sheet: d.sheet, anchor: index >= 0 ? { index } : null, created, ledgerKey,
        ...(oldLedgerKey ? { replaces: true, earlier: [...earlier, previous] } : {}),
    };
    npcs[d.key] = { name: d.name, gender: d.gender, appearance: d.looks.appearance, lora: npcs[d.key]?.lora ?? "" };
    // Images start from the sheet's outfit; the tracker may change it later, the injected sheet never changes.
    if (c.chat.length) setUserOutfit(c.chat, d.key, d.looks.outfit);
    (getSettings().usage ??= {})[ledgerKey] = d.record;
    thread.draft = null;
    // Going back to an earlier turn must not offer this sheet again: it is in the story already.
    for (const e of thread.log) if (e.draft?.key === d.key) e.draft = null;
    thread.log.push({ who: "note", text: `${d.name} added to the story.` });
    persist(thread);
    await c.saveChat();
    c.saveSettingsDebounced();
    return true;
}

/** Drops the sheets and usage stats of `keys`; the caller saves the chat. */
export function removeCast(keys) {
    const cast = getCast();
    const usage = getSettings().usage;
    let removed = false;
    for (const key of keys) {
        const e = cast[key];
        if (!e) continue;
        if (usage) delete usage[e.ledgerKey];
        delete cast[key];
        removed = true;
    }
    if (removed) ctx().saveSettingsDebounced();
}

export function initGenerator() {
    // ponytail: ST trims the oldest messages after interceptors run, so on an overflowing chat an anchored sheet can be cut for that reply; Summaryception hides turns before that happens.
    globalThis.comfystateInterceptor = (chat, _size, _abort, type) => {
        const c = ctx();
        // Position 0 (IN_PROMPT) sits right after the main prompt; role 0 is system.
        c.setExtensionPrompt(CAST_KEY, applyCast(chat, c.chat, c.chatMetadata?.[MODULE]?.cast, type), 0, 0, false, 0);
    };
}
