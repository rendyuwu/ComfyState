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

// In memory only: a discussion is lost on reload; accepted sheets live in chat metadata.
const threads = new Map();
export const getThread = (chatId) => threads.get(chatId) ?? threads.set(chatId, { messages: [], log: [], draft: null, busy: false }).get(chatId);
export const clearThread = (chatId) => threads.delete(chatId);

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
function addUserText(thread, text) {
    const last = thread.messages.at(-1);
    if (last?.role === "user") last.content.push({ type: "text", text });
    else thread.messages.push({ role: "user", content: [{ type: "text", text }] });
}

/** One author turn of the discussion; false when busy or failed (the thread is then as before). */
export async function sendMessage(thread, text, onUpdate) {
    if (thread.busy) return false;
    thread.busy = true;
    const before = structuredClone(thread.messages);
    const { draft } = thread;
    const logLength = thread.log.length;
    try {
        addUserText(thread, text);
        thread.log.push({ who: "you", text });
        onUpdate();
        const r = await chatTurn(getSettings(), {
            system: GENERATOR_PROMPT,
            context: await buildContext(),
            messages: thread.messages,
            tools: GEN_TOOLS,
            onTool: (n, i) => onTool(thread, n, i, onUpdate),
        });
        if (r.text) thread.log.push({ who: "ai", text: r.text });
        else if (!r.warning && !thread.log.some((e, i) => i >= logLength && e.who === "note")) {
            thread.log.push({ who: "note", text: "The generator returned an empty reply; send again." });
        }
        if (r.warning) thread.log.push({ who: "note", text: r.warning });
        return true;
    } catch (err) {
        console.error("[ComfyState] NPC generator:", err);
        thread.messages = before;
        thread.draft = draft;
        thread.log.length = logLength;
        thread.log.push({ who: "note", text: `Error: ${err.message}` });
        toastr.error(err.message, "ComfyState");
        return false;
    } finally {
        thread.busy = false;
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
    thread.log.push({ who: "note", text: `${d.name} added to the story.` });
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
