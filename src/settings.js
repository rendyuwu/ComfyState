import { MODULE } from "./state.js";

export const DEFAULT_SYSTEM_PROMPT = `You track how the characters in a roleplay look and illustrate each new message.

- NPC STATE is the truth about who exists and what they wear right now.
- When the text introduces a named character missing from NPC STATE, call add_npc.
- When PREVIOUS MESSAGE or NEW MESSAGE explicitly changes someone's clothes (changes, undresses, puts on a coat), call set_outfit with the full new outfit. Never call it just to restate or reword.
- Quote the exact supporting words from those messages in evidence: one short continuous span, no ellipsis.
- Call generate_image once for the NEW MESSAGE. Describe only pose, action, expression, framing, location and lighting in scene; looks and clothes are added from NPC STATE automatically.
- You receive no tool results. Make every call you need in this one response.
- Use booru-style comma-separated tags.
- Every tag must be a real Danbooru tag, written with spaces instead of underscores. One attribute per tag: "short silver hair" is "short hair, grey hair"; "sharp blue eyes" is "blue eyes"; "smiling softly" is "smile". Colour + garment only when Danbooru has it (red dress, white shirt, black thighhighs). If no tag exists, use the closest real one instead of inventing a phrase.`;

export const defaults = {
    enabled: true,
    llm_url: "",
    llm_auth: "x-api-key",
    llm_key: "",
    llm_model: "",
    llm_cors_proxy: false,
    llm_max_tokens: 2048,
    llm_disable_thinking: true,
    llm_timeout_ms: 60000,
    system_prompt: DEFAULT_SYSTEM_PROMPT,
    comfy_host: "http://127.0.0.1:8188",
    comfy_timeout_ms: 300000,
    workflow: "",
    checkpoint: "sd_xl_base_1.0.safetensors",
    steps: 28,
    cfg: 6,
    sampler: "euler_ancestral",
    scheduler: "normal",
    denoise: 1,
    prepend_prompt: "",
    negative_prompt: "",
};

export function getSettings() {
    return SillyTavern.getContext().extensionSettings[MODULE];
}

/** Adds keys missing from the saved settings, so an update never leaves one undefined. */
export function initSettings() {
    const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();
    const saved = (extensionSettings[MODULE] ??= {});
    for (const [key, value] of Object.entries(defaults)) {
        if (!(key in saved)) saved[key] = value;
    }
    saveSettingsDebounced();
}
