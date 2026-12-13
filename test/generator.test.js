import test from "node:test";
import assert from "node:assert/strict";
import { getCast, commitDraft, rejectDraft, existsInChat } from "../src/generator.js";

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
