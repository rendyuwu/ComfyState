import test from "node:test";
import assert from "node:assert/strict";
import { initSettings, systemPrompt, DEFAULT_SYSTEM_PROMPT } from "../src/settings.js";

const init = (saved) => {
  const extensionSettings = saved ? { comfystate: saved } : {};
  globalThis.SillyTavern = { getContext: () => ({ extensionSettings, saveSettingsDebounced() {} }) };
  initSettings();
  return extensionSettings.comfystate;
};

test("the old Disable thinking checkbox becomes the matching Thinking option", () => {
  assert.equal(init({ llm_disable_thinking: true }).llm_thinking, "disabled");
  const unchecked = init({ llm_disable_thinking: false });
  assert.equal(unchecked.llm_thinking, "");
  assert.equal("llm_disable_thinking" in unchecked, false);
  assert.equal(init(null).llm_thinking, "disabled");
});

test("an empty or blank system prompt means the bundled default, so prompt updates reach it", () => {
  assert.equal(init(null).system_prompt, "");
  assert.equal(systemPrompt({ system_prompt: "" }), DEFAULT_SYSTEM_PROMPT);
  assert.equal(systemPrompt({ system_prompt: " \n" }), DEFAULT_SYSTEM_PROMPT);
  assert.equal(systemPrompt({ system_prompt: "Mine." }), "Mine.");
});
