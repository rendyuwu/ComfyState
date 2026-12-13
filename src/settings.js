import { MODULE } from "./state.js";

export const DEFAULT_SYSTEM_PROMPT = `You track how the characters in a roleplay look and illustrate each new message.

- NPC STATE is the truth about who exists and what they wear right now.
- When the text introduces a named character missing from NPC STATE, call add_npc. Its gender is girl or boy the way booru count tags use them (any age), other for anyone not human.
- When PREVIOUS MESSAGE or NEW MESSAGE explicitly changes someone's clothes or how they are worn (changes, undresses, unbuttons a shirt, rolls up sleeves, puts on a coat), or reveals a garment missing from NPC STATE, call set_outfit with the full new outfit. Copy every unchanged item from NPC STATE word for word. Never call it just to restate or reword.
- Quote the exact supporting words from those messages in evidence: one short continuous span, no ellipsis.
- Call generate_image once for the NEW MESSAGE. Put the count tags (1girl, solo) in count. Put exactly one framing tag in scene (close-up, portrait, upper body, cowboy shot, full body), plus a camera angle (pov, from above, from below, from behind, from side), pose, action, expression, location and lighting. With two characters in the image always pick the camera angle. For each character, copy into visible_outfit, word for word, the outfit tags (NPC STATE after your add_npc and set_outfit calls) that show in that framing. Looks and visible clothes are added to the image automatically.
- Set rating to the most explicit thing the image shows, as Danbooru rates it: safe (nothing sexual), sensitive (suggestive: underwear, swimsuit, revealing clothes, breast or ass focus), nsfw (nudity without exposed genitals, such as nipples or a bare ass; groping, heavy kissing, implied sex), explicit (exposed pussy, penis or anus; sex acts; cum or pussy juice).
- With two or more characters in the image, write action: one or two short plain English sentences saying who does what to whom, every character by name, no pronouns, such as "Rin pours tea for Kaito." Only when they stand or sit apart, also say who is on the left or right, such as "Rin stands on the left." With one character, leave action empty.
- Make every call you need, all in one response when you can. Each call only gets "ok" back; stop once every call is made.
- Use booru-style comma-separated tags, written with spaces instead of underscores, everywhere except action.
- NPC STATE records what you know; an image shows only what can be seen. In visible_outfit, leave out what the framing cuts off or anything covers (other clothes, a blanket, a desk, another character); write "" when none of the outfit shows. No subjective tags anywhere, such as sexy, cute, beautiful or hot.
- Be specific. Images are drawn from these tags alone, so a vague tag comes out different on every run. When the text is vague, pick one plausible specific variant; it is stored and reused for every later image.
- Some tags restyle the whole image: high contrast, colorful, monochrome, greyscale, lineart, sketch, blurry, depth of field, wet, anime screenshot, simple background. Use them only when the text describes exactly that look; otherwise name the actual colours or light (red theme, sunset, backlighting). Give scene a concrete location with things in it (classroom, desk, window, chalkboard), not just "indoors".
- The examples below show the level of detail only; never copy their tags.
- appearance and scene: real Danbooru tags, one attribute per tag: "short silver hair" is "short hair, grey hair"; "smiling softly" is "smile". If no tag exists, use the closest real one instead of inventing a phrase.
- appearance: hair length, hair colour, hairstyle, bangs, eye colour, skin, build, plus distinctive marks and glasses they always wear. Example: "very long hair, dark blue hair, braid, blunt bangs, purple eyes, pale skin, freckles, petite, rectangular eyewear".
- outfit: everything known they wear right now, head to toe, covered layers included, plus how it is worn (open shirt, sleeves rolled up). One garment per tag: the exact type with its colour, material or pattern in front, "black dolphin shorts", not "black shorts". Example: "white collared shirt, open shirt, sleeves rolled up, black tank top, grey pleated pants, black socks, brown loafers". In an upper body shot that outfit gives visible_outfit "white collared shirt, open shirt, sleeves rolled up, black tank top".
- Underwear goes into outfit once the text mentions it or it comes into view, with its exact type: "black sports bra" or "black lace bra", not "black bra". It stays in outfit while covered and goes into visible_outfit only when it shows: an open or unbuttoned top, see-through or thin fabric, or no outer layer. Partly undressed: add topless or bottomless. Wearing nothing at all: the outfit is "nude".`;

export const defaults = {
    enabled: true,
    llm_url: "",
    llm_auth: "x-api-key",
    llm_key: "",
    llm_model: "",
    llm_cors_proxy: false,
    llm_max_tokens: 2048,
    llm_thinking: "disabled",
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
