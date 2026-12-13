import test from "node:test";
import assert from "node:assert/strict";
import { getCast, commitDraft, rejectDraft, existsInChat, getThread, clearThread, rewind, editReply, sendMessage } from "../src/generator.js";

function stub() {
  const chatMetadata = {};
  const usage = {};
  const chat = [{ name: "A", mes: "hi", send_date: "d0" }, { name: "B", mes: "yo", send_date: "d1" }];
  globalThis.SillyTavern = { getContext: () => ({
    chatMetadata, chat, chatId: "c1", extensionSettings: { comfystate: { usage } },
    saveChat: async () => {}, saveSettingsDebounced() {},
  }) };
  return { chatMetadata, usage, chat };
}
const draft = (sheet, appearance) => ({ key: "yui", name: "Yui", gender: "girl", sheet, hot: [], record: { characters: 1, sheet }, looks: { appearance, outfit: "cardigan" } });
const thread = (d) => ({ messages: [{ role: "assistant", content: [{ type: "text", text: "pitch" }] }], log: [], draft: d, busy: false });

test("accepting a draft for an existing NPC adds an updated sheet, keeps the earlier one, swaps the stats and keeps their LoRA", async (t) => {
  const { chatMetadata, usage, chat } = stub();
  let now = 1;
  t.mock.method(Date, "now", () => now++);
  chatMetadata.comfystate = { npcs: { yui: { name: "Yui", gender: "girl", appearance: "old", lora: "yui.safetensors" } } };
  assert.equal(existsInChat("yui"), true);
  assert.equal(await commitDraft(thread(draft("first", "brown hair"))), true);
  const first = getCast().yui;
  chat.push({ name: "C", mes: "later", send_date: "d2" });
  chat.push({ name: "S", mes: "note", send_date: "d3", is_system: true }); // a /sys note or hidden message
  assert.equal(await commitDraft(thread(draft("second", "pink hair"))), true);
  const yui = getCast().yui;
  assert.equal(yui.sheet, "second");
  assert.equal(yui.anchor.index, 2);
  // The earlier sheet stays in the prompt exactly as it was; the new one says it replaces it.
  assert.equal(yui.replaces, true);
  assert.deepEqual(yui.earlier, [{ name: "Yui", sheet: "first", anchor: { index: 1 }, created: first.created }]);
  assert.deepEqual(Object.values(usage).map((r) => r.sheet), ["second"]);
  assert.equal(usage[first.ledgerKey], undefined);
  assert.deepEqual(chatMetadata.comfystate.npcs.yui, { name: "Yui", gender: "girl", appearance: "pink hair", lora: "yui.safetensors" });
});

test("a second update keeps every earlier sheet unchanged, oldest first", async (t) => {
  stub();
  let now = 1;
  t.mock.method(Date, "now", () => now++);
  for (const s of ["first", "second", "third"]) await commitDraft(thread(draft(s, "x")));
  const yui = getCast().yui;
  assert.deepEqual(yui.earlier.map((e) => [e.sheet, !!e.replaces]), [["first", false], ["second", true]]);
  assert.equal(yui.sheet, "third");
});

test("rejecting a draft applies nothing and tells the model in one valid user turn", () => {
  const { chatMetadata, usage } = stub();
  const t = thread(draft("s", "x"));
  rejectDraft(t);
  assert.equal(t.draft, null);
  assert.deepEqual(getCast(), {});
  assert.deepEqual(chatMetadata.comfystate.npcs, {});
  assert.deepEqual(usage, {});
  assert.deepEqual(t.messages.at(-1), { role: "user", content: [{ type: "text", text: "(The author rejected the sheet for Yui.)" }] });
  // A trailing user message (e.g. a tool_result) takes the note instead of a second user turn.
  const u = thread(draft("s", "x"));
  u.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "stop", is_error: true }] });
  rejectDraft(u);
  assert.deepEqual(u.messages.map((m) => m.role), ["assistant", "user"]);
  assert.equal(u.messages[1].content.length, 2);
});

const text = (t) => ({ type: "text", text: t });

const D0 = { key: "d0", name: "D0" };
// Turn 1 proposed a sheet and was rejected; turn 2 ("taller") merged into the user message holding the rejection note.
const rejectedThenTaller = () => ({
  messages: [
    { role: "user", content: [text("a maid")] },
    { role: "assistant", content: [text("Here."), { type: "tool_use", id: "a", name: "propose_npc", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "shown" }] },
    { role: "assistant", content: [text("Change anything?")] },
    { role: "user", content: [text("(The author rejected the sheet for Yui.)"), text("taller")] },
    { role: "assistant", content: [text("Sure.")] },
  ],
  log: [
    { who: "you", text: "a maid", msg: 0, block: 0, draft: D0 },
    { who: "note", text: "Yui is ready for review below." },
    { who: "ai", text: "Change anything?", msg: 3 },
    { who: "note", text: "Yui rejected." },
    { who: "you", text: "taller", msg: 4, block: 1, draft: null },
    { who: "ai", text: "Sure.", msg: 5 },
  ],
  draft: { key: "d2", name: "D2" },
  busy: false,
});

test("resending a turn rewinds the transcript, the log and the draft to just before it", () => {
  stub();
  const t = rejectedThenTaller();
  const head = structuredClone(t.messages.slice(0, 4));
  const firstLog = t.log.slice(0, 4);
  rewind(t, 4);
  assert.deepEqual(t.messages, [...head, { role: "user", content: [text("(The author rejected the sheet for Yui.)")] }]);
  assert.deepEqual(t.log, firstLog);
  assert.equal(t.draft, null);
  rewind(t, 0);
  assert.deepEqual(t.messages, []);
  assert.deepEqual(t.log, []);
  assert.equal(t.draft, D0);
});

test("editing a reply swaps its text, keeps thinking and tool calls, and waits for a running turn", () => {
  stub();
  const thinking = { type: "thinking", thinking: "hm", signature: "s" };
  const use = { type: "tool_use", id: "a", name: "propose_npc", input: {} };
  const t = {
    messages: [{ role: "user", content: [text("hi")] }, { role: "assistant", content: [thinking, text("a"), use, text("b")] }],
    log: [{ who: "you", text: "hi", msg: 0, block: 0, draft: null }, { who: "ai", text: "a\n\nb", msg: 1 }],
    draft: null,
    busy: false,
  };
  editReply(t, 1, "new");
  assert.deepEqual(t.messages[1].content, [thinking, text("new"), use]);
  assert.equal(t.log[1].text, "new");
  t.busy = true;
  editReply(t, 1, "x");
  assert.deepEqual(t.messages[1].content, [thinking, text("new"), use]);
  assert.equal(t.log[1].text, "new");
});

test("the discussion is saved in its chat between turns and comes back on reload; a thread of another chat never writes there", () => {
  const SAVED = {
    messages: [{ role: "user", content: [text("hi")] }, { role: "assistant", content: [text("yo")] }],
    log: [{ who: "you", text: "hi", msg: 0, block: 0, draft: null }, { who: "ai", text: "yo", msg: 1 }],
    draft: null,
  };
  const c = { chatId: "persist", chatMetadata: { comfystate: { npcs: {}, gen: structuredClone(SAVED) } }, extensionSettings: { comfystate: {} }, saveMetadata() {} };
  globalThis.SillyTavern = { getContext: () => c };
  const t = getThread("persist");
  assert.deepEqual(t.log, SAVED.log);
  assert.deepEqual(t.messages, SAVED.messages);
  assert.equal(t.busy, false);
  editReply(t, 1, "edited");
  const gen = c.chatMetadata.comfystate.gen;
  assert.equal(gen.log[1].text, "edited");
  assert.deepEqual(Object.keys(gen).sort(), ["draft", "log", "messages"]);
  t.messages.push({ role: "user", content: [text("more")] });
  assert.equal(gen.messages.length, 2);
  c.chatId = "other";
  c.chatMetadata = {};
  editReply(t, 1, "y");
  assert.equal(c.chatMetadata.comfystate, undefined);
  c.chatId = "persist";
  c.chatMetadata = { comfystate: { npcs: {}, gen: structuredClone(SAVED) } };
  clearThread("persist");
  assert.equal(c.chatMetadata.comfystate.gen, undefined);
  assert.deepEqual(getThread("persist").log, []);
});

test("a resend that fails puts the replaced turn back exactly as it was", async (t) => {
  stub();
  t.mock.method(console, "error", () => {});
  globalThis.toastr = { error() {} };
  const th = rejectedThenTaller();
  const before = structuredClone({ messages: th.messages, log: th.log });
  const draft = th.draft;
  const seen = [];
  // Outside SillyTavern, building the context fails (world-info.js does not resolve): the turn errors after the resend took its place.
  const ok = await sendMessage(th, "shorter", () => seen.push(structuredClone({ log: th.log, messages: th.messages })), 4);
  assert.equal(ok, false);
  assert.deepEqual(seen[0].log.at(-1), { who: "you", text: "shorter", msg: 4, block: 1, draft: null });
  assert.deepEqual(seen[0].messages.map((m) => m.content.length), [1, 2, 1, 1, 2]);
  assert.deepEqual(th.messages, before.messages);
  assert.equal(th.draft, draft);
  assert.deepEqual(th.log.slice(0, -1), before.log);
  assert.match(th.log.at(-1).text, /^Error: /);
  assert.equal(th.busy, false);
});

test("going back past an Accept does not offer the accepted sheet again", async () => {
  stub();
  const d = draft("s", "x");
  const t = thread(d);
  t.log.push({ who: "you", text: "make it", msg: 1, block: 0, draft: d });
  t.messages.push({ role: "user", content: [text("make it")] });
  await commitDraft(t);
  rewind(t, 0);
  assert.equal(t.draft, null);
});
