import { getSettings } from "./settings.js";

const ctx = () => SillyTavern.getContext();
const isImage = (m) => m.type === "image";
const hasImage = (msg) => !!msg?.extra?.media?.some(isImage);

const HIDDEN = "comfystate-image-hidden"; // its images are out of the DOM, the Load image button is in
const LOADED = "comfystate-image-loaded"; // the user asked for its images: they stay

const BUTTON = "<div class='menu_button menu_button_icon comfystate-load-image' title='ComfyState: this image is older than the newest ones kept in the chat'>"
    + "<i class='fa-solid fa-image'></i><span>Load image</span></div>";

/** Index of the oldest message whose images show when only the `limit` newest messages with images keep them (0 = all). */
export function firstShown(chat, limit) {
    if (!(limit > 0)) return 0;
    let index = chat.length;
    while (index > 0 && limit > 0) if (hasImage(chat[--index])) limit--;
    return index;
}

/** Whether the message would put an image in the chat now; a gallery only puts its selected item there. */
function showsImage(node, msg) {
    if (!hasImage(msg)) return false;
    const { media, media_index } = msg.extra;
    return node.dataset.mediaDisplay !== "gallery" || isImage(media[media_index] ?? media[0]);
}

/** A lazy image that never reaches the page is never downloaded, so old ones can be dropped before they cost anything. */
function lazyTemplate(on) {
    $("#message_image_template .mes_img").attr("loading", on ? "lazy" : null);
}

let lastFirst = 0;

/**
 * Takes images out of messages past the limit and puts them back where they belong again.
 * `changed`: the messages whose media changed; the others are skipped while the cutoff stays where it was.
 */
function applyImageLimit(changed) {
    const { chat, appendMediaToMessage } = ctx();
    const limit = getSettings().chat_images;
    const first = firstShown(chat, limit);
    const nodes = changed && first === lastFirst ? changed : document.querySelectorAll("#chat > .mes");
    lastFirst = first;
    for (const node of nodes) {
        const index = Number(node.getAttribute("mesid"));
        const loaded = node.classList.contains(LOADED);
        const hide = index < first && !loaded && showsImage(node, chat[index]);
        const wasHidden = node.classList.contains(HIDDEN);
        node.classList.toggle(HIDDEN, hide);
        // Only on hidden messages, not in ST's template: ST's keyboard.js overflows the stack when a huge chat has too many buttons.
        if (hide && !wasHidden) node.querySelector(".mes_media_wrapper").insertAdjacentHTML("beforebegin", BUTTON);
        if (!hide && wasHidden) node.querySelector(".comfystate-load-image")?.remove();
        if (hide) for (const el of node.querySelectorAll(".mes_img_container")) el.remove();
        // A pressed button keeps the view still; an image that comes back by itself keeps the bottom of the chat in view.
        else if (wasHidden) appendMediaToMessage(chat[index], $(node), loaded ? "keep" : "adjust");
        // ST scrolls to the bottom once every image in the chat has loaded, so the ones that stay must not wait.
        else for (const img of node.querySelectorAll(".mes_img[loading]")) img.loading = "eager";
    }
    // Lazy only while a chat opens: later renders are single messages, where ST waits for the image to scroll to it.
    // shortcut: /chat-render, /chat-jump and /cut download the old images they add before dropping them; hook them if that matters
    lazyTemplate(limit > 0 && !document.querySelector("#chat > .mes"));
}

/** The user asked for an image on this message: past the limit it shows anyway. Newer ones still leave in turn. */
export function keepShown(node) {
    if (node && Number(node.getAttribute("mesid")) < firstShown(ctx().chat, getSettings().chat_images)) node.classList.add(LOADED);
}

// ST's own ways to add an image to a message or pick another one: paintbrush, paperclip, gallery arrows.
const ASKS_FOR_IMAGE = ".comfystate-load-image, .sd_message_gen, .mes_embed, .mes_img_swipe_left, .mes_img_swipe_right";

export function initImages() {
    $("#comfystate_chat_images").on("change", () => applyImageLimit());
    // Capture: before ST's own handlers render anything.
    document.addEventListener("click", (e) => {
        if (e.target.closest?.("#show_more_messages")) lazyTemplate(getSettings().chat_images > 0);
        const button = e.target.closest?.(ASKS_FOR_IMAGE);
        if (!button) return;
        const node = button.closest(".mes");
        keepShown(node);
        if (button.classList.contains("comfystate-load-image")) applyImageLimit([node]);
    }, true);
    // Every way an image enters or leaves a message (render, swipe, delete, other extensions) changes its media wrapper.
    // Streaming text changes neither target, so it costs only this filter.
    const chat = document.getElementById("chat");
    new MutationObserver((records) => {
        if (records.some((r) => r.target === chat)) return applyImageLimit();
        const changed = new Set(records.filter((r) => r.target.classList?.contains("mes_media_wrapper")).map((r) => r.target.closest("#chat > .mes")));
        changed.delete(null); // removed from the chat meanwhile
        if (changed.size) applyImageLimit(changed);
    }).observe(chat, { childList: true, subtree: true });
    applyImageLimit();
}
