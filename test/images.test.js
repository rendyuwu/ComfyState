import test from "node:test";
import assert from "node:assert/strict";
import { firstShown } from "../src/images.js";

const image = { extra: { media: [{ type: "image", url: "a.webp" }] } };
const text = { mes: "Hi." };

test("only the newest N messages with an image show it; a new image pushes the oldest out", () => {
  const chat = [image, image, image, image, image].flatMap((m) => [text, m]); // AI turns at 1, 3, 5, 7, 9
  assert.equal(firstShown(chat, 3), 5);
  // Turn 6 has no image yet: turn 3 stays until it does.
  assert.equal(firstShown([...chat, text, text], 3), 5);
  assert.equal(firstShown([...chat, text, image], 3), 7);
});

test("0 or a negative limit shows every image, and so does a chat with fewer images than the limit", () => {
  const chat = [image, text, image];
  assert.equal(firstShown(chat, 0), 0);
  assert.equal(firstShown(chat, -1), 0);
  assert.equal(firstShown(chat, 5), 0);
  assert.equal(firstShown([], 3), 0);
});

test("audio and video attachments do not use up the limit", () => {
  const video = { extra: { media: [{ type: "video", url: "a.mp4" }] } };
  assert.equal(firstShown([image, image, video, video], 1), 1);
});
