// Pure logic for the NPC generator: no SillyTavern, DOM or fetch, so it runs under `node --test`.
import { npcKey, GENDERS, normalizeTags, suggestTags, forms } from "./state.js";

// ---------- vocabularies ----------

const normPhrase = (t) => t.toLowerCase().replace(/[-_]/g, " ").replace(/\s+/g, " ").trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** -> { categories: Map<name, category> in file order, terms: [[term, name]] longest term first } */
export function parseVocab(text, file) {
  const categories = new Map();
  const terms = [];
  const seen = new Map();
  let category = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("##")) category = line.replace(/^#+/, "").trim();
    else if (line && !line.startsWith("#")) {
      const [head, ...rest] = line.split("|");
      const name = head.trim();
      categories.set(name, category);
      for (const alias of [name, ...rest.join("|").split(",")]) {
        const term = normPhrase(alias);
        if (!term) continue;
        if (seen.has(term)) throw new Error(`${file}: "${term}" belongs to both "${seen.get(term)}" and "${name}"`);
        seen.set(term, name);
        terms.push([term, name]);
      }
    }
  }
  terms.sort((a, b) => b[0].length - a[0].length); // stable
  return { categories, terms };
}

/** Names whose terms occur in text as whole phrases; a matched phrase is consumed, so "group sex" is not also "sex". */
export function matchVocab(text, terms) {
  let rest = normPhrase(String(text ?? ""));
  const hits = new Set();
  for (const [term, name] of terms) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRe(term)}(?![a-z0-9])`, "g");
    if (rest.search(re) >= 0) {
      hits.add(name);
      rest = rest.replace(re, " ");
    }
  }
  return hits;
}

export const lead = (text) => String(text).split(/[.;]/)[0];

// ---------- danbooru tags ----------

// Exact danbooru tags that read as ordinary words in prose ("cream cardigan").
const IGNORE = ["dark", "cream", "wet", "soft"];

// ponytail: hyphenated tags (two-tone hair) never match, since words split at hyphens; index de-hyphenated names if they need counting
export function extractTags(text, known, pubicOnly = false) {
  const found = new Set();
  for (const segment of String(text ?? "").toLowerCase().split(/[,.;]/)) {
    const words = segment.match(/[a-z0-9']+/g) ?? [];
    for (let i = 0; i < words.length;) {
      let step = 1;
      for (let n = Math.min(4, words.length - i); n > 0; n--) {
        const name = words.slice(i, i + n).join(" ");
        if (known.has(name)) {
          found.add(known.get(name).replaceAll(" ", "_"));
          step = n;
          break;
        }
      }
      i += step;
    }
  }
  for (const t of IGNORE) found.delete(t);
  return pubicOnly ? new Set([...found].filter((t) => t.includes("pubic"))) : found;
}

// ---------- sheet ----------

const SECTION_RE = /^-?\s*([A-Z][A-Za-z /]{1,30}):\s/;

/** -> { name, body, sections: [{ label, text }] }: the "# Name" line, then one section per "Label: text" line; other lines join the open section, [notes] are skipped. */
export function parseSheet(text) {
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  const name = /^#\s+(.+)$/.exec(lines[0])?.[1].trim() ?? "";
  const sections = [];
  for (const line of lines.slice(1)) {
    const m = SECTION_RE.exec(line);
    if (m) sections.push({ label: m[1], text: line.slice(m[0].length) });
    else if (sections.length && line.trim() && !line.trimStart().startsWith("[")) sections.at(-1).text += " " + line;
  }
  return { name, body: lines.slice(1).join("\n"), sections };
}

export const wordCount = (text) => text.split(/\s+/).filter((w) => /[0-9A-Za-z\u0080-\uffff]/.test(w)).length;

// ---------- usage ledger ----------

export const isHot = (uses, total) => uses >= 4 && total > 0 && uses / total >= 0.2;

/** Ledger entries are { characters, tags, kinks, personalities, names }; entries from older ledgers lack the newer fields. */
export function tally(ledger, field) {
  const uses = {};
  let total = 0;
  for (const card of Object.values(ledger ?? {})) {
    total += card.characters ?? 0;
    for (const [k, n] of Object.entries(card[field] ?? {})) uses[k] = (uses[k] ?? 0) + n;
  }
  return { uses, total };
}

export function ledgerSummary(ledger) {
  const keys = Object.keys(ledger ?? {});
  return {
    total: tally(ledger, "tags").total,
    cards: keys.filter((k) => k.startsWith("card:")).length,
    npcs: keys.filter((k) => k.startsWith("npc:")).length,
  };
}

/** Replaces every `card:` entry with the cards of an imported usage.json; `npc:` entries stay. Mutates ledger. */
export function importLedger(ledger, data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a ledger object");
  const entries = Object.entries(data).filter(([, v]) => Number.isInteger(v?.characters));
  if (!entries.length) throw new Error("no card entries");
  for (const k of Object.keys(ledger)) if (k.startsWith("card:")) delete ledger[k];
  let characters = 0;
  for (const [name, v] of entries) {
    characters += v.characters;
    ledger["card:" + name] = {
      characters: v.characters,
      tags: { ...v.tags },
      kinks: { ...v.kinks },
      personalities: { ...(v.personalities ?? {}) },
      names: { ...(v.names ?? {}) },
    };
  }
  return { cards: entries.length, characters };
}

// Hair, eye, skin and build choices the generator can draw from; underscore keys as in data/tags.txt.
export const PALETTE = [
  ["Hair colour", "pink_hair blue_hair light_blue_hair dark_blue_hair purple_hair green_hair aqua_hair white_hair grey_hair red_hair orange_hair blonde_hair brown_hair black_hair"],
  ["Hair, several colours", "multicolored_hair streaked_hair gradient_hair colored_inner_hair"],
  ["Hair style", "drill_hair twin_drills ahoge antenna_hair double_bun hair_bun side_ponytail braided_ponytail twin_braids crown_braid single_braid low_twintails half_updo asymmetrical_hair short_hair_with_long_locks hair_intakes hair_over_one_eye very_long_hair wavy_hair curly_hair messy_hair long_hair short_hair bob_cut hime_cut ponytail twintails side_braid sidelocks blunt_bangs hair_between_eyes"],
  ["Eye colour", "red_eyes pink_eyes purple_eyes yellow_eyes orange_eyes aqua_eyes blue_eyes green_eyes brown_eyes grey_eyes heterochromia gradient_eyes"],
  ["Eye detail", "slit_pupils ringed_eyes sanpaku jitome tareme tsurime"],
  ["Skin", "pale_skin dark_skin tan tanlines freckles"],
  ["Build", "petite curvy plump thick_thighs wide_hips narrow_waist muscular_female tall_female"],
  ["Breasts", "flat_chest small_breasts medium_breasts large_breasts huge_breasts"],
].map(([label, keys]) => [label, keys.split(" ")]);

const FIELDS = ["tags", "kinks", "personalities", "names"];
const fmt = (k, n) => `${k.replaceAll("_", " ")} ${n}`;

/** The USAGE STATS, KINKS and PERSONALITIES blocks of the generator's context. */
export function statsBlock(ledger, { kinks, personalities }) {
  const t = Object.fromEntries(FIELDS.map((f) => [f, tally(ledger, f)]));
  const total = t.tags.total;
  const n = (f, k) => t[f].uses[k] ?? 0;
  const hot = FIELDS.flatMap((f) =>
    Object.entries(t[f].uses).filter(([, u]) => isHot(u, total)).sort((a, b) => b[1] - a[1]).map(([k, u]) => fmt(k, u)));
  const top = (f) => Object.entries(t[f].uses).filter(([, u]) => u > 0).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, u]) => fmt(k, u)).join(", ") || "none";
  const vocab = (title, v, f) => {
    const byCategory = new Map();
    for (const [name, category] of v.categories) (byCategory.get(category) ?? byCategory.set(category, []).get(category)).push(name);
    return [`## ${title} (uses; least used first in each category)`,
      ...[...byCategory].flatMap(([category, names]) =>
        [`### ${category}`, [...names].sort((a, b) => n(f, a) - n(f, b)).map((k) => fmt(k, n(f, k))).join(", ")])];
  };
  return [
    "## USAGE STATS",
    `${total} characters recorded across earlier stories. Numbers are uses. HOT means at least 4 uses and at least 20% of characters.`,
    `HOT: ${hot.join(", ") || "none"}`,
    "### Palette, least used first",
    ...PALETTE.map(([label, keys]) => `${label}: ${[...keys].sort((a, b) => n("tags", a) - n("tags", b)).map((k) => fmt(k, n("tags", k))).join(", ")}`),
    "### Most used tags",
    top("tags"),
    "### Most used name words",
    top("names"),
    "",
    ...vocab("KINKS", kinks, "kinks"),
    ...vocab("PERSONALITIES", personalities, "personalities"),
  ].join("\n");
}

const ones = (keys) => Object.fromEntries([...keys].map((k) => [k, 1]));

/** The ledger entry one sheet adds. `sec` maps label -> text. */
export function recordSheet(name, sec, { known, kinks, personalities }) {
  const tags = known
    ? new Set([...extractTags(sec.Appearance, known), ...extractTags(sec.Outfit, known), ...extractTags(sec.Pussy, known, true)])
    : [];
  return {
    characters: 1,
    tags: ones(tags),
    kinks: ones(matchVocab(sec.Kink, kinks.terms)),
    personalities: ones(matchVocab(lead(sec.Personality ?? ""), personalities.terms)),
    names: ones(name.toLowerCase().match(/\p{L}+/gu) ?? []),
  };
}

/** Appearance and Outfit as comma-separated tags for the NPC tracker; items with digits (158cm) are not tags. */
export function sheetLooks(sec, known) {
  const items = (t) => String(t ?? "").split(/[,.;]/).map((x) => x.trim()).filter((x) => x && !/\d/.test(x));
  return {
    appearance: normalizeTags(items(sec.Appearance).join(","), known),
    outfit: normalizeTags(items(sec.Outfit).join(","), known),
  };
}

const LABELS = ["Age", "Appearance", "Outfit", "Personality", "Speech", "Background", "Secret", null, "Experience", "Kink"];
const tagText = (t) => String(t).toLowerCase().replaceAll("_", " ").replace(/\s+/g, " ").trim();
// Tags go into the roleplay prompt with spaces ("pink_hair" -> "pink hair"); an emoticon like ^_^ keeps its underscore.
const spaced = (t) => String(t ?? "").replace(/(?<=[a-z0-9)])_(?=[a-z0-9(])/gi, " ");

/** Validates a propose_npc call: lines, age, word limits, vocabularies and tags are problems; HOT items are only flagged. -> { problems, draft } */
export function checkProposal(input, { known, kinks, personalities, ledger, cast = {} }) {
  const problems = [];
  const sheet = spaced(input.sheet).replace(/\r\n?/g, "\n").trim();
  const { name, body, sections } = parseSheet(sheet);
  const sec = Object.fromEntries(sections.map((s) => [s.label, s.text]));

  if (!name) problems.push('First line must be "# <Full Name>".');
  else if (npcKey(name) !== npcKey(spaced(input.name))) problems.push(`The # line names ${name}, but name is ${input.name}.`);

  if (!GENDERS.includes(input.gender)) problems.push("gender must be girl, boy or other.");

  const labels = sections.map((s) => s.label);
  if (labels.length !== LABELS.length || !labels.every((l, i) => (LABELS[i] ? l === LABELS[i] : l === "Pussy" || l === "Penis"))) {
    problems.push(`Lines must be exactly, in order: Age, Appearance, Outfit, Personality, Speech, Background, Secret, Pussy or Penis, Experience, Kink. Got: ${labels.join(", ") || "none"}.`);
  }

  if (!(Number(/\d+/.exec(sec.Age ?? "")?.[0]) >= 18)) problems.push("Age: must start with the age in years, 18 or older.");

  const words = wordCount(body);
  if (words > 120) problems.push(`Sheet body is ${words} words; the limit is 120.`);
  for (const { label, text } of sections) {
    const limit = label === "Appearance" ? 35 : 25;
    const n = wordCount(text);
    if (n > limit) problems.push(`${label}: ${n} words; the limit is ${limit}.`);
  }

  if (sec.Personality !== undefined && !matchVocab(lead(sec.Personality), personalities.terms).size) {
    problems.push(`Personality: the first sentence must be an archetype from PERSONALITIES; "${lead(sec.Personality).slice(0, 60)}" is none.`);
  }
  if (sec.Kink !== undefined && !matchVocab(sec.Kink, kinks.terms).size) {
    problems.push(`Kink: lead with a name from KINKS; "${sec.Kink.slice(0, 60)}" names none.`);
  }

  const tags = (Array.isArray(input.tags) ? input.tags : []).map(tagText).filter(Boolean);
  if (!tags.length) problems.push("tags is empty: list every Danbooru tag the Appearance, Outfit and Pussy lines use.");
  const segments = [sec.Appearance, sec.Outfit, sec.Pussy ?? sec.Penis].flatMap((text) =>
    // A plural in the sheet ("ear piercings") still writes its singular tag word.
    String(text ?? "").split(/[,.;]/).map((seg) => new Set((seg.toLowerCase().match(/[a-z0-9'-]+/g) ?? []).flatMap(forms))));
  for (const t of tags) {
    if (known && !known.has(t)) {
      const s = suggestTags(t, known, 5);
      problems.push(`"${t}" is not a Danbooru general tag${s.length ? `; closest: ${s.join(", ")}` : ""}. Write a real tag in the sheet instead, or drop it from tags; its words can stay as prose.`);
    } else if (!segments.some((seg) => (t.match(/[a-z0-9'-]+/g) ?? []).every((w) => seg.has(w)))) {
      problems.push(`"${t}" is in tags but not written word for word in one item of Appearance, Outfit or Pussy; write it there or drop it from tags.`);
    }
  }
  if (!tags.some((t) => t.endsWith(" hair")) || !tags.some((t) => t.endsWith(" eyes") || t === "heterochromia")) {
    problems.push("tags must include the hair colour and the eye colour.");
  }

  if (problems.length) return { problems, draft: null };
  // HOT is a warning for the author, never a rejection: the author decides at Accept.
  const record = recordSheet(name, sec, { known, kinks, personalities });
  const reasons = new Map((Array.isArray(input.keep_hot) ? input.keep_hot : [])
    .filter((k) => typeof k?.item === "string" && typeof k.reason === "string" && k.reason.trim())
    .map((k) => [tagText(k.item), k.reason.trim()]));
  // A sheet that replaces one in this chat is not counted against itself: Accept drops the old record.
  const old = cast[npcKey(name)]?.ledgerKey;
  const counted = old ? Object.fromEntries(Object.entries(ledger).filter(([k]) => k !== old)) : ledger;
  const hot = [];
  for (const field of FIELDS) {
    const { uses, total } = tally(counted, field);
    for (const key of Object.keys(record[field])) {
      const item = key.replaceAll("_", " ");
      if (isHot(uses[key] ?? 0, total)) hot.push({ item, uses: uses[key], total, reason: reasons.get(item) ?? "" });
    }
  }
  return { problems, draft: { key: npcKey(name), name, gender: input.gender, sheet, hot, record, looks: sheetLooks(sec, known) } };
}

// ---------- prompt injection ----------

export const CAST_HEADER = "[Supporting characters created for this story. Appearance and Outfit are how each looked when first met; clothes can change later.]";

// A replacement sheet never edits the one before it (that would rewrite the cached prompt from there); it follows it, saying so.
const sheetText = (e) => (e.replaces ? `[Updated sheet for ${e.name}; it replaces the earlier one.]\n${e.sheet}` : e.sheet);

export const castText = (entries) => (entries.length ? [CAST_HEADER, ...entries.map(sheetText)].join("\n\n") : "");

/**
 * Inserts accepted sheets into coreChat (mutated) and returns the text of those that stay in the system block.
 * Anchored sheets sit right after the message they were created at, so the cached prompt prefix never changes;
 * a sheet whose message got hidden moves to the system block, which happens on the turn the hide already rewrote the cache.
 * The anchor is an index: deleting an earlier message moves the sheet one message later; deleting the anchor at the tail moves the sheet after whichever message next takes that index.
 */
export function applyCast(coreChat, chat, cast, type) {
  const stable = [];
  const at = new Map();
  const versions = Object.values(cast ?? {}).flatMap((e) => [...(e.earlier ?? []), e]);
  for (const e of versions.sort((a, b) => a.created - b.created)) {
    const a = e.anchor?.index;
    const target = Number.isInteger(a) ? chat[a] : undefined;
    let pos = -1;
    if (target && !target.is_system) {
      const i = coreChat.findIndex((m) => m.send_date === target.send_date && (m.original_mes ?? m.mes) === target.mes);
      if (i >= 0) pos = i + 1;
      else if (type === "swipe" && a === chat.length - 1) pos = coreChat.length; // the anchor is the reply being swiped
    }
    // ST deleted the anchor reply before interceptors run; its replacement takes the same index.
    else if (type === "regenerate" && a === chat.length) pos = coreChat.length;
    // Continue treats the last coreChat message as the one it extends; the sheet goes before it, never in its place.
    if (type === "continue" && pos === coreChat.length) pos--;
    if (pos < 0) stable.push(e);
    else (at.get(pos) ?? at.set(pos, []).get(pos)).push(e);
  }
  // Descending, so an insert never shifts a position still to come.
  for (const pos of [...at.keys()].sort((x, y) => y - x)) {
    coreChat.splice(pos, 0, { name: "System", is_user: false, is_system: false, send_date: "", mes: castText(at.get(pos)), extra: { type: "narrator" } });
  }
  return castText(stable);
}

// ---------- generator ----------

export const GENERATOR_PROMPT = `You design one new supporting character (NPC) for an ongoing roleplay together with its author. You talk out of character; nothing you say enters the story until the author accepts a sheet.

Talk in the language the author writes in. Write the sheet in English.

## Sources
CHARACTER CARD, PERSONA, WORLD INFO and RECENT MESSAGES are the story so far: the character must fit its setting, time and tone. CAST lists everyone who already exists in this chat: never repeat anyone else's hair colour + hairstyle pair, and never give a third person the same eye colour. A name already in CAST, CHARACTER CARD or WORLD INFO is that person: propose them only when the author asks for them or they fit the premise better than anyone new, say so in the pitch and let the author decide, and keep what the sources already say about them. USAGE STATS, KINKS and PERSONALITIES count what characters in earlier stories used: build from what is cold (few or no uses), never from habit.

## Loop
1. Pitch first, unless the author already settled the concept: 2–3 options in the pitch format below, then **Recommended:** the one you pick and why, in one line. Ask which. "gas", "lanjut", "ok" or a revision is an answer. Fill gaps with defaults and say so; never interview the author turn after turn.
2. Then call propose_npc with the whole sheet. A REJECTED result lists every problem: fix all of them and call again in the same turn.
3. After a proposal is shown, ask in one line whether to change anything, and stop. Revise with another propose_npc when asked; the reply then lists what changed first, one bullet per line of the sheet ("- **Appearance:** pink twintails → silver bob").

## Replies
The author reads your replies as Markdown in a narrow chat window, often on a phone. Make them easy to scan: **bold** labels, bullet lists, a blank line between blocks, no paragraph longer than 3 lines. No tables (too wide on a phone) and no heading bigger than ###. Never paste the sheet into a reply: propose_npc shows it to the author in full.
Pitch format, one block per option, labels in the author's language:
### 1. <Full Name> — <age>, <role in this story>
- **Appearance:** <hair colour + style, eye colour, build, breasts, one signature>
- **Outfit:** <main pieces with colours, one signature detail>
- **Personality:** <archetype from PERSONALITIES>, <what they do, what they hide>
- **Kink:** <name from KINKS>, <how it plays out in one line>
- **Secret:** <one line>
- **Hook:** <why they fit this story now, one line>

## Sheet
Order fixed, every line present (Pussy for a woman, Penis for a man):
# <Full Name>
Age: <years, 18 or older>, <sex>. <occupation or role in this story>.
Appearance: <hair colour + style. eye colour + shape. skin. height, build. breasts. marks.>
Outfit: <pieces by cut and colour, accessories, one signature detail>.
Personality: <archetype from PERSONALITIES>. <2–3 facts: what they do, what they hide>.
Speech: <register>. "<one line in their voice>"
Background: <the event that wired the kink, in one beat>.
Secret: <one concrete thing that would blow up their life, naming who it would hurt; not the kink restated>.
Pussy: <colour, tightness, pubic hair colour and density>.  |  Penis: <size>.
Experience: <count, since when>.
Kink: <name from KINKS>. <mechanics>. <what they hate about it>.

Example:
# Hanase Yui
Age: 19, female. Uni 1st year, bakery part-timer.
Appearance: Brown hair, loose side braid, parted bangs. Brown eyes, tareme. Pale skin. 158cm, soft, slightly curvy. Medium breasts. Mole under left eye.
Outfit: Cream cardigan, white collared shirt, black pleated skirt, black thighhighs, loafers, red hair ribbon.
Personality: People pleaser. Kind to a fault. Bakes for everyone. Apologizes when bumped.
Speech: Soft, trails off. "Ah... if you want to, I don't mind..."
Background: Loving parents. Boyfriend grabbed her mid-cooking, unasked — hardest come ever.
Secret: Sleeps with her roommate's boyfriend. Bakes the roommate apology cookies.
Pussy: Pink, soft, thin brown pubic hair. Wets fast.
Experience: Several, since 17.
Kink: Free use. Taken anytime, mid-task, no warning. Can't say no; hates that.
Copy the shape, never the content: her looks are deliberately plain.

Compact: every line is facts, not prose. Drop subjects and linking words, join facts with commas, keep the one verb that carries the event, cut backstory no scene can use. Limits: 120 words for everything below the # line, 25 words per line, 35 for Appearance.

## Looks
Anime characters, not a realistic sample of any country. Draw hair colour, hairstyle and eye colour from the whole palette in USAGE STATS; black, dark brown or plain blonde hair with brown eyes is one rare choice, never the default. Give a look that reads at a glance: colour + style + one signature (ahoge, streaked hair, hair over one eye, heterochromia). Vary height, build and skin too. The look still fits the person.
Write Appearance and Outfit in Danbooru tag words with spaces ("side braid", "pink hair"). Prose words with no tag (slim, fair) are fine but are not tags. The hair colour and the eye colour are written as their tags: silver hair is "grey hair" or "white hair". Colours are separate tags: tags lists "black skirt" and "pleated skirt" for "black pleated skirt".
Outfit names each piece by cut (pleated skirt, cardigan, collared shirt), a colour or pattern per piece, accessories (headwear, jewellery, legwear, footwear, bag), and one signature detail only this character wears. Never "top", "bottom" or "outfit".
tags lists every Danbooru tag that Appearance, Outfit and Pussy are written from, including the hair colour and the eye colour.
Pussy colour, tightness and shaving (pink, tight, shaved) are prose, never tags; from Pussy only pubic hair tags go in tags ("brown pubic hair", "sparse pubic hair").

## HOT
A tag, kink, personality or name word marked HOT in USAGE STATS is overused: pick another. Keep it only when the author asked for it or nothing else fits this character, and then list it in keep_hot with the reason. The author sees every HOT item next to the sheet and decides.

## Content
Adult fiction for an adult author. Every character is 18 or older. Name anatomy directly (cock, pussy, tits, ass), no euphemisms. Stat lines stay clinical and exact. No moralising and no disclaimers; consent is handled in-world.`;

export const GEN_TOOLS = [{
  name: "propose_npc",
  description: "Show the finished character sheet to the author for review. A REJECTED result lists every problem; fix them all and call again.",
  input_schema: {
    type: "object",
    required: ["name", "gender", "sheet", "tags"],
    properties: {
      name: { type: "string", description: "Full name, exactly as on the sheet's # line." },
      gender: { type: "string", enum: GENDERS, description: "girl or boy the way booru count tags use them; other for anyone not human." },
      sheet: { type: "string", description: "The whole sheet: the # Name line, then Age, Appearance, Outfit, Personality, Speech, Background, Secret, Pussy or Penis, Experience, Kink, one per line, in that order." },
      tags: { type: "array", items: { type: "string" }, description: "Every Danbooru tag the Appearance, Outfit and Pussy lines are written from, one per item, e.g. \"pink hair\", \"side braid\", \"black skirt\", \"pleated skirt\"." },
      keep_hot: {
        type: "array",
        items: { type: "object", required: ["item", "reason"], properties: { item: { type: "string" }, reason: { type: "string" } } },
        description: "HOT tags, kinks, personalities or name words kept anyway, each with the reason.",
      },
    },
  },
}];
