// Pure logic: no SillyTavern, DOM or fetch, so it runs under `node --test`.

export const MODULE = "comfystate";

export const npcKey = (name) => String(name).trim().toLowerCase();

const OUTFIT = "Comma-separated tags for everything known they wear right now, head to toe, covered layers included; underwear once the text mentions it or it comes into view; topless or bottomless when partly undressed; \"nude\" when wearing nothing. One garment per tag: exact type with colour, material or pattern, e.g. \"black dolphin shorts\", not \"black shorts\".";

export const RATINGS = ["safe", "sensitive", "nsfw", "explicit"];
export const GENDERS = ["girl", "boy", "other"];

export const TOOLS = [
  { name: "add_npc",
    description: "Register a character who appears in the story and is not in NPC STATE yet. Only named or recurring characters. When CHARACTER CARD or WORLD INFO describes them, take their looks and default clothes from there.",
    input_schema: { type: "object", required: ["name", "gender", "appearance", "outfit", "evidence"], properties: {
      name: { type: "string" },
      gender: { type: "string", enum: GENDERS, description: "girl or boy the way booru count tags use them (any age); other for anyone not human." },
      appearance: { type: "string", description: "Comma-separated Danbooru tags for permanent looks only, as specific as possible: hair length, hair colour, hairstyle, bangs, eye colour, skin, build, distinctive marks, glasses always worn. NEVER clothing or subjective tags. Example: \"very long hair, dark blue hair, braid, blunt bangs, purple eyes, pale skin, freckles, petite, rectangular eyewear\"." },
      outfit: { type: "string", description: `${OUTFIT} CHARACTER CARD and WORLD INFO clothes are only a default: when the messages show them in other clothes, use those and drop the default garments they replace; never keep a replaced garment as a covered layer. Rewrite card tags one garment per tag: "white floral sundress", not "sundress, floral print".` },
      evidence: { type: "string", description: "Short exact quote from the provided text that supports this. One continuous span, no ellipsis." } } } },
  { name: "set_outfit",
    description: "Call ONLY when PREVIOUS MESSAGE or NEW MESSAGE explicitly changes what a character in NPC STATE is wearing or how it is worn (changes, undresses, unbuttons a shirt, rolls up sleeves, puts on a coat), or reveals a garment missing from their outfit. Never call it just to restate or reword. Replace the whole outfit; copy unchanged items from NPC STATE word for word.",
    input_schema: { type: "object", required: ["name", "outfit", "evidence"], properties: {
      name: { type: "string" }, outfit: { type: "string", description: `${OUTFIT} Drop every garment the change replaces; never keep a replaced garment as a covered layer.` },
      evidence: { type: "string", description: "Short exact quote from PREVIOUS MESSAGE or NEW MESSAGE describing the change. One continuous span, no ellipsis." } } } },
  { name: "generate_image",
    description: "Illustrate the NEW MESSAGE. Call at most once. Looks and visible clothes are added to the image automatically.",
    input_schema: { type: "object", required: ["characters", "count", "scene", "rating"], properties: {
      characters: { type: "array", description: "Characters from NPC STATE or your add_npc calls who are visible in the image.", items: { type: "object", required: ["name", "visible_outfit"], properties: {
        name: { type: "string" },
        visible_outfit: { type: "string", description: "Tags copied word for word from this character's outfit (NPC STATE after your add_npc and set_outfit calls) that show in this framing. Leave out what the framing cuts off or anything covers (other clothes, a blanket, a desk, another character). \"\" when none of it shows." } } } },
      count: { type: "string", description: "Comma-separated count tags for who is in the image, matching characters, e.g. \"1girl, solo\" or \"1girl, 1boy\". Only here, never in scene." },
      scene: { type: "string", description: "Comma-separated tags: exactly one framing tag (close-up, portrait, upper body, cowboy shot, full body), a camera angle (pov, from above, from below, from behind, from side; always one with two characters), then pose, action, expression, location, lighting. NEVER count tags, looks (hair, eyes, body shape), clothing or subjective tags. No restyling tags (high contrast, colorful, monochrome, greyscale, lineart, sketch, blurry, depth of field, wet, anime screenshot, simple background) unless the text describes exactly that look; otherwise name the actual colours or light (red theme, sunset, backlighting). A concrete location with things in it (classroom, desk, window, chalkboard), not just \"indoors\"." },
      rating: { type: "string", enum: RATINGS, description: "The most explicit thing the image shows, as Danbooru rates it: safe (nothing sexual), sensitive (suggestive: underwear, swimsuit, revealing clothes, breast or ass focus), nsfw (nudity without exposed genitals, such as nipples or a bare ass; groping, heavy kissing, implied sex), explicit (exposed pussy, penis or anus; sex acts; cum or pussy juice)." },
      action: { type: "string", description: "Only with two or more characters: one or two short plain English sentences saying who does what to whom, every character by name, no pronouns, such as \"Rin pours tea for Kaito.\" Say who is on the left or right only when they stand or sit apart, such as \"Rin stands on the left.\" \"\" with one character." },
      ar: { type: "string", enum: ["portrait", "square", "landscape"], description: "Image shape: portrait = tall, landscape = wide. Not the framing." } } } },
];

// uptoIndex inclusive. A patch whose send_date differs from its message's is stale (swipe/continue).
export function outfitsAt(chat, uptoIndex) {
  const outfits = {};
  for (let i = 0; i <= uptoIndex; i++) {
    const p = chat[i]?.extra?.[MODULE];
    if (!p || p.send_date !== chat[i].send_date) continue;
    for (const op of [...(p.ops ?? []), ...(p.user ?? [])]) outfits[op.name] = op.outfit;
  }
  return outfits;
}

/** data/tags.txt -> Map of every known name to its tag: "tag" lines (most-used first) map to themselves, "alias<TAB>tag" lines to the tag. */
export const parseTags = (text) => new Map(text.split("\n").filter(Boolean).map((line) => {
  const [name, tag = name] = line.split("\t");
  return [name, tag];
}));

/** The word or tag, then its singular candidates in order ("ponies" -> ponies, pony, poni, ponie). */
export const forms = (t) => [t, t.endsWith("ies") && t.slice(0, -3) + "y", t.endsWith("es") && t.slice(0, -2), t.endsWith("s") && t.slice(0, -1)].filter(Boolean);

// The first of forms(t) that `known` has wins, as the tag it names (an alias gives its tag). No match stays as is.
const canonical = (t, known) => (known && known.get(forms(t).find((x) => known.has(x)))) || t;

export function normalizeTags(text, known) {
  const tags = String(text ?? "").split(",")
    .map((t) => canonical(t.toLowerCase().replaceAll("_", " ").replace(/\s+/g, " ").trim(), known))
    .filter(Boolean);
  return [...new Set(tags)].join(", ");
}

// Candidates: tags containing the last keyword (>= 3 chars) as a whole word, no parentheses.
// Ranked by keywords matched, then by `known` iteration order (= popularity). Aliases are never suggested.
export function suggestTags(tag, known, limit = 5) {
  const keys = String(tag).toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  if (!keys.length) return [];
  const core = keys[keys.length - 1];
  const hits = [];
  for (const [t, tag] of known) {
    if (t !== tag || /[()]/.test(t)) continue;
    const words = t.split(" ");
    if (!words.includes(core)) continue;
    hits.push({ t, score: keys.filter((k) => words.includes(k)).length });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit).map((h) => h.t); // sort is stable
}

const norm = (t) => String(t ?? "").toLowerCase().replace(/["'“”‘’`*]/g, "").replace(/_/g, " ").replace(/\s+/g, " ");

// Every piece (split at "..."/"…", >= 3 chars) must occur in source, and at least one must exist.
function hasEvidence(evidence, source) {
  const src = norm(source);
  const pieces = norm(evidence).split(/\.\.\.|…/).map((p) => p.trim()).filter((p) => p.length >= 3);
  return pieces.length > 0 && pieces.every((p) => src.includes(p));
}

const AR = ["portrait", "square", "landscape"];

export function applyToolCalls(calls, { npcs, outfits, messageText, seedText, known }) {
  const cur = Object.assign(Object.create(null), npcs); // no prototype keys like "constructor"
  const npcAdds = [], ops = [], rejected = [];
  let image = null, imageSeen = false;
  const reject = (tool, input, reason) => {
    rejected.push({ tool, input, reason });
    console.warn("[ComfyState]", "rejected", tool, reason, input);
  };

  for (const { name: tool, input = {} } of calls) {
    const name = String(input.name ?? "").trim();
    const key = npcKey(name);
    if (tool === "add_npc") {
      if (!name) reject(tool, input, "empty name");
      else if (cur[key]) reject(tool, input, `${name} already exists`);
      else if (!hasEvidence(input.evidence, `${messageText}\n${seedText}`)) reject(tool, input, "evidence not found in text");
      else {
        const appearance = normalizeTags(input.appearance, known), outfit = normalizeTags(input.outfit, known);
        if (!appearance || !outfit) { reject(tool, input, "empty appearance or outfit"); continue; }
        const gender = String(input.gender ?? "").trim().toLowerCase();
        const g = GENDERS.includes(gender) ? gender : "";
        cur[key] = { name, gender: g, appearance, lora: "" };
        npcAdds.push({ key, name, gender: g, appearance });
        ops.push({ name: key, outfit });
      }
    } else if (tool === "set_outfit") {
      if (!cur[key]) reject(tool, input, `unknown character ${name}`);
      else if (!hasEvidence(input.evidence, messageText)) reject(tool, input, "evidence not found in messages");
      else {
        const outfit = normalizeTags(input.outfit, known);
        if (!outfit) reject(tool, input, "empty outfit");
        else ops.push({ name: key, outfit });
      }
    } else if (tool === "generate_image") {
      if (imageSeen) continue;
      imageSeen = true;
      const count = normalizeTags(input.count, known);
      // Count tags go first in the prompt; drop any the LLM also put in scene.
      const counted = new Set(count.split(", "));
      const scene = normalizeTags(input.scene, known).split(", ").filter((t) => !counted.has(t)).join(", ");
      if (!scene) { reject(tool, input, "empty scene"); continue; }
      const characters = [], visible = {};
      for (const c of Array.isArray(input.characters) ? input.characters : []) {
        const k = npcKey(c?.name ?? c);
        if (!cur[k] || characters.includes(k)) continue;
        characters.push(k);
        // "" = no clothes in the image; no field = unknown, the image is skipped at render.
        if (typeof c?.visible_outfit === "string") visible[k] = normalizeTags(c.visible_outfit, known);
        else reject(tool, c, `no visible_outfit for ${k}`);
      }
      const r = String(input.rating ?? "").trim().toLowerCase();
      image = {
        characters, visible, count, scene, ar: AR.includes(input.ar) ? input.ar : "portrait",
        rating: RATINGS.includes(r) ? r : null,
        action: String(input.action ?? "").replace(/\s+/g, " ").trim(),
      };
    } else reject(tool, input, "unknown tool");
  }
  // visible_outfit may only pick from the outfit as of this response; unknown tags are reported (dropped at render).
  if (image) {
    const now = Object.assign(Object.create(null), outfits);
    for (const op of ops) now[op.name] = op.outfit;
    for (const [k, tags] of Object.entries(image.visible)) {
      let have = new Set(normalizeTags(now[k], known).split(", "));
      // A WHOLE_BODY tag the outfit lacks is an undress set_outfit missed: record it, keeping the listed garments.
      if (tags.split(", ").some((t) => WHOLE_BODY.has(t)) && ![...have].some((t) => WHOLE_BODY.has(t))) {
        const outfit = visibleOutfit(now[k], tags, known);
        ops.push({ name: k, outfit });
        have = new Set(outfit.split(", "));
      }
      const missing = tags.split(", ").filter((t) => t && !have.has(t));
      if (missing.length) reject("generate_image", { name: k, visible_outfit: tags }, `not in ${k}'s outfit: ${missing.join(", ")}`);
    }
  }
  return { npcAdds, ops, image, rejected };
}

const LABEL = { girl: "a girl", boy: "a boy" }; // "other" gets no label: no article fits every non-human

// ComfyUI reads "(x)" as weighting, and Anima learned booru tags with escaped parentheses: "star \(sky\)".
const esc = (t) => String(t ?? "").replace(/(?<!\\)[()]/g, "\\$&");

// Prepend is the user's text: weights stay as written; its rating tags yield to the image's rating.
export function buildPositivePrompt(prepend, { characters, count, scene, rating, action }, npcs, outfits) {
  const head = [
    ...String(prepend ?? "").split(",").map((t) => t.trim()).filter((t) => t && !(rating && RATINGS.includes(t.toLowerCase()))),
    rating, esc(count),
  ].filter(Boolean).join(", ");
  if (characters.length < 2) {
    const looks = characters.map((k) => [npcs[k].lora, esc(npcs[k].appearance), esc(outfits[k])].filter(Boolean).join(", "));
    return [[head, ...looks, esc(scene)].filter(Boolean).join(", "), esc(action)].filter(Boolean).join("\n");
  }
  // Two or more: one line per character, name first, so the encoder ties looks and clothes to the right person.
  const lines = characters.map((k) => {
    const n = npcs[k];
    let line = LABEL[n.gender] ? `${esc(n.name)}, ${LABEL[n.gender]}` : esc(n.name);
    if (n.appearance) line += ` with ${esc(n.appearance)}`;
    if (outfits[k]) line += `, wearing ${esc(outfits[k])}`;
    return [n.lora, `${line}.`].filter(Boolean).join(" ");
  });
  return [head, ...lines, esc(scene), esc(action)].filter(Boolean).join("\n");
}

// Whole-body states: whatever part of the body is in frame shows them, so the LLM's list cannot drop them.
const WHOLE_BODY = new Set(["nude", "completely nude"]);

// The outfit's own tags (wording, order) that `visible` lists, plus any WHOLE_BODY tags; "" lists nothing.
// A WHOLE_BODY tag only `visible` has still shows: applyToolCalls records it, but a user edit or an older image can lack it.
// null when there is no list or nothing listed is in the outfit or WHOLE_BODY: what shows is unknown.
export function visibleOutfit(outfit, visible, known) {
  if (typeof visible !== "string") return null;
  // Normalized again: a list stored before an alias was known still holds the alias.
  const keep = new Set(normalizeTags(visible, known).split(", "));
  let listed = 0, whole = false;
  const tags = String(outfit ?? "").split(",").map((t) => t.trim()).filter(Boolean).filter((t) => {
    const n = normalizeTags(t, known);
    if (WHOLE_BODY.has(n)) whole = true;
    if (!keep.has(n)) return WHOLE_BODY.has(n);
    listed++;
    return true;
  });
  const body = [...keep].find((t) => WHOLE_BODY.has(t));
  if (body) { listed++; if (!whole) tags.push(body); }
  return listed || visible === "" ? tags.join(", ") : null;
}

// split/join, not String.replace: replace would read "$&" in a prompt as a pattern.
export function fillWorkflow(workflow, values) {
  let s = JSON.stringify(workflow);
  for (const [k, v] of Object.entries(values)) s = s.split(`"{{${k}}}"`).join(JSON.stringify(v));
  return JSON.parse(s);
}

// ComfyInject's placeholder set, so its workflows paste in unchanged.
export const workflowValues = (s, { positive, width, height, seed }) => ({
  CHECKPOINT: s.checkpoint, POSITIVE_PROMPT: positive, NEGATIVE_PROMPT: s.negative_prompt,
  WIDTH: width, HEIGHT: height, SEED: seed,
  STEPS: s.steps, CFG: s.cfg, SAMPLER: s.sampler, SCHEDULER: s.scheduler, DENOISE: s.denoise,
});
