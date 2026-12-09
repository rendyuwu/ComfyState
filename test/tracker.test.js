import test from "node:test";
import assert from "node:assert/strict";
import { getNpcs } from "../src/tracker.js";

test("getNpcs drops NPCs older versions kept as blocked, so they can be added again", () => {
  const chatMetadata = { comfystate: { npcs: {
    ena: { name: "Ena", appearance: "x", lora: "", blocked: true },
    sota: { name: "Sota", appearance: "y", lora: "", blocked: false },
  } } };
  globalThis.SillyTavern = { getContext: () => ({ chatMetadata }) };
  assert.deepEqual(Object.keys(getNpcs()), ["sota"]);
  assert.deepEqual(Object.keys(chatMetadata.comfystate.npcs), ["sota"]);
});
