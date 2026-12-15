import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseVocab, matchVocab, lead, extractTags, parseSheet, isHot, tally, ledgerSummary, importLedger, statsBlock,
  checkProposal, applyCast, castText, CAST_HEADER, GENERATOR_PROMPT,
} from "../src/cast.js";
import { parseTags } from "../src/state.js";

const read = (f) => readFileSync(new URL(`../data/${f}`, import.meta.url), "utf8");
const known = parseTags(read("tags.txt"));
const kinks = parseVocab(read("kinks.txt"), "kinks.txt");
const personalities = parseVocab(read("personalities.txt"), "personalities.txt");

// ---------- vocabularies ----------

test("shipped vocabularies parse; a duplicated alias names both entries", () => {
  assert.ok(kinks.categories.size > 50 && personalities.categories.size > 50);
  assert.equal(personalities.categories.get("stoic"), "temperament");
  assert.throws(() => parseVocab("## a\nfoo | x\nbar | x", "v.txt"), /v\.txt: "x" belongs to both "foo" and "bar"/);
  assert.throws(() => parseVocab("foo | Foo", "v.txt"), /belongs to both "foo" and "foo"/);
});

test("matchVocab: whole phrases, longest first, a match is consumed", () => {
  assert.deepEqual(matchVocab("Group sex. Overstimulation.", kinks.terms), new Set(["group sex", "overstimulation"]));
  assert.deepEqual(matchVocab("MMF threesome", kinks.terms), new Set(["mmf"]));
  assert.deepEqual(matchVocab(lead("Stoic. Calm, blunt."), personalities.terms), new Set(["stoic"]));
  assert.deepEqual(matchVocab("Stoicism", personalities.terms), new Set());
});

// ---------- tags ----------

test("extractTags: pubic filter, no stray colours, IGNORE words", () => {
  assert.deepEqual(extractTags("Pale skin, thin brown pubic hair", known, true), new Set(["brown_pubic_hair"]));
  assert.ok(!extractTags("Pink, tight", known).has("pink_theme"));
  assert.ok(!extractTags("Cream cardigan", known).has("cream"));
  assert.ok(extractTags("Cream cardigan", known).has("cardigan"));
});

// ---------- proposals ----------

const YUI = `# Hanase Yui
Age: 19, female. Uni 1st year, bakery part-timer.
Appearance: Brown hair, loose side braid, parted bangs. Brown eyes, tareme. Pale skin. 158cm, soft, slightly curvy. Medium breasts. Mole under left eye.
Outfit: Cream cardigan, white collared shirt, black pleated skirt, black thighhighs, loafers, red hair ribbon.
Personality: People pleaser. Kind to a fault. Bakes for everyone. Apologizes when bumped.
Speech: Soft, trails off. "Ah... if you want to, I don't mind..."
Background: Loving parents. Boyfriend grabbed her mid-cooking, unasked — hardest come ever.
Secret: Sleeps with her roommate's boyfriend. Bakes the roommate apology cookies.
Pussy: Pink, soft, thin brown pubic hair. Wets fast.
Experience: Several, since 17.
Kink: Free use. Taken anytime, mid-task, no warning. Can't say no; hates that.`;
const TAGS = "brown hair, side braid, parted bangs, brown eyes, tareme, pale skin, curvy, medium breasts, mole under eye, cardigan, white shirt, collared shirt, black skirt, pleated skirt, black thighhighs, loafers, hair ribbon, red ribbon".split(", ");

const swap = (from, to) => {
  assert.ok(YUI.includes(from), from);
  return YUI.replace(from, to);
};
const check = (over = {}, opts = {}) =>
  checkProposal({ name: "Hanase Yui", gender: "girl", sheet: YUI, tags: TAGS, ...over }, { known, kinks, personalities, ledger: {}, ...opts });

test("the prompt's own example sheet passes, with its record and looks", () => {
  assert.ok(GENERATOR_PROMPT.includes(YUI));
  const { problems, draft } = check();
  assert.deepEqual(problems, []);
  assert.equal(draft.key, "hanase yui");
  assert.equal(draft.sheet, YUI);
  assert.deepEqual(draft.record.kinks, { "free use": 1 });
  assert.deepEqual(draft.record.personalities, { "people pleaser": 1 });
  assert.deepEqual(draft.record.names, { hanase: 1, yui: 1 });
  assert.equal(draft.record.characters, 1);
  assert.ok(draft.record.tags.brown_hair && draft.record.tags.brown_pubic_hair && draft.record.tags.cardigan);
  assert.ok(!draft.record.tags.cream);
  assert.ok(draft.looks.outfit.includes("cream cardigan") && draft.looks.outfit.includes("red hair ribbon"));
  assert.ok(!draft.looks.appearance.includes("158cm"));
});

test("an alias in tags passes and reaches the looks and the record as its tag", () => {
  const { problems, draft } = check({
    sheet: swap("Brown hair, loose side braid", "Blond hair, loose side braid"),
    tags: TAGS.map((t) => (t === "brown hair" ? "blond hair" : t)),
  });
  assert.deepEqual(problems, []);
  assert.ok(draft.looks.appearance.startsWith("blonde hair, "), draft.looks.appearance);
  assert.equal(draft.record.tags.blonde_hair, 1);
});

test("a plural in the sheet writes its singular tag", () => {
  assert.deepEqual(check({ sheet: swap("red hair ribbon", "red hair ribbons") }).problems, []);
});

test("underscore tags in a sheet become spaced; emoticons stay", () => {
  const sheet = swap("Brown hair, loose side braid", "Brown_hair, loose side_braid")
    .replace('"Ah... if you want to', '"Ah ^_^ if you want to');
  const { problems, draft } = check({ sheet });
  assert.deepEqual(problems, []);
  assert.ok(draft.sheet.includes("Appearance: Brown hair, loose side braid,"));
  assert.ok(draft.sheet.includes("Ah ^_^ if"));
  assert.ok(draft.looks.appearance.includes("side braid"));
});

test("a tag with a disambiguator counts as written", () => {
  const sheet = swap("Cream cardigan, white", "Shrug_(clothing), white");
  const { problems, draft } = check({ sheet, tags: TAGS.map((t) => (t === "cardigan" ? "shrug (clothing)" : t)) });
  assert.deepEqual(problems, []);
  assert.ok(draft.sheet.includes("Outfit: Shrug (clothing), white"));
});

test("an underscored name matches its spaced # line", () => {
  const { problems, draft } = check({ name: "Hanase_Yui", sheet: swap("# Hanase Yui", "# Hanase_Yui") });
  assert.deepEqual(problems, []);
  assert.equal(draft.name, "Hanase Yui");
});

test("each rule reports its exact problem", () => {
  const EXTRA = swap("Experience: Several, since 17.", "Experience: Several.") + "\nReaction: Blushes."; // stays at 120 words
  const long = Array.from({ length: 36 }, (_, i) => `w${i}`).join(" ");
  const cases = [
    [{ sheet: swap("Age: 19", "Age: 17") }, "Age: must start with the age in years, 18 or older."],
    [{ sheet: swap("Age: 19, female.", "Age: female.") }, "Age: must start with the age in years, 18 or older."],
    [{ sheet: swap("Personality: People pleaser. Kind to a fault.", "Personality: Bakes for everyone.") },
      'Personality: the first sentence must be an archetype from PERSONALITIES; "Bakes for everyone" is none.'],
    [{ sheet: swap("Kink: Free use. Taken anytime, mid-task, no warning. Can't say no; hates that.", "Kink: Zorblax.") },
      'Kink: lead with a name from KINKS; "Zorblax." names none.'],
    [{ tags: [...TAGS, "black pleated skirt"] },
      '"black pleated skirt" is not a Danbooru general tag; closest: pleated skirt, black skirt, skirt, blue skirt, red skirt. Write a real tag in the sheet instead, or drop it from tags; its words can stay as prose.'],
    [{ tags: [...TAGS, "pink hair"] }, '"pink hair" is in tags but not written word for word in one item of Appearance, Outfit or Pussy; write it there or drop it from tags.'],
    [{ tags: TAGS.filter((t) => t !== "brown eyes") }, "tags must include the hair colour and the eye colour."],
    [{ tags: [] }, "tags is empty: list every Danbooru tag the Appearance, Outfit and Pussy lines use."],
    [{ sheet: EXTRA },
      "Lines must be exactly, in order: Age, Appearance, Outfit, Personality, Speech, Background, Secret, Pussy or Penis, Experience, Kink. Got: Age, Appearance, Outfit, Personality, Speech, Background, Secret, Pussy, Experience, Kink, Reaction."],
    [{ sheet: swap("Pussy:", "Anus:") }, "Lines must be exactly, in order: Age, Appearance, Outfit, Personality, Speech, Background, Secret, Pussy or Penis, Experience, Kink. Got: Age, Appearance, Outfit, Personality, Speech, Background, Secret, Anus, Experience, Kink."],
    [{ gender: "female" }, "gender must be girl, boy or other."],
    [{ name: "Yui" }, "The # line names Hanase Yui, but name is Yui."],
    [{ sheet: YUI.replace("# Hanase Yui\n", "") }, 'First line must be "# <Full Name>".'],
  ];
  for (const [over, problem] of cases) assert.deepEqual(check(over).problems.filter((p) => p === problem), [problem], problem);
  // Single-cause cases leave no other problem behind.
  assert.deepEqual(check(cases[0][0]).problems, [cases[0][1]]);
  assert.deepEqual(check({ tags: [...TAGS, "pink hair"] }).problems, [cases[5][1]]);
  assert.deepEqual(check({ sheet: EXTRA }).problems, [cases[8][1]]);
  assert.equal(check({ sheet: EXTRA }).draft, null);
  // Word limits.
  const wide = check({ sheet: swap(/Appearance: .*/.exec(YUI)[0], `Appearance: ${long}`) }).problems;
  assert.ok(wide.includes("Appearance: 36 words; the limit is 35."), wide.join("|"));
  assert.ok(check({ sheet: swap("Experience: Several, since 17.", `Experience: ${long.split(" ").slice(0, 26).join(" ")}`) }).problems.includes("Experience: 26 words; the limit is 25."));
  assert.ok(check({ sheet: swap("Kink: Free use.", `Kink: Free use. ${long}`) }).problems.includes("Kink: 48 words; the limit is 25."));
  const body = check({ sheet: swap("Secret:", "Secret: " + "x ".repeat(5)) }).problems;
  assert.ok(body.some((p) => /^Sheet body is 12\d words; the limit is 120\.$/.test(p)), body.join("|"));
});

test("a sheet needs no tag vocabulary check when known is null", () => {
  const { problems, draft } = check({ tags: [...TAGS, "black pleated skirt"] }, { known: null });
  assert.deepEqual(problems, []);
  assert.deepEqual(draft.record.tags, {});
});

test("HOT choices are flagged on the draft, never rejected; keep_hot adds the reason", () => {
  const ledger = { "card:A": { characters: 10, tags: { brown_hair: 4 } } };
  const plain = check({}, { ledger });
  assert.deepEqual(plain.problems, []);
  assert.deepEqual(plain.draft.hot, [{ item: "brown hair", uses: 4, total: 10, reason: "" }]);
  assert.deepEqual(check({ keep_hot: [{ item: "Brown_Hair", reason: "asked" }] }, { ledger }).draft.hot,
    [{ item: "brown hair", uses: 4, total: 10, reason: "asked" }]);
  assert.equal(check({ keep_hot: [{ item: "brown hair", reason: " " }] }, { ledger }).draft.hot[0].reason, "");
  assert.deepEqual(check({}, { ledger: {} }).draft.hot, []);
  // Kinks, personalities and name words count too.
  const hot = { "card:A": { characters: 5, kinks: { "free use": 4 }, personalities: { "people pleaser": 4 }, names: { yui: 4 } } };
  assert.deepEqual(check({}, { ledger: hot }).draft.hot.map((h) => h.item), ["free use", "people pleaser", "yui"]);
  // Replacing her sheet: her own old record is not counted against the new one.
  const mine = { ...ledger, "npc:c:hanase yui:1": { characters: 1, tags: { brown_hair: 1 } } };
  assert.deepEqual(check({}, { ledger: mine }).draft.hot.map((h) => h.uses), [5]);
  assert.deepEqual(check({}, { ledger: mine, cast: { "hanase yui": { ledgerKey: "npc:c:hanase yui:1" } } }).draft.hot,
    [{ item: "brown hair", uses: 4, total: 10, reason: "" }]);
  // A rejected sheet reports only its own problems.
  assert.deepEqual(check({ gender: "x" }, { ledger }).problems, ["gender must be girl, boy or other."]);
  assert.equal(isHot(3, 10), false);
  assert.equal(isHot(4, 25), false);
  assert.equal(isHot(4, 0), false);
  assert.equal(isHot(4, 20), true);
});

test("parseSheet joins continuation lines and skips [notes]", () => {
  const s = parseSheet("# A B\nAge: 20, f.\nmore words\n[note]\nKink: x\r\n");
  assert.equal(s.name, "A B");
  assert.deepEqual(s.sections, [{ label: "Age", text: "20, f. more words" }, { label: "Kink", text: "x" }]);
});

// ---------- ledger ----------

test("tally treats missing fields as empty; summary counts card and npc keys", () => {
  const ledger = { "card:A": { characters: 4, tags: { x: 1 } }, "npc:c:a:1": { characters: 1, tags: { x: 2 }, names: { yui: 1 } } };
  assert.deepEqual(tally(ledger, "tags"), { uses: { x: 3 }, total: 5 });
  assert.deepEqual(tally(ledger, "personalities"), { uses: {}, total: 5 });
  assert.deepEqual(tally(ledger, "names"), { uses: { yui: 1 }, total: 5 });
  assert.deepEqual(ledgerSummary(ledger), { total: 5, cards: 1, npcs: 1 });
});

test("importLedger replaces card entries, keeps npc entries, fills new fields", () => {
  const ledger = { "card:Old": { characters: 9, tags: {}, kinks: {} }, "npc:c:a:1": { characters: 1, tags: {}, kinks: {}, personalities: {}, names: {} } };
  const data = { Asakura: { characters: 4, tags: {}, kinks: {} }, DareJar: { characters: 6, tags: {}, kinks: {} }, Kagemura: { characters: 11, tags: {}, kinks: {} } };
  assert.deepEqual(importLedger(ledger, data), { cards: 3, characters: 21 });
  assert.deepEqual(Object.keys(ledger).sort(), ["card:Asakura", "card:DareJar", "card:Kagemura", "npc:c:a:1"]);
  assert.deepEqual(ledger["card:Asakura"], { characters: 4, tags: {}, kinks: {}, personalities: {}, names: {} });
  assert.throws(() => importLedger({}, []), /not a ledger object/);
  assert.throws(() => importLedger({}, {}), /no card entries/);
  const kept = { "card:Old": { characters: 1 } };
  assert.throws(() => importLedger(kept, { x: "nope" }), /no card entries/);
  assert.ok(kept["card:Old"], "a failed import leaves the ledger alone");
});

test("statsBlock lists the palette least used first and flags HOT items", () => {
  const ledger = { "card:A": { characters: 10, tags: { pink_hair: 2, black_hair: 5 }, kinks: {}, personalities: {}, names: {} } };
  const out = statsBlock(ledger, { kinks, personalities });
  const line = out.split("\n").find((l) => l.startsWith("Hair colour:"));
  const at = (s) => line.indexOf(s);
  assert.ok(at("blue hair 0") >= 0 && at("blue hair 0") < at("pink hair 2"), line);
  assert.ok(line.endsWith("black hair 5"), line);
  assert.ok(line.indexOf("pink hair 2") < line.indexOf("black hair 5"));
  assert.equal(out.split("\n").find((l) => l.startsWith("HOT:")), "HOT: black hair 5");
  assert.ok(out.includes("10 characters recorded"));
  assert.ok(out.includes("### Most used tags\nblack hair 5, pink hair 2\n"));
  assert.ok(out.includes("### Most used name words\nnone\n"));
  assert.ok(out.includes("## KINKS (uses; least used first in each category)\n### power\n"));
  assert.ok(out.includes("## PERSONALITIES (uses; least used first in each category)\n### dere\ntsundere 0, kuudere 0"));
  assert.equal(statsBlock({}, { kinks, personalities }).split("\n").find((l) => l.startsWith("HOT:")), "HOT: none");
});

// ---------- injection ----------

const SHEET = (n) => `SHEET-${n}`;
const entry = (n, index, created) => ({ name: n, sheet: SHEET(n), anchor: index === null ? null : { index }, created });
const chat = Array.from({ length: 5 }, (_, i) => ({ name: "A", mes: `m${i}`, send_date: `d${i}` }));
// ST's coreChat: copies whose mes may be regexed; original_mes keeps the stored text.
const core = (items = chat) => items.map((m, index) => ({ ...m, mes: `regexed ${m.mes}`, original_mes: m.mes, index }));
const texts = (c) => c.map((m) => m.mes.replace("regexed ", ""));

test("applyCast (a) inserts a narrator message right after the anchor", () => {
  const c = core();
  const stable = applyCast(c, chat, { yui: entry("yui", 1, 1) }, "normal");
  assert.equal(stable, "");
  assert.deepEqual(texts(c), ["m0", "m1", castText([entry("yui", 1, 1)]), "m2", "m3", "m4"]);
  assert.equal(c[2].extra.type, "narrator");
  assert.equal(c[2].is_system, false);
  assert.equal(c[1].original_mes, "m1");
});

test("applyCast (b) a hidden, deleted or missing anchor goes to the system block", () => {
  const hidden = chat.map((m, i) => (i === 1 ? { ...m, is_system: true } : m));
  const c = core(hidden.filter((m) => !m.is_system));
  const stable = applyCast(c, hidden, { yui: entry("yui", 1, 1) }, "normal");
  assert.equal(c.length, 4);
  assert.equal(stable, `${CAST_HEADER}\n\n${SHEET("yui")}`);
  const whole = core(hidden); // even if the hidden message were still in coreChat, nothing goes after it
  assert.equal(applyCast(whole, hidden, { yui: entry("yui", 1, 1) }, "normal"), stable);
  assert.equal(whole.length, 5);
  for (const [name, e] of [["deleted", entry("a", 9, 1)], ["no anchor", entry("a", null, 1)]]) {
    const d = core();
    assert.equal(applyCast(d, chat, { a: e }, "normal"), `${CAST_HEADER}\n\n${SHEET("a")}`, name);
    assert.equal(d.length, 5, name);
  }
});

test("applyCast (c) two anchors land after the right messages", () => {
  const c = core();
  applyCast(c, chat, { a: entry("a", 1, 1), b: entry("b", 3, 2) }, "normal");
  assert.deepEqual(texts(c), ["m0", "m1", castText([entry("a", 1, 1)]), "m2", "m3", castText([entry("b", 3, 2)]), "m4"]);
});

test("applyCast (d) swiping the anchor reply puts the sheet at the end", () => {
  const c = core(chat.slice(0, 4));
  assert.equal(applyCast(c, chat, { a: entry("a", 4, 1) }, "swipe"), "");
  assert.deepEqual(texts(c), ["m0", "m1", "m2", "m3", castText([entry("a", 4, 1)])]);
  const d = core(chat.slice(0, 4));
  assert.equal(applyCast(d, chat, { a: entry("a", 4, 1) }, "normal"), castText([entry("a", 4, 1)]));
  assert.equal(d.length, 4);
});

test("applyCast (f) continuing the anchor reply puts the sheet before it", () => {
  const c = core();
  assert.equal(applyCast(c, chat, { a: entry("a", 4, 1) }, "continue"), "");
  assert.deepEqual(texts(c), ["m0", "m1", "m2", "m3", castText([entry("a", 4, 1)]), "m4"]);
  const d = core();
  applyCast(d, chat, { a: entry("a", 2, 1) }, "continue");
  assert.deepEqual(texts(d), ["m0", "m1", "m2", castText([entry("a", 2, 1)]), "m3", "m4"]);
});

test("applyCast (g) regenerating the anchor reply puts the sheet at the end", () => {
  const rest = chat.slice(0, 4); // ST already deleted m4
  const c = core(rest);
  assert.equal(applyCast(c, rest, { a: entry("a", 4, 1) }, "regenerate"), "");
  assert.deepEqual(texts(c), ["m0", "m1", "m2", "m3", castText([entry("a", 4, 1)])]);
});

test("applyCast (e) sheets on one anchor share one message in created order", () => {
  const c = core();
  applyCast(c, chat, { late: entry("late", 1, 2), early: entry("early", 1, 1) }, "normal");
  assert.equal(c.length, 6);
  assert.equal(c[2].mes, [CAST_HEADER, SHEET("early"), SHEET("late")].join("\n\n"));
});

test("applyCast keeps an updated NPC's earlier sheet where it was and marks the new one", () => {
  const first = entry("yui", 1, 1);
  const cast = { yui: { ...entry("yui", 3, 2), sheet: "SHEET-yui-2", replaces: true, earlier: [first] } };
  const c = core();
  assert.equal(applyCast(c, chat, cast, "normal"), "");
  assert.deepEqual(texts(c), ["m0", "m1", castText([first]), "m2", "m3",
    `${CAST_HEADER}\n\n[Updated sheet for yui; it replaces the earlier one.]\nSHEET-yui-2`, "m4"]);
  // The earlier sheet's anchor got hidden: only it moves to the system block.
  const hidden = chat.map((m, i) => (i === 1 ? { ...m, is_system: true } : m));
  const h = core(hidden.filter((m) => !m.is_system));
  assert.equal(applyCast(h, hidden, cast, "normal"), castText([first]));
  assert.equal(h.length, 5);
});

test("castText is empty without sheets", () => {
  assert.equal(castText([]), "");
  assert.equal(applyCast(core(), chat, undefined, "normal"), "");
});
