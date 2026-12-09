// Pure logic: no SillyTavern, DOM or fetch, so it runs under `node --test`.

export const MODULE = "comfystate";

export const npcKey = (name) => String(name).trim().toLowerCase();

export const TOOLS = [
  { name: "add_npc",
    description: "Register a character who appears in the story and is not in NPC STATE yet. Only named or recurring characters.",
    input_schema: { type: "object", required: ["name", "appearance", "outfit", "evidence"], properties: {
      name: { type: "string" },
      appearance: { type: "string", description: "Comma-separated booru tags for permanent looks only: body, face, hair colour/length/style, eyes, skin. NEVER clothing." },
      outfit: { type: "string", description: "Comma-separated tags for what they wear right now." },
      evidence: { type: "string", description: "Short exact quote from the provided text that supports this. One continuous span, no ellipsis." } } } },
  { name: "set_outfit",
    description: "Call ONLY when PREVIOUS MESSAGE or NEW MESSAGE explicitly changes what a character in NPC STATE is wearing. Replace the whole outfit.",
    input_schema: { type: "object", required: ["name", "outfit", "evidence"], properties: {
      name: { type: "string" }, outfit: { type: "string" },
      evidence: { type: "string", description: "Short exact quote from PREVIOUS MESSAGE or NEW MESSAGE describing the change. One continuous span, no ellipsis." } } } },
  { name: "generate_image",
    description: "Illustrate the NEW MESSAGE. Call at most once.",
    input_schema: { type: "object", required: ["characters", "scene"], properties: {
      characters: { type: "array", items: { type: "string" }, description: "Names from NPC STATE visible in the image." },
      scene: { type: "string", description: "Comma-separated tags: pose, action, expression, camera framing, location, lighting. NEVER hair, eyes, body or clothing." },
      ar: { type: "string", enum: ["portrait", "square", "landscape"] } } } },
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

// Singular candidates in order; the first one `known` has wins. Known tags and unknown-without-match stay as is.
const singular = (t, known) => {
  if (!known || known.has(t)) return t;
  const c = [t.endsWith("ies") && t.slice(0, -3) + "y", t.endsWith("es") && t.slice(0, -2), t.endsWith("s") && t.slice(0, -1)];
  return c.find((x) => x && known.has(x)) ?? t;
};

export function normalizeTags(text, known) {
  const tags = String(text ?? "").split(",")
    .map((t) => singular(t.toLowerCase().replaceAll("_", " ").replace(/\s+/g, " ").trim(), known))
    .filter(Boolean);
  return [...new Set(tags)].join(", ");
}

// Candidates: tags containing the last keyword (>= 3 chars) as a whole word, no parentheses.
// Ranked by keywords matched, then by `known` iteration order (= popularity).
export function suggestTags(tag, known, limit = 5) {
  const keys = String(tag).toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  if (!keys.length) return [];
  const core = keys[keys.length - 1];
  const hits = [];
  for (const t of known) {
    if (/[()]/.test(t)) continue;
    const words = t.split(" ");
    if (!words.includes(core)) continue;
    hits.push({ t, score: keys.filter((k) => words.includes(k)).length });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit).map((h) => h.t); // sort is stable
}

const norm = (t) => String(t ?? "").toLowerCase().replace(/["'“”‘’`*]/g, "").replace(/\s+/g, " ");

// Every piece (split at "..."/"…", >= 3 chars) must occur in source, and at least one must exist.
function hasEvidence(evidence, source) {
  const src = norm(source);
  const pieces = norm(evidence).split(/\.\.\.|…/).map((p) => p.trim()).filter((p) => p.length >= 3);
  return pieces.length > 0 && pieces.every((p) => src.includes(p));
}

const AR = ["portrait", "square", "landscape"];

export function applyToolCalls(calls, { npcs, messageText, seedText, known }) {
  const cur = Object.assign(Object.create(null), npcs); // no prototype keys like "constructor"
  const npcAdds = [], ops = [], rejected = [];
  let image = null, imageSeen = false;
  const reject = (tool, input, reason) => {
    rejected.push({ tool, input, reason });
    console.warn("[ComfyState]", "rejected", tool, reason, input);
  };
  const usable = (key) => cur[key] && !cur[key].blocked;

  for (const { name: tool, input = {} } of calls) {
    const name = String(input.name ?? "").trim();
    const key = npcKey(name);
    if (tool === "add_npc") {
      if (!name) reject(tool, input, "empty name");
      else if (cur[key]) reject(tool, input, `${name} already exists or is blocked`);
      else if (!hasEvidence(input.evidence, `${messageText}\n${seedText}`)) reject(tool, input, "evidence not found in text");
      else {
        const appearance = normalizeTags(input.appearance, known), outfit = normalizeTags(input.outfit, known);
        if (!appearance || !outfit) { reject(tool, input, "empty appearance or outfit"); continue; }
        cur[key] = { name, appearance, lora: "", blocked: false };
        npcAdds.push({ key, name, appearance });
        ops.push({ name: key, outfit });
      }
    } else if (tool === "set_outfit") {
      if (!usable(key)) reject(tool, input, `unknown character ${name}`);
      else if (!hasEvidence(input.evidence, messageText)) reject(tool, input, "evidence not found in messages");
      else {
        const outfit = normalizeTags(input.outfit, known);
        if (!outfit) reject(tool, input, "empty outfit");
        else ops.push({ name: key, outfit });
      }
    } else if (tool === "generate_image") {
      if (imageSeen) continue;
      imageSeen = true;
      const scene = normalizeTags(input.scene, known);
      if (!scene) { reject(tool, input, "empty scene"); continue; }
      const characters = [...new Set((Array.isArray(input.characters) ? input.characters : []).map(npcKey).filter(usable))];
      image = { characters, scene, ar: AR.includes(input.ar) ? input.ar : "portrait" };
    } else reject(tool, input, "unknown tool");
  }
  return { npcAdds, ops, image, rejected };
}

export function buildPositivePrompt(prepend, characters, npcs, outfits, scene) {
  return [prepend, ...characters.map((k) => [npcs[k].lora, npcs[k].appearance, outfits[k]].filter(Boolean).join(", ")), scene]
    .filter(Boolean).join(", ");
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
