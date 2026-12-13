import test from "node:test";
import assert from "node:assert/strict";
import { callTools } from "../src/llm.js";

const s = { llm_url: "https://llm.test", llm_model: "m", llm_max_tokens: 100 };
const use = (id, name) => ({ type: "tool_use", id, name, input: { name: id } });

// Answers request i with replies[i] (the last one repeats); returns the parsed request bodies.
const serve = (t, replies) => {
  t.mock.method(console, "info", () => {});
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(replies[Math.min(bodies.length, replies.length) - 1]));
  });
  return bodies;
};

test("one call per round: each is answered with ok until the model stops", async (t) => {
  const bodies = serve(t, [
    { stop_reason: "tool_use", content: [use("a", "add_npc")] },
    { stop_reason: "tool_use", content: [{ type: "text", text: "next" }, use("b", "add_npc")] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
  ]);
  const r = await callTools(s, { system: "", user: ["u"], tools: [] });
  assert.deepEqual(r, { calls: [{ name: "add_npc", input: { name: "a" } }, { name: "add_npc", input: { name: "b" } }], warning: null });
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[2].messages.map((m) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.deepEqual(bodies[2].messages[4].content, [{ type: "tool_result", tool_use_id: "b", content: "ok" }]);
});

test("generate_image ends the exchange without another round", async (t) => {
  const bodies = serve(t, [{ stop_reason: "tool_use", content: [use("a", "add_npc"), use("g", "generate_image")] }]);
  const r = await callTools(s, { system: "", user: ["u"], tools: [] });
  assert.equal(r.calls.length, 2);
  assert.equal(bodies.length, 1);
});

test("at most 6 rounds; a model that never stops gets a warning", async (t) => {
  const bodies = serve(t, [{ stop_reason: "tool_use", content: [use("a", "add_npc")] }]);
  const r = await callTools(s, { system: "", user: ["u"], tools: [] });
  assert.equal(bodies.length, 6);
  assert.equal(r.calls.length, 6);
  assert.match(r.warning, /6 rounds/);
});

test("max_tokens stops the loop and keeps the calls so far", async (t) => {
  const bodies = serve(t, [
    { stop_reason: "tool_use", content: [use("a", "add_npc")] },
    { stop_reason: "max_tokens", content: [] },
  ]);
  const r = await callTools(s, { system: "", user: ["u"], tools: [] });
  assert.equal(bodies.length, 2);
  assert.equal(r.calls.length, 1);
  assert.match(r.warning, /token limit/);
});

test("a failing later round keeps the earlier calls", async (t) => {
  t.mock.method(console, "info", () => {});
  let n = 0;
  t.mock.method(globalThis, "fetch", async () => ++n === 1
    ? new Response(JSON.stringify({ stop_reason: "tool_use", content: [use("a", "add_npc")] }))
    : new Response(JSON.stringify({ error: { message: "tool_result not supported" } }), { status: 400 }));
  const r = await callTools(s, { system: "", user: ["u"], tools: [] });
  assert.deepEqual(r.calls, [{ name: "add_npc", input: { name: "a" } }]);
  assert.match(r.warning, /round 2 failed.*tool_result not supported/);
});

test("the system prompt and every user block but the last end a 1-hour cache breakpoint; later rounds resend the first message unchanged", async (t) => {
  const bodies = serve(t, [{ stop_reason: "tool_use", content: [use("a", "add_npc")] }, { stop_reason: "end_turn", content: [] }]);
  await callTools(s, { system: "sys", user: ["lore", "msg"], tools: [] });
  const block = (text) => ({ type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } });
  assert.deepEqual(bodies[0].system, [block("sys")]);
  assert.deepEqual(bodies[0].messages[0].content, [block("lore"), { type: "text", text: "msg" }]);
  assert.deepEqual(bodies[1].messages[0], bodies[0].messages[0]);
});

test("the Thinking setting is sent as thinking.type; empty sends no field", async (t) => {
  const bodies = serve(t, [{ stop_reason: "end_turn", content: [] }]);
  await callTools({ ...s, llm_thinking: "between_tools" }, { system: "", user: ["u"], tools: [] });
  await callTools({ ...s, llm_thinking: "" }, { system: "", user: ["u"], tools: [] });
  assert.deepEqual(bodies[0].thinking, { type: "between_tools" });
  assert.equal("thinking" in bodies[1], false);
});
