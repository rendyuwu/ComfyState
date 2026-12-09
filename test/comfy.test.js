import test from "node:test";
import assert from "node:assert/strict";
import { listCheckpoints } from "../src/comfy.js";

// Fake /object_info/<node>: `required` per node, or a status code for a loader ComfyUI lacks.
const serve = (t, replies) => t.mock.method(globalThis, "fetch", async (url) => {
  const node = String(url).split("/").pop();
  const reply = replies[node];
  return typeof reply === "number"
    ? new Response("", { status: reply })
    : new Response(JSON.stringify({ [node]: { input: { required: reply } } }));
});

test("listCheckpoints: legacy and COMBO shapes, checkpoints first, deduped", async (t) => {
  serve(t, {
    CheckpointLoaderSimple: { ckpt_name: [["sdxl.safetensors", "shared.safetensors"], {}] },
    UNETLoader: { unet_name: ["COMBO", { options: ["anima.safetensors", "shared.safetensors"] }] },
  });
  assert.deepEqual(await listCheckpoints("http://comfy/"), ["sdxl.safetensors", "shared.safetensors", "anima.safetensors"]);
});

test("listCheckpoints: a failing loader does not empty the other's list", async (t) => {
  serve(t, { CheckpointLoaderSimple: 500, UNETLoader: { unet_name: [["anima.safetensors"]] } });
  assert.deepEqual(await listCheckpoints("http://comfy"), ["anima.safetensors"]);
});
