import { MODULE, TOOLS, GENDERS, outfitsAt, applyToolCalls, normalizeTags, suggestTags } from "./state.js";
import { defaults, getSettings, systemPrompt, DEFAULT_SYSTEM_PROMPT } from "./settings.js";
import { callTools, listModels } from "./llm.js";
import { systemStats, listCheckpoints } from "./comfy.js";
import { getNpcs, knownTags, loadDefaultWorkflowText, rerun, newImage, setUserOutfit, sync } from "./tracker.js";
import { getCast, getThread, clearThread, sendMessage, commitDraft, rejectDraft, removeCast, existsInChat, editReply } from "./generator.js";
import { importLedger, ledgerSummary } from "./cast.js";
import { copyText } from "../../../../utils.js";

const ctx = () => SillyTavern.getContext();

// Every setting has a field #comfystate_<key>; the default's type decides how its value is read.
// Numbers are integers except these, whose defaults happen to be whole.
const FLOATS = ["cfg", "denoise"];

function bindFields() {
    const s = getSettings();
    for (const [key, fallback] of Object.entries(defaults)) {
        const $el = $(`#comfystate_${key}`);
        if (!$el.length) console.warn("[ComfyState] No field for setting:", key);
        if (typeof fallback === "boolean") $el.prop("checked", !!s[key]);
        else $el.val(s[key]);
        // input fires for text, number, select and checkbox alike.
        $el.on("input", function () {
            if (typeof fallback === "boolean") s[key] = this.checked;
            else if (typeof fallback === "number") s[key] = (FLOATS.includes(key) ? Number(this.value) : Math.trunc(this.value)) || fallback;
            else s[key] = this.value;
            ctx().saveSettingsDebounced();
        });
    }
}

function setField(selector, value) {
    $(selector).val(value).trigger("input");
}

/** The model setting is this select: the listed models, plus the saved one when the list lacks it, so it stays chosen. */
function fillModels(selector, key, models, source, button) {
    const saved = getSettings()[key];
    $(selector).empty().append(
        saved ? null : $("<option value=''>").text(models.length ? `Pick a model from ${source}` : `No models from ${source} (press ${button})`),
        (saved && !models.includes(saved) ? [saved, ...models] : models).map((m) => $("<option>").val(m).text(m)),
    ).val(saved);
}

function fillLlmModels(models) {
    fillModels("#comfystate_llm_model", "llm_model", models, "the endpoint", "Check key");
    fillModels("#comfystate_gen_model", "gen_model", models, "the endpoint", "Check key");
}

function renderUsageSummary() {
    const { total, cards, npcs } = ledgerSummary(getSettings().usage ?? {});
    $("#comfystate_usage_summary").text(`Usage stats: ${total} characters (${cards} imported cards, ${npcs} generated NPCs).`);
}

async function importUsage() {
    const file = this.files?.[0];
    this.value = ""; // the same file can be picked again
    if (!file) return;
    try {
        const r = importLedger((getSettings().usage ??= {}), JSON.parse(await file.text()));
        ctx().saveSettingsDebounced();
        renderUsageSummary();
        toastr.success(`Imported ${r.cards} cards (${r.characters} characters) from usage.json.`, "ComfyState");
    } catch (err) {
        toastr.error(`usage.json: ${err.message}`, "ComfyState");
    }
}

async function checkKey() {
    try {
        const models = await listModels(getSettings());
        fillLlmModels(models);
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
        const system = ctx().substituteParams(systemPrompt(s), { name1Override: "Rian", name2Override: "Elena" });
        const { calls, warning } = await callTools(s, { system, user: [user], tools: TOOLS });
        const result = applyToolCalls(calls, {
            npcs: {}, outfits: {}, messageText: `${FIXTURE_PREV}\n${FIXTURE_NEW}`,
            seedText: `${FIXTURE_CARD}\n${FIXTURE_PERSONA}`, known: await knownTags(),
        });
        console.log("[ComfyState] Test tools:", { calls, result });
        const problems = [
            warning,
            !result.npcAdds.length && "no add_npc accepted",
            !result.image?.scene && "no generate_image with a scene",
            result.npcAdds.some((a) => !a.gender) && "add_npc without a gender",
            result.image && !result.image.rating && "generate_image without a rating",
            ...result.rejected.map((r) => `${r.tool} rejected: ${r.reason}`),
        ].filter(Boolean);
        if (problems.length) toastr.error(`Failed: ${problems.join("; ")}. Details in the console.`, "ComfyState");
        else toastr.success(`Passed: ${calls.length} tool calls.`, "ComfyState");
    } catch (err) {
        toastr.error(err.message, "ComfyState");
    }
}

/** Fills the checkpoint dropdown from ComfyUI; returns the filenames (empty when unreachable). */
async function refreshCheckpoints() {
    const models = await listCheckpoints(getSettings().comfy_host);
    fillModels("#comfystate_checkpoint", "checkpoint", models, "ComfyUI", "Test");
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

// ---- NPC editor (popup from the wand menu) ----

function splitTags(text) {
    return String(text ?? "").split(",").map((t) => t.trim()).filter(Boolean);
}

/** Tags in `text` that are not Danbooru general tags; none when the tag list is missing. */
function unknownTags(known, text) {
    return known ? splitTags(text).filter((tag) => !known.has(normalizeTags(tag, null))) : [];
}

// One scan of the tag list per unknown tag, not per editor redraw; `known` is the same Set all session.
const suggestions = new Map();

/** One small native picker per unknown tag, wrapping on one line: "⚠ tag", then its suggestions. */
function tagHints(known, tags, field) {
    if (!tags.length) return null;
    const $hints = $("<div class='comfystate-hints'>");
    for (const tag of tags) {
        const $pick = $("<select class='text_pole comfystate-suggest'>").data({ field, tag })
            .append($("<option value=''>").text(`⚠ ${tag}`));
        const n = normalizeTags(tag, null);
        if (!suggestions.has(n)) suggestions.set(n, suggestTags(n, known));
        for (const s of suggestions.get(n)) $pick.append($("<option>").val(s).text(s));
        $hints.append($pick.prop("disabled", $pick.children().length === 1));
    }
    return $hints;
}

export async function renderEditor() {
    const $root = $("#comfystate_npcs");
    // Never rebuild under a focused control: a typed edit would be lost, an open picker would vanish.
    if (!$root.length || $(document.activeElement).is("#comfystate_npcs :input")) return;
    const c = ctx();
    if (!c.chatId) {
        $root.empty().append("<small>No chat open.</small>");
        return;
    }
    const npcs = getNpcs();
    const cast = getCast();
    const outfits = outfitsAt(c.chat, c.chat.length - 1);
    const known = await knownTags();
    const open = new Set($root.children("[open]").map((_, el) => el.dataset.key).get());
    $root.empty();
    const entries = Object.entries(npcs);
    if (!entries.length) $root.append("<small>No NPCs yet. They are added as the story introduces them.</small>");
    for (const [key, npc] of entries) {
        const outfit = outfits[key] ?? "";
        const badAppearance = unknownTags(known, npc.appearance);
        const badOutfit = unknownTags(known, outfit);
        const unknown = badAppearance.length + badOutfit.length;
        $root.append($("<details class='comfystate-npc'>").attr("data-key", key).prop("open", open.has(key)).append(
            $("<summary>").append(
                $("<div class='flex-container flexnowrap alignItemsCenter'>").append(
                    $("<b class='flex1'>").text(npc.name),
                    unknown ? $("<small class='comfystate-unknown' title='Tags not in the Danbooru list'>").text(`⚠ ${unknown}`) : null,
                    $("<i class='fa-solid fa-chevron-down comfystate-chevron'>"),
                ),
                $("<small class='comfystate-preview'>").text(outfit || "No outfit yet"),
            ),
            $("<small>").text("Gender"),
            $("<select class='text_pole' data-field='gender'>").append(
                $("<option value=''>").text("Unknown"),
                ...GENDERS.map((g) => $("<option>").val(g).text(g)),
            ).val(npc.gender ?? ""),
            $("<small>").text("Appearance"),
            $("<textarea class='text_pole textarea_compact' rows='3' data-field='appearance'>").val(npc.appearance),
            tagHints(known, badAppearance, "appearance"),
            $("<small>").text("Outfit now"),
            $("<textarea class='text_pole textarea_compact' rows='3' data-field='outfit'>").val(outfit),
            tagHints(known, badOutfit, "outfit"),
            $("<small>").text("LoRA (needs a LoraTagLoader node)"),
            $("<input class='text_pole' data-field='lora'>").val(npc.lora),
            ...(cast[key] ? sheetView(c.chat, cast[key]) : []),
            $("<div class='menu_button menu_button_icon comfystate-delete' title='Delete'>")
                .append("<i class='fa-solid fa-trash'></i>", $("<span>").text("Delete")),
        ));
    }
}

function sheetView(chat, entry) {
    const idx = entry.anchor?.index;
    const t = chat[idx];
    return [
        $("<small>").text(`Sheet, sent to the roleplay ${t && !t.is_system ? `after message #${idx}` : "in the system prompt"}, never changes`
            + (entry.earlier?.length ? `; updates ${entry.earlier.length} earlier sheet(s) that stay in the prompt` : "")),
        $("<textarea class='text_pole textarea_compact' rows='8' readonly>").val(entry.sheet),
    ];
}

/** Saves one editor field. Outfit edits go into user[] of the last message's patch. */
async function saveField(key, field, value) {
    const c = ctx();
    const npc = getNpcs()[key];
    if (!npc) return;
    if (field === "outfit") setUserOutfit(c.chat, key, value);
    else npc[field] = value;
    await c.saveChat();
    renderEditor();
}

async function onSync() {
    const $button = $(this);
    if ($button.hasClass("disabled")) return;
    $button.addClass("disabled");
    try {
        const r = await sync();
        if (!r) return; // chat changed meanwhile
        console.log("[ComfyState] Sync:", r);
        const problems = [r.warning, r.rejected.length && `${r.rejected.length} calls rejected (details in the console)`].filter(Boolean);
        const text = `${r.npcAdds.length} NPCs added, ${r.ops.length - r.npcAdds.length} outfits updated.`;
        if (problems.length) toastr.warning(`${text} ${problems.join("; ")}.`, "ComfyState");
        else toastr.success(text, "ComfyState");
    } catch (err) {
        toastr.error(err.message, "ComfyState");
    } finally {
        $button.removeClass("disabled");
    }
}

/** Confirms, then removes `keys` from the chat's NPCs; the tracker or Sync may add them again. */
async function deleteNpcs(keys, question) {
    const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = ctx();
    if (!keys.length || await callGenericPopup($("<p>").text(question), POPUP_TYPE.CONFIRM) !== POPUP_RESULT.AFFIRMATIVE) return;
    const npcs = getNpcs();
    for (const key of keys) delete npcs[key];
    removeCast(keys);
    await ctx().saveChat();
    renderEditor();
    renderUsageSummary();
}

function openNpcEditor() {
    const { callGenericPopup, POPUP_TYPE } = ctx();
    const $root = $("<div id='comfystate_npcs'>")
        .on("change", "[data-field]", function () {
            saveField($(this).closest(".comfystate-npc").data("key"), this.dataset.field, this.value.trim());
        })
        .on("change", ".comfystate-suggest", function () {
            const { field, tag } = $(this).data();
            const $npc = $(this).closest(".comfystate-npc");
            const text = $npc.find(`[data-field='${field}']`).val();
            this.blur(); // a focused control blocks renderEditor's rebuild
            saveField($npc.data("key"), field, splitTags(text).map((t) => (t === tag ? this.value : t)).join(", "));
        })
        .on("click", ".comfystate-delete", function () {
            const key = $(this).closest(".comfystate-npc").data("key");
            const npc = getNpcs()[key];
            if (npc) deleteNpcs([key], getCast()[key]
                ? `Delete ${npc.name}? Their sheet leaves the roleplay prompt and their usage stats are removed.`
                : `Delete ${npc.name}? Sync or a later message that names them adds them again.`);
        });
    const $sync = $("<div class='menu_button menu_button_icon' title='Add every character from the card and the last messages; fix outfits those messages contradict'>")
        .append("<i class='fa-solid fa-rotate'></i>", $("<span>").text("Sync"))
        .on("click", onSync);
    const $deleteAll = $("<div class='menu_button menu_button_icon' title='Delete every NPC in this chat'>")
        .append("<i class='fa-solid fa-trash'></i>", $("<span>").text("Delete all"))
        .on("click", () => {
            const keys = Object.keys(getNpcs());
            const n = keys.filter((key) => getCast()[key]).length;
            deleteNpcs(keys, `Delete all ${keys.length} NPCs in this chat?${n ? ` ${n} generated sheets leave the roleplay prompt.` : ""}`);
        });
    // Not awaited: show() puts the popup into the DOM synchronously, and renderEditor looks the root up there.
    callGenericPopup($("<div>").append(
        $("<div class='flex-container alignItemsCenter'>").append($("<h3 class='flex1'>").text("NPCs in this chat"), $sync, $deleteAll),
        $root,
    ), POPUP_TYPE.TEXT, "", { wider: true, allowVerticalScrolling: true, leftAlign: true, okButton: "Close" });
    renderEditor();
}

// ---- NPC generator (popup from the wand menu) ----

let genThread = null;
let editing = null; // { index, text }: the log entry being edited and its unsaved text
let converter = null;

/**
 * Chat markdown, sanitized: model and author text never reach the DOM as raw HTML.
 * MESSAGE_SANITIZE applies ST's chat rules (external media blocked unless allowed, classes prefixed); no <style>, id or
 * data-* either, so a reply can neither restyle the page nor pose as the popup's own controls.
 */
function markdown(text) {
    const { showdown, DOMPurify } = SillyTavern.libs;
    converter ??= new showdown.Converter({ tables: true, strikethrough: true, simpleLineBreaks: true, literalMidWordUnderscores: true, disableForced4SpacesIndentedSublists: true });
    return DOMPurify.sanitize(converter.makeHtml(text), { MESSAGE_SANITIZE: true, FORBID_TAGS: ["style"], FORBID_ATTR: ["id"], ALLOW_DATA_ATTR: false });
}

function openGenerator() {
    const { callGenericPopup, POPUP_TYPE, chatId } = ctx();
    const s = getSettings();
    if (!s.llm_url || !s.gen_model) {
        toastr.warning("Set the endpoint and the NPC generator model in the ComfyState settings first.", "ComfyState");
        return;
    }
    if (!chatId) {
        toastr.info("Open a chat first.", "ComfyState");
        return;
    }
    genThread = getThread(chatId);
    editing = null;
    const $clear = $("<div class='menu_button menu_button_icon' title='Clear this discussion'>")
        .append("<i class='fa-solid fa-trash'></i>")
        .on("click", () => {
            if (genThread.busy) return;
            editing = null;
            clearThread(genThread.chatId);
            genThread = getThread(genThread.chatId);
            renderGenerator();
        });
    // Enter follows ST's "Send on Enter" setting; Ctrl/Cmd+Enter always sends, Shift+Enter is a newline.
    const $input = $("<textarea id='comfystate_gen_input' class='text_pole' rows='1'>")
        .attr("placeholder", "Describe the NPC you need, or answer the pitch.")
        .on("keydown", (e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.originalEvent.isComposing && (e.ctrlKey || e.metaKey || ctx().shouldSendOnEnter())) {
                e.preventDefault();
                sendGenerator();
            }
        });
    const $send = $("<div id='comfystate_gen_send' class='menu_button menu_button_icon' title='Send'><i class='fa-solid fa-paper-plane'></i></div>")
        .on("click", () => (genThread.busy ? genThread.abort?.abort() : sendGenerator()));
    const $root = $("<div id='comfystate_gen'>").append(
        $("<div class='flex-container alignItemsCenter'>").append($("<h3 class='flex1'>").text("New NPC"), $clear),
        $("<div class='comfystate-gen-log'>").on("click", "[data-act]", onLogAction),
        $("<div class='comfystate-gen-draft'>")
            .on("click", ".comfystate-gen-accept", acceptDraft)
            .on("click", ".comfystate-gen-reject", () => {
                rejectDraft(genThread);
                renderGenerator();
            }),
        $("<div class='comfystate-gen-composer'>").append($input, $send),
    );
    // Not awaited: show() puts the popup into the DOM synchronously, and renderGenerator looks the root up there.
    callGenericPopup($root, POPUP_TYPE.TEXT, "", { wider: true, allowVerticalScrolling: true, leftAlign: true, okButton: "Close" });
    renderGenerator();
}

function renderGenerator() {
    const $root = $("#comfystate_gen");
    if (!$root.length) return;
    const { log, busy, draft: d } = genThread;
    const lastYou = log.findLastIndex((e) => e.who === "you");
    // Regenerate sits on the last reply, or on the last author message when its turn has no reply text.
    const regenAt = busy || lastYou < 0 ? -1 : Math.max(lastYou, log.findLastIndex((e) => e.who === "ai"));
    const $log = $root.find(".comfystate-gen-log");
    const top = $log.scrollTop();
    $log.empty().append(
        log.length ? log.map((e, i) => messageView(e, i, busy, i === regenAt)) : $("<div class='comfystate-gen-empty'>").text("Describe the NPC you need, or ask for ideas."),
        busy ? $("<div class='comfystate-gen-msg comfystate-gen-ai'>").append("<div class='comfystate-gen-bubble'><i class='fa-solid fa-ellipsis fa-beat-fade'></i></div>") : null,
    );
    $log.scrollTop(editing ? top : $log[0].scrollHeight);
    const replaces = d && existsInChat(d.key);
    $root.find(".comfystate-gen-draft").empty().toggle(!!d).append(d ? [
        $("<div class='flex-container alignItemsCenter flexGap5'>").append(
            $("<b class='flex1'>").text(`Draft: ${d.name}`),
            $("<div class='menu_button comfystate-gen-accept'>").text(replaces ? "Accept as update" : "Accept").toggleClass("disabled", busy),
            $("<div class='menu_button comfystate-gen-reject'>").text("Reject").toggleClass("disabled", busy),
        ),
        ...d.hot.map((h) => $("<small class='comfystate-unknown'>")
            .text(`⚠ HOT: ${h.item}, ${h.uses} of ${h.total} characters${h.reason ? ` — kept: ${h.reason}` : ", no reason given"}`)),
        replaces ? $("<small class='comfystate-unknown'>").text(`⚠ ${d.name} already exists in this chat. Accept makes this their updated sheet and replaces their appearance and outfit.`) : null,
        $("<pre>").text(d.sheet),
    ] : []);
    $("#comfystate_gen_send").attr("title", busy ? "Stop" : "Send").find("i").toggleClass("fa-paper-plane", !busy).toggleClass("fa-stop", busy);
}

const act = (name, icon, title) => $(`<div class='comfystate-gen-act fa-solid ${icon}' data-act='${name}'>`).attr("title", title);

function messageView(e, i, busy, regen) {
    if (e.who === "note") return $("<div class='comfystate-gen-note'>").text(e.text);
    const $msg = $(`<div class='comfystate-gen-msg comfystate-gen-${e.who}'>`).attr("data-i", i);
    if (editing?.index === i) {
        return $msg.addClass("comfystate-gen-editing").append(
            $("<textarea class='text_pole'>").val(editing.text).on("input", function () { editing.text = this.value; }),
            $("<div class='flex-container flexGap5'>").append(
                $("<div class='menu_button' data-act='save'>").text(e.who === "you" ? "Send" : "Save"),
                $("<div class='menu_button' data-act='cancel'>").text("Cancel"),
            ),
        );
    }
    // mes_text: ST's theme markdown styling; ST's .mes_text click handler needs a .mes ancestor, so it never fires here.
    return $msg.append(
        $("<div class='comfystate-gen-bubble mes_text'>").html(markdown(e.text)),
        busy ? null : $("<div class='comfystate-gen-acts'>").append(
            act("copy", "fa-copy", "Copy"),
            act("edit", "fa-pen", e.who === "you" ? "Edit and resend" : "Edit"),
            regen ? act("regen", "fa-rotate-right", "Regenerate") : null,
        ),
    );
}

// After an await, genThread may belong to another chat (the popup was reopened there); the follow-up then skips.
async function onLogAction() {
    const thread = genThread;
    const i = Number($(this).closest("[data-i]").attr("data-i"));
    const e = thread.log[i];
    switch (this.dataset.act) {
        case "copy":
            await copyText(e.text);
            toastr.info("Copied.", "ComfyState");
            return;
        case "edit":
            if (thread.busy) return;
            editing = { index: i, text: e.text };
            renderGenerator();
            $("#comfystate_gen .comfystate-gen-editing textarea").trigger("focus");
            return;
        case "cancel":
            editing = null;
            renderGenerator();
            return;
        case "save": {
            const text = editing.text.trim();
            if (!text || thread.busy) return; // an empty text block is a 400 from the API
            editing = null;
            if (e.who === "ai") {
                editReply(thread, i, text);
                renderGenerator();
            } else if (!await sendMessage(thread, text, renderGenerator, i) && thread === genThread) {
                editing = { index: i, text }; // failed or stopped: the old turn is back, keep the edit open
                renderGenerator();
            }
            return;
        }
        case "regen": {
            if (thread.busy) return;
            editing = null;
            const from = thread.log.findLastIndex((x) => x.who === "you");
            await sendMessage(thread, thread.log[from].text, renderGenerator, from);
        }
    }
}

async function sendGenerator() {
    const $input = $("#comfystate_gen_input");
    const text = String($input.val()).trim();
    if (!text || genThread.busy) return;
    editing = null;
    $input.val("");
    const thread = genThread;
    const ok = await sendMessage(thread, text, renderGenerator);
    if (!ok && thread === genThread && !$input.val()) $input.val(text);
}

async function acceptDraft() {
    if (genThread.busy) return;
    const name = genThread.draft?.name;
    if (await commitDraft(genThread)) {
        toastr.success(`${name} added. The roleplay sees them from the next reply.`, "ComfyState");
        renderEditor();
        renderUsageSummary();
    }
    renderGenerator();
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
    // An empty setting follows the bundled prompt: show it, and store "" again while it is unchanged.
    $("#comfystate_system_prompt").val(systemPrompt(getSettings())).on("input", function () {
        if (this.value === DEFAULT_SYSTEM_PROMPT) getSettings().system_prompt = "";
    });
    $("#comfystate_check_key").on("click", checkKey);
    $("#comfystate_test_tools").on("click", testTools);
    $("#comfystate_test_comfy").on("click", testComfy);
    // Saved values show at once; the lists load when the panel first opens, so a page load calls neither server. Check key and Test report errors.
    fillLlmModels([]);
    fillModels("#comfystate_checkpoint", "checkpoint", [], "ComfyUI", "Test");
    $("#comfystate_settings .inline-drawer-toggle").one("click", () => {
        if (getSettings().llm_url) listModels(getSettings()).then(fillLlmModels, () => {});
        refreshCheckpoints();
    });
    $("#comfystate_restore_prompt").on("click", () => setField("#comfystate_system_prompt", DEFAULT_SYSTEM_PROMPT));
    $("#comfystate_load_workflow").on("click", async () => {
        try {
            setField("#comfystate_workflow", await loadDefaultWorkflowText());
        } catch (err) {
            toastr.error(err.message, "ComfyState");
        }
    });
    $("#extensionsMenu").append("<div id='comfystate_npcs_button' class='list-group-item flex-container flexGap5'>"
        + "<div class='fa-solid fa-users extensionsMenuExtensionButton'></div>ComfyState NPCs</div>");
    $("#comfystate_npcs_button").on("click", openNpcEditor);
    $("#extensionsMenu").append("<div id='comfystate_gen_button' class='list-group-item flex-container flexGap5'>"
        + "<div class='fa-solid fa-user-plus extensionsMenuExtensionButton'></div>ComfyState New NPC</div>");
    $("#comfystate_gen_button").on("click", openGenerator);
    $("#comfystate_import_usage").on("click", () => $("#comfystate_import_usage_file").trigger("click"));
    $("#comfystate_import_usage_file").on("change", importUsage);
    renderUsageSummary();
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
}
