import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MODULE, outfitsAt, applyToolCalls, buildPositivePrompt, visibleOutfit, fillWorkflow, normalizeTags, suggestTags, workflowValues, parseTags,
} from "../src/state.js";
import { defaults } from "../src/settings.js";

const quiet = (fn) => { const w = console.warn; console.warn = () => {}; try { return fn(); } finally { console.warn = w; } };
const apply = (calls, ctx) => quiet(() => applyToolCalls(calls, { npcs: {}, outfits: {}, messageText: "", seedText: "", known: null, ...ctx }));
const msg = (date, p) => ({ send_date: date, extra: p && { [MODULE]: p } });

test("1. fold ignores patches whose send_date does not match", () => {
  const chat = [
    msg("d1", { send_date: "d1", ops: [{ name: "anna", outfit: "red dress" }] }),
    msg("d2", { send_date: "OLD", ops: [{ name: "anna", outfit: "stale" }, { name: "bob", outfit: "stale" }] }),
  ];
  assert.deepEqual(outfitsAt(chat, 1), { anna: "red dress" });
  assert.deepEqual(outfitsAt(chat, 0), { anna: "red dress" });
  assert.deepEqual(outfitsAt(chat, -1), {});
});

test("2. user patch beats ops in the same message", () => {
  const chat = [msg("d", { send_date: "d", ops: [{ name: "anna", outfit: "llm" }], user: [{ name: "anna", outfit: "manual" }] })];
  assert.equal(outfitsAt(chat, 0).anna, "manual");
});

const anna = { name: "Anna", appearance: "silver locket pendant", lora: "" };

test("3. evidence: not from NPC STATE, case/space/quote tolerant, ellipsis pieces all must match", () => {
  const messageText = "Anna slips into a Wool Coat.  The rain   falls hard. She smiles.";
  const set = (evidence) => apply([{ name: "set_outfit", input: { name: "Anna", outfit: "wool coat", evidence } }], { npcs: { anna }, messageText });
  assert.equal(set("silver locket pendant").ops.length, 0); // only in NPC STATE
  assert.equal(set('"ANNA slips into a wool  coat"').ops.length, 1);
  assert.equal(set("Anna slips into a wool coat... the rain falls hard").ops.length, 1);
  assert.equal(set("Anna slips into a wool coat… the rain falls hard").ops.length, 1);
  assert.equal(set("Anna slips into a wool coat... the dragon roars").ops.length, 0);
  assert.equal(set("a made up sentence... the rain falls hard").ops.length, 0);
  assert.equal(set("... ab").ops.length, 0); // no piece >= 3 chars
});

test("4. add_npc may quote the card while seeding; set_outfit may not", () => {
  const ctx = { npcs: { elena: { name: "Elena", appearance: "x", lora: "" } }, messageText: "hello there", seedText: "Mira has green eyes" };
  const add = apply([{ name: "add_npc", input: { name: "Mira", appearance: "green eyes", outfit: "apron", evidence: "Mira has green eyes" } }], ctx);
  assert.equal(add.npcAdds.length, 1);
  const set = apply([{ name: "set_outfit", input: { name: "Elena", outfit: "apron", evidence: "Mira has green eyes" } }], ctx);
  assert.equal(set.ops.length, 0);
});

test("5. add_npc for an existing name (any case) is rejected and changes nothing", () => {
  const npcs = { anna };
  const snapshot = structuredClone(npcs);
  const r = apply([{ name: "add_npc", input: { name: "ANNA", appearance: "1girl", outfit: "dress", evidence: "they arrive" } }], { npcs, messageText: "they arrive" });
  assert.deepEqual([r.npcAdds, r.ops], [[], []]);
  assert.equal(r.rejected.length, 1);
  assert.deepEqual(npcs, snapshot);
});

test("6. add_npc then set_outfit for the same name: both applied in order", () => {
  const r = apply([
    { name: "add_npc", input: { name: "Mira", appearance: "1girl", outfit: "apron", evidence: "mira wears a sundress" } },
    { name: "set_outfit", input: { name: "mira", outfit: "sundress", evidence: "Mira wears a sundress" } },
  ], { messageText: "Mira wears a sundress" });
  assert.deepEqual(r.npcAdds, [{ key: "mira", name: "Mira", gender: "", appearance: "1girl" }]);
  assert.deepEqual(r.ops, [{ name: "mira", outfit: "apron" }, { name: "mira", outfit: "sundress" }]);
  assert.deepEqual(r.rejected, []);
});

test("7. generate_image drops unknown names, ignores a second call", () => {
  const npcs = { anna };
  const r = apply([
    { name: "generate_image", input: { characters: ["Anna", "Zed", "Bob", "anna"], count: "1girl, solo", scene: "standing, smile", ar: "bogus" } },
    { name: "generate_image", input: { characters: ["Anna"], scene: "second", ar: "square" } },
  ], { npcs });
  assert.deepEqual(r.image, { characters: ["anna"], visible: {}, count: "1girl, solo", scene: "standing, smile", ar: "portrait", rating: null, action: "" });
  assert.equal(apply([{ name: "generate_image", input: { characters: [], scene: "_" } }]).image, null);
  assert.equal(apply([{ name: "set_outfit", input: { name: "constructor", outfit: "x", evidence: "constructor" } }], { messageText: "constructor" }).ops.length, 0);
});

test("7b. count tags the LLM also put in scene leave the scene", () => {
  const r = apply([{ name: "generate_image", input: { characters: ["Anna"], count: "1girl, solo", scene: "cowboy shot, 1girl, solo, smile" } }], { npcs: { anna } });
  assert.equal(r.image.count, "1girl, solo");
  assert.equal(r.image.scene, "cowboy shot, smile");
});

test("8. buildPositivePrompt: one character stays one tag list; action goes on its own line", () => {
  const npcs = { anna: { name: "Anna", gender: "girl", lora: "", appearance: "long hair" } };
  assert.equal(buildPositivePrompt("masterpiece", { characters: ["anna"], count: "1girl, solo", scene: "smile" }, npcs, { anna: "dress" }),
    "masterpiece, 1girl, solo, long hair, dress, smile");
  assert.equal(buildPositivePrompt("", { characters: ["anna"], scene: "", action: "Anna waves." }, npcs, {}), "long hair\nAnna waves.");
});

test("9. fillWorkflow: numbers stay numbers, awkward prompts survive", () => {
  const wf = { 1: { inputs: { width: "{{WIDTH}}", seed: "{{SEED}}", text: "{{POSITIVE}}", keep: "x" } } };
  const prompt = `say "hi" \\ $& $' done`;
  const out = fillWorkflow(wf, { WIDTH: 832, SEED: 123, POSITIVE: prompt });
  assert.deepEqual(out, { 1: { inputs: { width: 832, seed: 123, text: prompt, keep: "x" } } });
});

test("10. normalizeTags: underscores, case, whitespace, dedupe", () => {
  assert.equal(normalizeTags("Long_Hair,  long hair, BLUE EYES", null), "long hair, blue eyes");
});

const known = parseTags("braid\nglass\nglasses\nhorse\nthighhighs\npony\nthigh highs\tthighhighs");

test("11. singular forms: first known candidate; known tags untouched", () => {
  assert.equal(normalizeTags("braids, horses, glasses, thighhighs, ponies", known), "braid, horse, glasses, thighhighs, pony");
});

test("11b. an alias becomes its tag and dedupes with it", () => {
  assert.equal(normalizeTags("Thigh_Highs, braids, thighhighs", known), "thighhighs, braid");
});

test("12. unknown tags are kept; no singularising without a tag list", () => {
  assert.equal(normalizeTags("green sundress, braids", known), "green sundress, braid");
  assert.equal(normalizeTags("braids", null), "braids");
});

test("13. suggestTags: core word, no parentheses, ranked, limited", () => {
  const fixture = parseTags("long hair\nsilver trim\nhair (object)\nshort hair\nblack hair\nblonde hair\nbrown hair\nblue hair\nhair ornament");
  assert.deepEqual(suggestTags("silver hair", fixture), ["long hair", "short hair", "black hair", "blonde hair", "brown hair"]);
  assert.deepEqual(suggestTags("qqqq", fixture), []);
  assert.deepEqual(suggestTags("long hair", parseTags("short hair\nlong hair\nhair")), ["long hair", "short hair", "hair"]);
  assert.deepEqual(suggestTags("blond hair", parseTags("blonde hair\nblond hair\tblonde hair")), ["blonde hair"]);
});

test("14. recorded reply: appearance normalized, outfit kept, empty outfit rejected", () => {
  const known = parseTags("1girl\nlong hair\nbraid\nfreckles");
  const messageText = "Elena wore a green sundress and leather sandals. Then she took it all off.";
  const r = apply([
    { name: "add_npc", input: { name: "Elena", appearance: "1girl, long hair, braids, freckles", outfit: "green sundress, leather sandals", evidence: "Elena wore a green sundress" } },
    { name: "set_outfit", input: { name: "Elena", outfit: "_, ,", evidence: "she took it all off" } },
  ], { messageText, known });
  assert.deepEqual(r.npcAdds, [{ key: "elena", name: "Elena", gender: "", appearance: "1girl, long hair, braid, freckles" }]);
  assert.deepEqual(r.ops, [{ name: "elena", outfit: "green sundress, leather sandals" }]);
  assert.deepEqual(r.rejected.map((x) => x.tool), ["set_outfit"]);
});

test("15. bundled workflow: every ComfyInject placeholder is filled, numbers stay numbers", () => {
  const wf = JSON.parse(readFileSync(new URL("../workflows/default.json", import.meta.url), "utf8"));
  const s = { ...defaults, checkpoint: "anima.safetensors", steps: 12, cfg: 1.5, sampler: "euler", scheduler: "simple", denoise: 0.8 };
  const out = fillWorkflow(wf, workflowValues(s, { positive: "1girl", width: 832, height: 1216, seed: 7 }));
  assert.doesNotMatch(JSON.stringify(out), /\{\{/);
  assert.equal(out[1].inputs.ckpt_name, "anima.safetensors");
  const { steps, cfg, sampler_name, scheduler, denoise, seed } = out[5].inputs;
  assert.deepEqual({ steps, cfg, sampler_name, scheduler, denoise, seed }, { steps: 12, cfg: 1.5, sampler_name: "euler", scheduler: "simple", denoise: 0.8, seed: 7 });
});

test("16. visible_outfit: normalized, checked against the outfit after this response's set_outfit", () => {
  const r = apply([
    { name: "set_outfit", input: { name: "Anna", outfit: "white shirt, open shirt, black lace bra, pleated skirt", evidence: "Anna unbuttons her shirt" } },
    { name: "generate_image", input: { characters: [{ name: "Anna", visible_outfit: "White_Shirt, open shirt, black lace bra, red scarf" }, "Anna"], scene: "upper body" } },
  ], { npcs: { anna }, outfits: { anna: "white shirt, black lace bra, pleated skirt" }, messageText: "Anna unbuttons her shirt" });
  assert.deepEqual(r.image.characters, ["anna"]);
  assert.deepEqual(r.image.visible, { anna: "white shirt, open shirt, black lace bra, red scarf" });
  assert.deepEqual(r.rejected.map((x) => x.reason), ["not in anna's outfit: red scarf"]);
});

test("17. visibleOutfit keeps stored wording and order; \"\" lists nothing; no list or no match is null", () => {
  const outfit = "White_Shirt, black lace bra, pleated skirt, loafers";
  assert.equal(visibleOutfit(outfit, "black lace bra, white shirt", null), "White_Shirt, black lace bra");
  assert.equal(visibleOutfit(outfit, "", null), "");
  assert.equal(visibleOutfit(outfit, undefined, null), null);
  assert.equal(visibleOutfit(outfit, "red scarf", null), null);
});

test("17b. visibleOutfit keeps nude and completely nude even when visible omits them; a list matching nothing is still null", () => {
  assert.equal(visibleOutfit("one earring, Nude", "one earring", null), "one earring, Nude");
  assert.equal(visibleOutfit("completely_nude", "", null), "completely_nude");
  assert.equal(visibleOutfit("white blouse, blue jeans, topless", "white blouse", null), "white blouse");
  assert.equal(visibleOutfit("black thighhighs, nude", "red scarf", null), null);
});

test("17c. a nude visible_outfit renders even when the outfit still lists clothes; no second whole-body tag", () => {
  assert.equal(visibleOutfit("white oversized shirt, no bra, apron", "nude", null), "nude");
  assert.equal(visibleOutfit("black choker", "nude, black choker", null), "black choker, nude");
  assert.equal(visibleOutfit("nude", "completely nude", null), "nude");
});

test("17d. a nude visible_outfit the outfit lacks is recorded as the new outfit, keeping listed garments", () => {
  const img = (visible_outfit) => ({ name: "generate_image", input: { characters: [{ name: "Anna", visible_outfit }], scene: "full body" } });
  const r = apply([img("nude, black choker, red scarf")], { npcs: { anna }, outfits: { anna: "white shirt, black choker, apron" } });
  assert.deepEqual(r.ops, [{ name: "anna", outfit: "black choker, nude" }]);
  assert.deepEqual(r.rejected.map((x) => x.reason), ["not in anna's outfit: red scarf"]);
  assert.deepEqual(apply([img("nude")], { npcs: { anna }, outfits: { anna: "completely nude" } }).ops, []);
});

test("17e. a visible list stored before its alias was known still matches", () => {
  assert.equal(visibleOutfit("white shirt, thigh highs", "thigh highs", known), "thigh highs");
  assert.equal(visibleOutfit("white shirt, thighhighs", "thigh highs", known), "thighhighs");
});

test("18. visible_outfit \"\" is no error; a missing field is reported", () => {
  const npcs = { anna, bob: { name: "Bob", appearance: "1boy", lora: "" } };
  const r = apply([{ name: "generate_image", input: { characters: [{ name: "Anna", visible_outfit: "" }, { name: "Bob" }], scene: "upper body" } }],
    { npcs, outfits: { anna: "white shirt", bob: "grey hoodie" } });
  assert.deepEqual(r.image.characters, ["anna", "bob"]);
  assert.deepEqual(r.image.visible, { anna: "" });
  assert.deepEqual(r.rejected.map((x) => x.reason), ["no visible_outfit for bob"]);
});

test("19. evidence quoting card tags matches underscores written as spaces", () => {
  const add = (evidence) => apply([{ name: "add_npc", input: { name: "Ena", appearance: "braid", outfit: "black blouse", evidence } }],
    { seedText: "Tags: very_long_hair, dark_blue_hair, single_braided_hair" });
  assert.equal(add("very long hair, dark blue hair").npcAdds.length, 1);
  assert.equal(add("very_long_hair, dark_blue_hair").npcAdds.length, 1);
});

test("20. rating: a valid one is kept, goes after prepend and replaces the prepend's rating tags", () => {
  const rating = (r) => apply([{ name: "generate_image", input: { characters: [], count: "1girl", scene: "smile", rating: r } }]).image.rating;
  assert.equal(rating(" Explicit "), "explicit");
  assert.equal(rating("r18"), null);
  assert.equal(rating(undefined), null);
  const build = (r) => buildPositivePrompt("masterpiece, Safe, score_7,", { characters: [], count: "1girl, solo", scene: "smile", rating: r }, {}, {});
  assert.equal(build("explicit"), "masterpiece, score_7, explicit, 1girl, solo, smile");
  assert.equal(build(null), "masterpiece, Safe, score_7, 1girl, solo, smile");
});

test("21. two or more characters: one line each, name and gender label first, then scene and action lines", () => {
  const npcs = {
    anna: { name: "Anna", gender: "girl", lora: "", appearance: "long hair, blonde hair" },
    bob: { name: "Bob", gender: "other", lora: "<lora:b:1>", appearance: "short hair" },
  };
  assert.equal(
    buildPositivePrompt("masterpiece", { characters: ["anna", "bob"], count: "1girl, 1other", scene: "sitting, cafe", rating: "safe", action: "Anna hands Bob a cup." },
      npcs, { anna: "white dress", bob: "" }),
    "masterpiece, safe, 1girl, 1other\nAnna, a girl with long hair, blonde hair, wearing white dress.\n<lora:b:1> Bob with short hair.\nsitting, cafe\nAnna hands Bob a cup.");
});

test("22. parentheses in tags are escaped; escaped ones and the prepend are left alone", () => {
  assert.equal(buildPositivePrompt("(chibi:2)", { characters: [], count: "1girl", scene: "star (sky), >:(, hood \\(clothing\\)" }, {}, {}),
    "(chibi:2), 1girl, star \\(sky\\), >:\\(, hood \\(clothing\\)");
});

test("23. add_npc keeps a valid gender, else none; action keeps its case with whitespace collapsed", () => {
  const gender = (g) => apply([{ name: "add_npc", input: { name: "Mira", gender: g, appearance: "short hair", outfit: "apron", evidence: "Mira waves" } }],
    { messageText: "Mira waves" }).npcAdds[0].gender;
  assert.equal(gender("girl"), "girl");
  assert.equal(gender("Boy"), "boy");
  assert.equal(gender("woman"), "");
  const r = apply([{ name: "generate_image", input: { characters: [], count: "2girls", scene: "cafe", action: "  Rin pours tea\nfor  Kaito. " } }]);
  assert.equal(r.image.action, "Rin pours tea for Kaito.");
});
