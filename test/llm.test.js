import test from "node:test";
import assert from "node:assert/strict";
import { callTools, chatTurn } from "../src/llm.js";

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

const g = { llm_url: "https://llm.test", gen_model: "gm", gen_max_tokens: 200, gen_thinking: "disabled", gen_timeout_ms: 5000 };
const userMsg = (text) => ({ role: "user", content: [{ type: "text", text }] });

test("chatTurn answers a tool_use through onTool, then returns the last text", async (t) => {
  const bodies = serve(t, [
    { stop_reason: "tool_use", content: [{ type: "text", text: "thinking" }, use("a", "propose_npc")] },
    { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] },
  ]);
  const messages = [userMsg("hi")];
  const seen = [];
  const r = await chatTurn(g, { system: "sys", context: "ctx", messages, tools: [], onTool: async (name, input) => (seen.push([name, input]), { content: "REJECTED", is_error: true }) });
  assert.deepEqual(r, { text: "done", warning: null });
  assert.deepEqual(seen, [["propose_npc", { name: "a" }]]);
  assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.deepEqual(messages[2].content, [{ type: "tool_result", tool_use_id: "a", content: "REJECTED", is_error: true }]);
  assert.equal(bodies.length, 2);
  // a successful result carries no is_error flag
  serve(t, [{ stop_reason: "tool_use", content: [use("b", "propose_npc")] }, { stop_reason: "end_turn", content: [] }]);
  const m2 = [userMsg("hi")];
  await chatTurn(g, { system: "", context: "", messages: m2, tools: [], onTool: async () => ({ content: "shown" }) });
  assert.deepEqual(m2[2].content, [{ type: "tool_result", tool_use_id: "b", content: "shown" }]);
});

test("chatTurn: system and context cached 1h, newest block 5m; the caller's messages stay clean", async (t) => {
  const bodies = serve(t, [{ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }]);
  const messages = [userMsg("hi")];
  await chatTurn(g, { system: "sys", context: "ctx", messages, tools: [], onTool: async () => ({ content: "" }) });
  const h = { type: "ephemeral", ttl: "1h" };
  assert.deepEqual(bodies[0].system, [{ type: "text", text: "sys", cache_control: h }]);
  assert.deepEqual(bodies[0].messages[0].content, [
    { type: "text", text: "ctx", cache_control: h },
    { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
  ]);
  assert.deepEqual(messages[0], userMsg("hi"));
  assert.equal(messages.length, 2);
});

test("chatTurn: max_tokens with a pending tool_use appends an error tool_result and warns", async (t) => {
  serve(t, [{ stop_reason: "max_tokens", content: [{ type: "text", text: "half" }, use("a", "propose_npc")] }]);
  const messages = [userMsg("hi")];
  const r = await chatTurn(g, { system: "", context: "", messages, tools: [], onTool: async () => assert.fail("must not run") });
  assert.equal(r.text, "half");
  assert.match(r.warning, /token limit/);
  assert.equal(messages.at(-1).role, "user");
  assert.equal(messages.at(-1).content[0].tool_use_id, "a");
  assert.equal(messages.at(-1).content[0].is_error, true);
});

test("chatTurn: an empty reply leaves no empty assistant message behind", async (t) => {
  serve(t, [{ stop_reason: "end_turn", content: [] }]);
  const messages = [userMsg("hi")];
  assert.deepEqual(await chatTurn(g, { system: "", context: "", messages, tools: [], onTool: async () => ({ content: "" }) }), { text: "", warning: null });
  assert.deepEqual(messages, [userMsg("hi")]);
});

test("a timeout names the Timeout setting of the caller's section", async (t) => {
  t.mock.method(globalThis, "fetch", async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); });
  const args = { system: "", context: "", messages: [userMsg("hi")], tools: [], onTool: async () => ({ content: "" }) };
  await assert.rejects(chatTurn({ ...g, gen_timeout_ms: 5000 }, args), { message: "The LLM did not answer within 5000 ms. Raise Timeout (ms) under NPC generator." });
  await assert.rejects(callTools(s, { system: "", user: ["u"], tools: [] }), /Raise Timeout \(ms\) under Tracker LLM\.$/);
});

test("chatTurn uses the gen_* settings; an empty gen_model throws", async (t) => {
  const bodies = serve(t, [{ stop_reason: "end_turn", content: [] }]);
  const args = { system: "", context: "", tools: [], onTool: async () => ({ content: "" }) };
  await chatTurn(g, { ...args, messages: [userMsg("hi")] });
  assert.equal(bodies[0].model, "gm");
  assert.equal(bodies[0].max_tokens, 200);
  assert.deepEqual(bodies[0].thinking, { type: "disabled" });
  await assert.rejects(chatTurn({ ...g, gen_model: " " }, { ...args, messages: [userMsg("hi")] }), /NPC generator model is not set/);
  assert.equal(bodies.length, 1);
});

test("chatTurn: an aborted signal cancels the request in flight", async (t) => {
  t.mock.method(globalThis, "fetch", (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))));
  const ac = new AbortController();
  const p = chatTurn(g, { system: "", context: "", messages: [userMsg("hi")], tools: [], onTool: async () => ({ content: "" }), signal: ac.signal });
  ac.abort();
  await assert.rejects(p, { name: "AbortError" });
});
