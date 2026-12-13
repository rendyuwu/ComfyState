import test from "node:test";
import assert from "node:assert/strict";
import { getNpcs, initTracker, previousMessages, rerun } from "../src/tracker.js";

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

test("Re-run shows the LLM the outfit edited on that message; NPC STATE gives gender as its own field", async (t) => {
  const msg = { name: "Hazuki", mes: "Hazuki knocks on the table.", send_date: 5,
    extra: { comfystate: { send_date: 5, ops: [{ name: "hazuki", outfit: "red hoodie" }], user: [{ name: "hazuki", outfit: "blue sailor dress" }] } } };
  globalThis.SillyTavern = { getContext: () => ({
    chat: [msg],
    chatMetadata: { comfystate: { npcs: {
      hazuki: { name: "Shibata Hazuki", appearance: "short hair", lora: "" },
      mira: { name: "Mira", gender: "girl", appearance: "long hair", lora: "" },
    } } },
    extensionSettings: { comfystate: { llm_url: "http://llm", llm_model: "m", system_prompt: "" } },
    substituteParams: (x) => x,
    getWorldInfoPrompt: async () => ({ worldInfoBefore: "The inn has a fireplace.", worldInfoAfter: "", anBefore: [], anAfter: [], worldInfoDepth: [] }),
    saveChat: async () => {},
  }) };
  const $toast = { find: () => ({ text: () => {} }) };
  // The run ends with "did not ask for an image"; waiting for it keeps the run inside this test.
  let ended;
  const done = new Promise((resolve) => { ended = resolve; });
  globalThis.toastr = { info: (text) => (/did not ask/.test(text) ? ended() : $toast), clear: () => {}, error: () => {}, warning: () => {} };
  t.mock.method(console, "info", () => {});
  let sent, blocks;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!init?.body) return new Response("", { status: 404 }); // tag list
    blocks = JSON.parse(init.body).messages[0].content;
    sent = blocks.map((b) => b.text).join("\n\n");
    return new Response(JSON.stringify({ stop_reason: "end_turn", content: [] }));
  });
  rerun(0);
  await done;
  assert.match(sent, /Shibata Hazuki \|.*outfit: blue sailor dress/);
  // The name stays bare: "Mira (girl)" would read as a name and break the LLM's name matching.
  assert.match(sent, /^- Mira \| gender: girl \| appearance: long hair \| outfit: \(unknown\)$/m);
  assert.match(sent, /^- Shibata Hazuki \| appearance:/m);
  assert.deepEqual(blocks.map((b) => b.text.split("\n")[0]), ["## WORLD INFO", "## NPC STATE"]);
  assert.equal(blocks[0].text, "## WORLD INFO\nThe inn has a fireplace.");
  assert.deepEqual(msg.extra.comfystate.user, [{ name: "hazuki", outfit: "blue sailor dress" }]);
});

test("Continue on a message that already has an image keeps every tool and tells the model not to call generate_image", async (t) => {
  const handlers = {};
  const msg = { name: "Ena", mes: "Ena smiles wider.", send_date: 7, extra: { media: [{ url: "a.webp" }] } };
  let ended;
  const done = new Promise((resolve) => { ended = resolve; });
  globalThis.SillyTavern = { getContext: () => ({
    chat: [msg],
    chatMetadata: { comfystate: { npcs: { ena: { name: "Ena", appearance: "long hair", lora: "" } } } },
    extensionSettings: { comfystate: { enabled: true, llm_url: "http://llm", llm_model: "m", system_prompt: "" } },
    eventSource: { on: (ev, fn) => { handlers[ev] = fn; } },
    event_types: { CHARACTER_MESSAGE_RENDERED: "rendered", CHAT_CHANGED: "changed" },
    substituteParams: (x) => x,
    getWorldInfoPrompt: async () => ({ worldInfoBefore: "", worldInfoAfter: "", anBefore: [], anAfter: [], worldInfoDepth: [] }),
    saveChat: async () => {},
  }) };
  globalThis.toastr = { info: () => ({ find: () => ({ text: () => {} }) }), clear: () => ended(), error: () => {}, warning: () => {} };
  t.mock.method(console, "info", () => {});
  let tools, blocks;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!init?.body) return new Response("", { status: 404 }); // tag list
    ({ tools, messages: [{ content: blocks }] } = JSON.parse(init.body));
    return new Response(JSON.stringify({ stop_reason: "end_turn", content: [] }));
  });
  initTracker({ onChange: () => {} });
  handlers.rendered(0, "continue");
  await done;
  // Same tools as the message's first run, so the cached prefix (tools, then system prompt) still matches.
  assert.deepEqual(tools.map((x) => x.name), ["add_npc", "set_outfit", "generate_image"]);
  assert.match(blocks.at(-1).text, /already has an image: do not call generate_image\.$/);
});
