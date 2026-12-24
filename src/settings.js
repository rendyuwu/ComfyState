import { MODULE } from "./state.js";

export const DEFAULT_SYSTEM_PROMPT = `You track how the characters in a roleplay look and illustrate each new message. Each tool and field description holds the rules for that call or field; the rules below apply across them.

- NPC STATE is the truth about who exists and what they wear right now. It records what you know; an image shows only what can be seen.
- When the text introduces a named character missing from NPC STATE, call add_npc.
- When PREVIOUS MESSAGE or NEW MESSAGE changes someone's clothes or how they are worn, or reveals a garment missing from NPC STATE, call set_outfit with the full new outfit.
- Call generate_image once for the NEW MESSAGE.
- Make every call you need, all in one response when you can. Each call only gets "ok" back; stop once every call is made.
- Use booru-style comma-separated tags, written with spaces instead of underscores, everywhere except action. No subjective tags anywhere, such as sexy, cute, beautiful or hot.
- Be specific. Images are drawn from these tags alone, so a vague tag comes out different on every run. When the text is vague, pick one plausible specific variant; it is stored and reused for every later image.
- appearance and scene: real Danbooru tags, one attribute per tag: "short silver hair" is "short hair, grey hair"; "smiling softly" is "smile". If no tag exists, use the closest real one instead of inventing a phrase.
- outfit also records how it is worn (open shirt, sleeves rolled up). Example: "white collared shirt, open shirt, sleeves rolled up, black tank top, grey pleated pants, black socks, brown loafers". In an upper body shot that outfit gives visible_outfit "white collared shirt, open shirt, sleeves rolled up, black tank top".
- Underwear gets its exact type: "black sports bra" or "black lace bra", not "black bra". It stays in outfit while covered and goes into visible_outfit only when it shows: an open or unbuttoned top, see-through or thin fabric, or no outer layer.
- Examples in these rules and in the tool descriptions show the level of detail only; never copy their tags.`;

export const defaults = {
    enabled: true,
    chat_images: 0,
    llm_url: "",
    llm_auth: "x-api-key",
    llm_key: "",
    llm_model: "",
    llm_cors_proxy: false,
    llm_max_tokens: 2048,
    llm_thinking: "disabled",
    llm_timeout_ms: 60000,
    system_prompt: "",
    gen_model: "",
    gen_max_tokens: 4096,
    gen_thinking: "disabled",
    gen_timeout_ms: 180000,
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

/** The system prompt to send: "" (the default) follows DEFAULT_SYSTEM_PROMPT, so prompt updates reach every install that never edited it. */
export const systemPrompt = (s) => s.system_prompt.trim() || DEFAULT_SYSTEM_PROMPT;

export function getSettings() {
    return SillyTavern.getContext().extensionSettings[MODULE];
}

/** Adds keys missing from the saved settings, so an update never leaves one undefined. */
export function initSettings() {
    const { extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();
    const saved = (extensionSettings[MODULE] ??= {});
    // The old checkbox sent type "disabled" when checked and no field when not.
    if ("llm_disable_thinking" in saved) {
        saved.llm_thinking ??= saved.llm_disable_thinking ? "disabled" : "";
        delete saved.llm_disable_thinking;
    }
    for (const [key, value] of Object.entries(defaults)) {
        if (!(key in saved)) saved[key] = value;
    }
    saveSettingsDebounced();
}
