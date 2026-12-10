import test from "node:test";
import assert from "node:assert/strict";
import { getNpcs, initTracker, previousMessages } from "../src/tracker.js";

test("getNpcs drops NPCs older versions kept as blocked, so they can be added again", () => {
  const chatMetadata = { comfystate: { npcs: {
    ena: { name: "Ena", appearance: "x", lora: "", blocked: true },
    sota: { name: "Sota", appearance: "y", lora: "", blocked: false },
  } } };
  globalThis.SillyTavern = { getContext: () => ({ chatMetadata }) };
  assert.deepEqual(Object.keys(getNpcs()), ["sota"]);
  assert.deepEqual(Object.keys(chatMetadata.comfystate.npcs), ["sota"]);
});

test("a greeting is not tracked; the first AI reply after the user's message is", async () => {
  const handlers = {};
  const chat = [
    { name: "Ena", is_user: false, mes: "Ena waves.", send_date: 1 },
    { name: "User", is_user: true, mes: "Hi.", send_date: 2 },
    { name: "Ena", is_user: false, mes: "Ena smiles.", send_date: 3 },
  ];
  globalThis.SillyTavern = { getContext: () => ({
    chat,
    extensionSettings: { comfystate: { enabled: true, llm_url: "http://llm", llm_model: "m" } },
    eventSource: { on: (ev, fn) => { handlers[ev] = fn; } },
    event_types: { CHARACTER_MESSAGE_RENDERED: "rendered", CHAT_CHANGED: "changed" },
  }) };
  // A queued run opens the status toast first; throwing there stops it before any LLM call.
  let runs = 0;
  globalThis.toastr = { info: () => { runs++; throw new Error("stop"); }, error: () => {} };
  initTracker({ onChange: () => {} });

  handlers.rendered(0, "first_message");
  await new Promise((r) => setTimeout(r));
  assert.equal(runs, 0);

  handlers.rendered(2, "normal");
  await new Promise((r) => setTimeout(r));
  assert.equal(runs, 1);
});

test("the first AI reply also gets the greetings as previous messages; later replies only the last message", () => {
  const ena = { name: "Ena", mes: "Ena waves in a red sundress." };
  const sota = { name: "Sota", mes: "Sota nods, hoodie up." };
  const user = { name: "User", is_user: true, mes: "Hi." };
  const note = { name: "Narrator", is_system: true, mes: "Later." };
  const reply = { name: "Ena", mes: "Ena smiles." };
  const user2 = { name: "User", is_user: true, mes: "Nice dress." };
  const chat = [ena, sota, user, note, reply, user2, { name: "Ena", mes: "Thanks." }];
  assert.deepEqual(previousMessages(chat, 4), [ena, sota, user]);
  assert.deepEqual(previousMessages(chat, 6), [user2]);
  // No user message yet (empty send): the greeting is the previous message once.
  assert.deepEqual(previousMessages([ena, reply], 1), [ena]);
  assert.deepEqual(previousMessages([ena], 0), []);
  // A user message with no text (attachment only) leaves the greeting as the previous message: not listed twice.
  assert.deepEqual(previousMessages([ena, { name: "User", is_user: true, mes: "" }, reply], 2), [ena]);
});
