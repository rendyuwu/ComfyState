import test from "node:test";
import assert from "node:assert/strict";
import { initSettings } from "../src/settings.js";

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
