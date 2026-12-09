import { MODULE, TOOLS, outfitsAt, applyToolCalls, normalizeTags, suggestTags } from "./state.js";
import { defaults, getSettings, DEFAULT_SYSTEM_PROMPT } from "./settings.js";
import { callTools, listModels } from "./llm.js";
import { systemStats, listCheckpoints } from "./comfy.js";
import { getNpcs, knownTags, loadDefaultWorkflowText, rerun, newImage } from "./tracker.js";

const ctx = () => SillyTavern.getContext();

// [selector, settings key, kind]
const FIELDS = [
    ["#comfystate_enabled", "enabled", "checkbox"],
    ["#comfystate_llm_url", "llm_url", "text"],
    ["#comfystate_llm_auth", "llm_auth", "select"],
    ["#comfystate_llm_key", "llm_key", "text"],
    ["#comfystate_llm_model", "llm_model", "text"],
    ["#comfystate_llm_cors_proxy", "llm_cors_proxy", "checkbox"],
    ["#comfystate_llm_disable_thinking", "llm_disable_thinking", "checkbox"],
    ["#comfystate_llm_max_tokens", "llm_max_tokens", "int"],
    ["#comfystate_llm_timeout_ms", "llm_timeout_ms", "int"],
    ["#comfystate_system_prompt", "system_prompt", "text"],
    ["#comfystate_comfy_host", "comfy_host", "text"],
    ["#comfystate_comfy_timeout_ms", "comfy_timeout_ms", "int"],
    ["#comfystate_workflow", "workflow", "text"],
    ["#comfystate_checkpoint", "checkpoint", "text"],
    ["#comfystate_steps", "steps", "int"],
    ["#comfystate_cfg", "cfg", "float"],
    ["#comfystate_sampler", "sampler", "text"],
    ["#comfystate_scheduler", "scheduler", "text"],
    ["#comfystate_denoise", "denoise", "float"],
    ["#comfystate_prepend_prompt", "prepend_prompt", "text"],
    ["#comfystate_negative_prompt", "negative_prompt", "text"],
];

function bindFields() {
    const s = getSettings();
    for (const [selector, key, kind] of FIELDS) {
        const $el = $(selector);
        if (!$el.length) console.warn("[ComfyState] Field selector matched nothing:", selector);
        if (kind === "checkbox") $el.prop("checked", !!s[key]);
        else $el.val(s[key]);
        $el.on(kind === "checkbox" || kind === "select" ? "change" : "input", function () {
            if (kind === "checkbox") s[key] = this.checked;
            else if (kind === "int") s[key] = Number.parseInt(this.value, 10) || defaults[key];
            else if (kind === "float") s[key] = Number.parseFloat(this.value) || defaults[key];
            else s[key] = this.value;
            ctx().saveSettingsDebounced();
        });
    }
}

function setField(selector, value) {
    $(selector).val(value).trigger("input");
}

/** A picker, not a second copy of the setting: picking an entry writes the text field, which stays the one source. */
function fillPicker(selector, models, source, button) {
    $(selector).empty().append(
        $("<option value=''>").text(models.length ? `Pick a model from ${source} (${models.length})` : `No models from ${source} (press ${button})`),
        models.map((m) => $("<option>").val(m).text(m)),
    );
}

async function checkKey() {
    try {
        const models = await listModels(getSettings());
        fillPicker("#comfystate_llm_model_list", models, "the endpoint", "Check key");
        toastr.success(`Key works: ${models.length} models.`, "ComfyState");
    } catch (err) {
        toastr.error(err.message, "ComfyState");
    }
}

// Seeding case: empty state + card, a new named NPC, and the card character changing clothes.
const FIXTURE_CARD = "Elena is the young innkeeper of the Gilded Goose. She has long auburn hair in a single braid, green eyes and freckles. She usually wears a brown work dress with a white apron.";
const FIXTURE_PERSONA = "Rian, a travelling merchant.";
const FIXTURE_PREV = "I push the inn door open and shake the snow off my cloak.";
const FIXTURE_NEW = "Elena waves you over with a bright smile. \"Mira, bring him something warm!\" A petite girl with short blonde hair and blue eyes, wearing a black maid uniform, hurries into the kitchen. Elena slips upstairs and comes back down in a light green sundress, twirling once by the fireplace.";

async function testTools() {
    const s = getSettings();
    const user = [
        "## NPC STATE\n(none yet)",
        `## CHARACTER CARD\n${FIXTURE_CARD}`,
        `## PERSONA\n${FIXTURE_PERSONA}`,
        `## PREVIOUS MESSAGE (Rian)\n${FIXTURE_PREV}`,
        `## NEW MESSAGE (Elena)\n${FIXTURE_NEW}`,
    ].join("\n\n");
    try {
        const { calls, warning } = await callTools(s, { system: s.system_prompt, user, tools: TOOLS });
        const result = applyToolCalls(calls, {
            npcs: {}, outfits: {}, messageText: `${FIXTURE_PREV}\n${FIXTURE_NEW}`,
            seedText: `${FIXTURE_CARD}\n${FIXTURE_PERSONA}`, known: await knownTags(),
        });
        console.log("[ComfyState] Test tools:", { calls, result });
        const problems = [
            warning,
            !result.npcAdds.length && "no add_npc accepted",
            !result.image?.scene && "no generate_image with a scene",
            ...result.rejected.map((r) => `${r.tool} rejected: ${r.reason}`),
        ].filter(Boolean);
        if (problems.length) toastr.error(`Failed: ${problems.join("; ")}. Details in the console.`, "ComfyState");
        else toastr.success(`Passed: ${calls.length} tool calls in one response.`, "ComfyState");
    } catch (err) {
        toastr.error(err.message, "ComfyState");
    }
}

/** Fills the model picker from ComfyUI; returns the filenames (empty when unreachable). */
async function refreshCheckpoints() {
    const models = await listCheckpoints(getSettings().comfy_host);
    fillPicker("#comfystate_checkpoint_list", models, "ComfyUI", "Test");
    return models;
}

async function testComfy() {
    const s = getSettings();
    try {
        const [stats, models] = await Promise.all([systemStats(s.comfy_host), refreshCheckpoints()]);
        const text = `ComfyUI ${stats.system?.comfyui_version ?? ""} reachable, ${models.length} models.`;
        if (models.length && !models.includes(s.checkpoint)) {
            toastr.warning(`${text} The Checkpoint setting "${s.checkpoint}" is not one of them.`, "ComfyState");
        } else {
            toastr.success(text, "ComfyState");
        }
    } catch (err) {
        toastr.error(err.message, "ComfyState");
    }
}

// ---- NPC editor ----

function splitTags(text) {
    return String(text ?? "").split(",").map((t) => t.trim()).filter(Boolean);
}

/** Unknown tags in a field, each with a few clickable suggestions. */
function tagHints(known, text, key, field) {
    if (!known) return null;
    const $hints = $("<div class='comfystate-hints'>");
    for (const tag of splitTags(text)) {
        if (known.has(normalizeTags(tag, null))) continue;
        const $row = $("<div>").append($("<small>").text(`${tag} → `));
        for (const s of suggestTags(normalizeTags(tag, null), known)) {
            $row.append($("<span class='menu_button comfystate-suggest'>").text(s).data({ key, field, tag, s }));
        }
        $hints.append($row);
    }
    return $hints;
}

export async function renderEditor() {
    const $root = $("#comfystate_npcs");
    // Never rebuild under the user's cursor: an unsaved edit would be lost.
    if (!$root.length || $root[0].contains(document.activeElement)) return;
    const c = ctx();
    if (!c.chatId) {
        $root.empty().append("<small>No chat open.</small>");
        return;
    }
    const npcs = getNpcs();
    const outfits = outfitsAt(c.chat, c.chat.length - 1);
    const known = await knownTags();
    $root.empty();
    const entries = Object.entries(npcs).filter(([, n]) => !n.blocked);
    if (!entries.length) $root.append("<small>No NPCs yet. They are added as the story introduces them.</small>");
    for (const [key, npc] of entries) {
        const $row = $("<div class='comfystate-npc'>").attr("data-key", key).append(
            $("<div class='flex-container alignItemsCenter'>").append(
                $("<b class='flex1'>").text(npc.name),
                $("<div class='menu_button fa-solid fa-trash comfystate-delete' title='Delete and never re-add'>"),
            ),
            $("<small>").text("Appearance"),
            $("<textarea class='text_pole textarea_compact' rows='2' data-field='appearance'>").val(npc.appearance),
            tagHints(known, npc.appearance, key, "appearance"),
            $("<small>").text("Outfit now"),
            $("<textarea class='text_pole textarea_compact' rows='2' data-field='outfit'>").val(outfits[key] ?? ""),
            tagHints(known, outfits[key], key, "outfit"),
            $("<small>").text("LoRA (needs a LoraTagLoader node)"),
            $("<input class='text_pole' data-field='lora'>").val(npc.lora),
        );
        $root.append($row);
    }
}

/** Saves one editor field. Outfit edits go into user[] of the last message's patch. */
async function saveField(key, field, value) {
    const c = ctx();
    const npc = getNpcs()[key];
    if (!npc) return;
    if (field === "outfit") {
        const message = c.chat.at(-1);
        if (!message) return;
        const extra = (message.extra ??= {});
        let patch = extra[MODULE];
        // No ops: an editor-only patch must not look tracked to the tracker's guard.
        if (patch?.send_date !== message.send_date) patch = extra[MODULE] = { send_date: message.send_date, user: [] };
        patch.user = [...patch.user.filter((op) => op.name !== key), { name: key, outfit: value }];
    } else {
        npc[field] = value;
    }
    await c.saveChat();
    renderEditor();
}

function wireEditor() {
    $("#comfystate_npcs")
        .on("change", "[data-field]", function () {
            saveField($(this).closest(".comfystate-npc").data("key"), this.dataset.field, this.value.trim());
        })
        .on("click", ".comfystate-delete", async function () {
            const npc = getNpcs()[$(this).closest(".comfystate-npc").data("key")];
            if (!npc) return;
            npc.blocked = true;
            await ctx().saveChat();
            renderEditor();
        })
        .on("click", ".comfystate-suggest", function () {
            const { key, field, tag, s } = $(this).data();
            const text = $(this).closest(".comfystate-npc").find(`[data-field='${field}']`).val();
            saveField(key, field, splitTags(text).map((t) => (t === tag ? s : t)).join(", "));
        });
}

// ---- Buttons on bot messages (DOM only, re-added after re-renders) ----

function addMessageButtons() {
    for (const node of document.querySelectorAll("#chat .mes[is_user='false']:not([is_system='true'])")) {
        const row = node.querySelector(".extraMesButtons");
        if (!row || row.querySelector(".comfystate-rerun")) continue;
        row.insertAdjacentHTML("afterbegin",
            "<div class='mes_button comfystate-newimage fa-solid fa-image' title='ComfyState: new image'></div>"
            + "<div class='mes_button comfystate-rerun fa-solid fa-person-rays' title='ComfyState: re-run tracker'></div>");
    }
}

function onMessageButton(event) {
    const button = event.target.closest?.(".comfystate-rerun, .comfystate-newimage");
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    const index = Number(button.closest(".mes")?.getAttribute("mesid"));
    if (!Number.isInteger(index)) return;
    if (button.classList.contains("comfystate-rerun")) rerun(index);
    else newImage(index);
}

export async function initUI() {
    const res = await fetch(new URL("../settings.html", import.meta.url));
    $("#extensions_settings").append(await res.text());
    bindFields();
    $("#comfystate_check_key").on("click", checkKey);
    $("#comfystate_test_tools").on("click", testTools);
    $("#comfystate_test_comfy").on("click", testComfy);
    for (const [picker, field] of [["#comfystate_checkpoint_list", "#comfystate_checkpoint"], ["#comfystate_llm_model_list", "#comfystate_llm_model"]]) {
        $(picker).on("change", function () {
            if (this.value) setField(field, this.value);
            this.value = "";
        });
    }
    refreshCheckpoints(); // not awaited: an offline ComfyUI must not hold up the panel
    $("#comfystate_restore_prompt").on("click", () => setField("#comfystate_system_prompt", DEFAULT_SYSTEM_PROMPT));
    $("#comfystate_load_workflow").on("click", async () => {
        try {
            setField("#comfystate_workflow", await loadDefaultWorkflowText());
        } catch (err) {
            toastr.error(err.message, "ComfyState");
        }
    });
    wireEditor();
    document.addEventListener("click", onMessageButton, true);

    const { eventSource, event_types } = ctx();
    const later = () => setTimeout(addMessageButtons, 100);
    for (const type of [event_types.CHARACTER_MESSAGE_RENDERED, event_types.USER_MESSAGE_RENDERED,
        event_types.MESSAGE_SWIPED, event_types.MESSAGE_UPDATED, event_types.MESSAGE_EDITED, event_types.CHAT_CHANGED,
        event_types.MORE_MESSAGES_LOADED]) {
        eventSource.on(type, later);
    }
    for (const type of [event_types.CHAT_CHANGED, event_types.MESSAGE_DELETED, event_types.MESSAGE_SWIPED, event_types.MESSAGE_EDITED]) {
        eventSource.on(type, renderEditor);
    }
    later();
    renderEditor();
}
