# ComfyState

A SillyTavern extension that keeps track of how the characters in a roleplay look and what they wear, and illustrates each bot message through ComfyUI.

After every bot message a separate, cheap "tracker" LLM receives the current NPC state and the new message, and answers with tool calls:

- `add_npc`: a new named character, with permanent looks (hair, eyes, body) and their current outfit.
- `set_outfit`: someone explicitly changed clothes. Each call must quote the message as evidence; calls whose quote is not in the text are rejected.
- `generate_image`: who is visible, the count tags (`1girl, solo`), which of their outfit tags show in this shot, a scene (framing, camera angle, pose, location, lighting), a safety rating (`safe`, `sensitive`, `nsfw`, `explicit`) and, with two or more characters, an `action` sentence saying who does what to whom.

The image prompt is assembled by code. With one character it is one tag list: `prepend, rating, count, lora, appearance, visible outfit, scene`. With two or more, the first line is `prepend, rating, count`, then one line per character (`<lora> Name, a girl with <appearance>, wearing <visible outfit>.`), then the scene and the action sentence on their own lines. A rating tag in the prepend is dropped when the image has a rating. Parentheses in appearance, outfit, count and scene are escaped (`star \(sky\)`), so weights only work in the prepend and the LoRA field. Count tags the LLM also puts in the scene are dropped from it. The visible outfit is the stored outfit cut down to the tags the LLM listed for this shot, in the stored wording; an empty list means no clothes show. `nude` and `completely nude` in the stored outfit always stay, listed or not. When a character has no list, or nothing listed is in their outfit, the image is skipped with a warning; Re-run asks again. The LLM never writes hair colour or clothing into an image prompt, so looks stay consistent across the chat.

On the first tracked message the tracker also reads the character card. Every run also gets the lorebook entries SillyTavern would activate at that message (a dry-run scan, so sticky and cooldown timers are untouched), so a character described only in a lorebook gets their looks from there. Clothes from the card or lorebook are only a default: when the messages show a character in other clothes, those replace the default garments.

Outfits are stored as a small patch on each message, so swipes, deleted messages, branches and Continue all give the right state automatically. Images go into the message's built-in gallery (`extra.media`), so ST's image swipes work as usual.

While the tracker or ComfyUI works, a ComfyState toast stays up saying what runs: *Tracking outfits…*, *Drawing the image…* or *Syncing NPCs…*. Network errors, timeouts, rate limits (429) and server errors (5xx, including Anthropic's 529 overload) are retried twice, 2 s and 4 s apart, and the toast shows each retry. A rejected request (bad key, invalid workflow), a ComfyUI node error and a render that exceeds the ComfyUI timeout fail at once with an error toast.

## Install

Extensions → Install extension → paste this repository's URL. Or clone it into `public/scripts/extensions/third-party/` of your SillyTavern install. Reload the tab.

## Tracker LLM

Any endpoint that speaks the Anthropic Messages API with tools (`POST /v1/messages`). The endpoint field accepts `https://host`, `https://host/v1` or the full `.../v1/messages` URL. Messages are tracked once an endpoint and a model are set.

- The Model dropdown loads the endpoint's models when the page opens; **Check key** reloads it.
- **Test tools** sends one built-in seeding example and passes when the reply contains an accepted `add_npc` with a gender and a `generate_image` with a scene and a rating, and every evidence quote and visible outfit checks out.
- Models that make one tool call per response (Haiku often does) get `ok` back for each call and are asked again, up to 6 rounds; the tracker stops at `generate_image`. Each round resends the whole prompt. A failed round after the first is not retried: the calls from earlier rounds are kept and a warning shows. The browser console logs `stop_reason` and the call count per round.
- **Thinking** is off by default (`thinking: { type: "disabled" }`): with thinking on, seeding replies get cut off at `max_tokens`. Sonnet 5.5 rejects `disabled`; pick *Off: between_tools*. Opus 5.5 always thinks; pick *On: adaptive* and raise Max tokens. *Not sent* leaves the field out, for endpoints that reject it.
- The API key is stored **in plain text** in SillyTavern's `settings.json`. Use a key with a spending limit.

Browsers block direct calls to most API hosts (CORS). Either the endpoint allows browser access, or tick **Send through SillyTavern's CORS proxy**, which needs this in SillyTavern's `config.yaml`:

```yaml
enableCorsProxy: true
```

## ComfyUI

Start ComfyUI so the SillyTavern page may call it:

```
python main.py --enable-cors-header http://127.0.0.1:8000
```

Use your SillyTavern origin (scheme, host and port as shown in the address bar), not `*`: a wildcard lets any web page you open drive your ComfyUI.

Images are downscaled to at most 1280 px, re-encoded as WebP and uploaded into SillyTavern's own image folder, so chats still show them when ComfyUI is off or on another device.

### Workflows

The bundled `workflows/default.json` is a plain SDXL text-to-image graph. Its checkpoint, steps, CFG, sampler, scheduler and denoise come from the settings panel. To use another workflow, export it from ComfyUI with **Save (API Format)**, put these placeholders where the values go (in quotes), and paste the JSON into the Workflow field. They are the same placeholders ComfyInject uses, so a ComfyInject workflow works as is.

| Placeholder | Value |
|---|---|
| `"{{CHECKPOINT}}"` | Checkpoint / model file setting (string); any loader that takes a filename, e.g. `UNETLoader`. The dropdown lists ComfyUI's `models/checkpoints` and `models/diffusion_models`; **Test** reloads it |
| `"{{POSITIVE_PROMPT}}"` | assembled prompt (string) |
| `"{{NEGATIVE_PROMPT}}"` | negative prompt setting (string) |
| `"{{WIDTH}}"`, `"{{HEIGHT}}"` | 832×1216, 1024×1024 or 1216×832 (numbers) |
| `"{{SEED}}"` | random seed (number) |
| `"{{STEPS}}"`, `"{{CFG}}"`, `"{{DENOISE}}"` | settings (numbers) |
| `"{{SAMPLER}}"`, `"{{SCHEDULER}}"` | settings (strings) |

A placeholder may appear in several nodes; every copy gets the same value. Placeholders the workflow doesn't use are ignored.

**Load default workflow** fills the field with the bundled graph as a starting point.

A per-NPC `lora` such as `<lora:anna:0.8>` only works when the workflow has a `LoraTagLoader` node (the `comfyui_lora_tag_loader` custom node) between the checkpoint and the prompt. Without one, the tag is just text in the prompt. The default workflow has none.

Prompts are comma-separated booru tags; models that want prose prompts are not supported.

## NPC editor

**ComfyState NPCs** in the wand menu (beside the chat input) opens the NPCs of the open chat. Each NPC is one row with its name, a ⚠ count of unknown tags and its current outfit; tap a row to edit its gender, appearance, current outfit and LoRA. Gender (`girl`, `boy`, `other`) puts "a girl" or "a boy" on the character's line when two or more are in the image; NPCs added before this field existed start as Unknown.

- **Sync** sends the card(s), persona, every enabled entry of the chat's lorebooks (global, character, chat and persona, activated or not) and the last 10 messages to the tracker LLM: it adds every named character missing from the list, in the scene or not, and corrects outfits those messages contradict (for example card clothes the story has replaced). No image. Corrected outfits are recorded on the last message like an editor edit.
- Editing an outfit records it on the last message and wins over the tracker's guess for that message.
- **Delete** removes an NPC (after a confirmation); **Delete all** removes every NPC in the chat. A deleted NPC comes back when Sync runs or a later message names them. NPCs that older versions kept out for good after a delete are removed as well, so they can come back too.
- Tags that are not Danbooru general tags are flagged with a small picker; choosing a suggestion replaces the tag. They are only flagged, never removed: an unknown tag like `green sundress` still means something to the text encoder.

Every bot message gets two buttons: **Re-run** (ask the tracker again; keeps your outfit edits for that message) and **New image** (same characters, visible outfit items, scene, rating and action with a new seed and the outfits as of that message, no LLM call).

## Known interactions

- **Stable Diffusion extension, image swipe.** With SillyTavern's *Image Swipe Behavior* set to generate, swiping right on the last image of a message makes the built-in Stable Diffusion extension generate one with its own settings. Set it to not generate if that is unwanted.
- **Send inline images.** When that chat-completion option is on, ST also sends the generated images to the roleplay model.
- If you press Stop mid-stream, the tracker may run on the cut-off text. Re-run fixes it.

## Tag list

`data/tags.txt` holds Danbooru general-category tags (one per line, underscores as spaces, most-used first). It is built from a Danbooru tag CSV (`tag,category,count,aliases`, sorted by post count) with:

```
tr -d '\r' < danbooru_tags.csv | awk -F, 'NR>1 && $2==0 && $1 !~ /^"/ {gsub(/_/," ",$1); print $1}' > data/tags.txt
```

If the file is missing, tracking still works; tags are just not singularised or flagged.

## Development

No build step. Tests cover the pure logic in `src/state.js`, the tool-call rounds in `src/llm.js` and the ComfyUI model list:

```
node --test
```

## License

AGPL-3.0, see `LICENSE`.
