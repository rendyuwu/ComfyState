// ComfyUI client: submit a filled workflow, poll for the image, store it in SillyTavern.

// ponytail: konstanta; jadikan setting kalau ada workflow SD1.5
export const SIZES = { portrait: [832, 1216], square: [1024, 1024], landscape: [1216, 832] };
const MAX_DIM = 1280;
const WEBP_QUALITY = 0.82;
const POLL_MS = 1000;
const CALL_MS = 30000; // one control-plane request
const TRANSFER_MS = 60000; // image download / upload
const FALLBACK_FOLDER = "ComfyState";

const trim = (host) => String(host).replace(/\/+$/, "");

/** fetch with a per-request deadline; a caller abort is rethrown untouched. Network errors and timeouts are retryable. */
async function req(url, opts = {}, ms = CALL_MS, signal) {
    const signals = [AbortSignal.timeout(ms)];
    if (signal) signals.push(signal);
    try {
        return await fetch(url, { ...opts, signal: AbortSignal.any(signals) });
    } catch (err) {
        if (signal?.aborted) throw err;
        const why = err?.name === "TimeoutError" ? `timed out after ${ms / 1000}s` : err?.message || err;
        throw Object.assign(new Error(`Request failed (${url}): ${why}`), { retryable: true });
    }
}

/** An HTTP failure; a server error (5xx) is retryable, a rejected request is not. */
const httpError = (message, status) => Object.assign(new Error(message), { retryable: status >= 500 });

export const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const done = () => { clearTimeout(t); reject(signal.reason); };
        const t = setTimeout(() => { signal?.removeEventListener("abort", done); resolve(); }, ms);
        signal?.addEventListener("abort", done, { once: true });
    });

export function makeQueue() {
    let tail = Promise.resolve();
    // Both handlers run the task, so a rejected predecessor does not skip it.
    return (task) => {
        const result = tail.then(task, task);
        tail = result.then(() => {}, () => {});
        return result;
    };
}

export async function systemStats(host) {
    const res = await req(`${trim(host)}/system_stats`);
    if (!res.ok) throw new Error(`ComfyUI answered ${res.status} on /system_stats`);
    return await res.json();
}

// The Checkpoint setting takes a combined checkpoint or a diffusion_models file (UNETLoader).
const MODEL_SOURCES = [["CheckpointLoaderSimple", "ckpt_name"], ["UNETLoader", "unet_name"]];

/** Model filenames for the Checkpoint setting, checkpoints first; a loader ComfyUI lacks or fails on adds none. */
export async function listCheckpoints(host) {
    const lists = await Promise.all(MODEL_SOURCES.map(async ([node, input]) => {
        try {
            const res = await req(`${trim(host)}/object_info/${node}`);
            // Legacy combo: [[...files], meta]. V3 combo: ["COMBO", { options: [...files] }].
            const [head, meta] = (await res.json())?.[node]?.input?.required?.[input] ?? [];
            const files = head === "COMBO" ? meta?.options : head;
            return Array.isArray(files) ? files : [];
        } catch {
            return [];
        }
    }));
    return [...new Set(lists.flat())];
}

/** @returns {Promise<string>} prompt_id */
export async function submit(host, workflow, signal) {
    const res = await req(`${trim(host)}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: workflow }),
    }, CALL_MS, signal);

    if (!res.ok) {
        const body = await res.json().catch(() => null);
        let msg = body?.error?.message || `ComfyUI rejected the workflow (${res.status})`;
        const bad = Object.values(body?.node_errors ?? {})[0];
        if (bad) msg += `: ${bad.class_type} - ${bad.errors?.[0]?.message ?? "error"}`;
        throw httpError(msg, res.status);
    }
    const data = await res.json();
    if (!data.prompt_id) throw new Error("ComfyUI response missing prompt_id");
    return data.prompt_id;
}

/** @returns {Promise<{filename: string, subfolder: string}>} first output image */
export async function poll(host, promptId, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;

    while (Date.now() < deadline) {
        await sleep(POLL_MS, signal);
        let entry;
        try {
            const res = await req(`${trim(host)}/history/${promptId}`, {}, CALL_MS, signal);
            if (res.ok) entry = (await res.json())[promptId];
        } catch (err) {
            if (signal?.aborted) throw err;
            lastErr = err; // transient: keep trying until the deadline
            continue;
        }
        if (!entry) continue;

        if (entry.status?.status_str === "error") {
            const info = entry.status.messages?.find((m) => m[0] === "execution_error")?.[1] ?? {};
            throw new Error(`ComfyUI failed in ${info.node_type ?? "unknown node"}: ${info.exception_message ?? "unknown error"}`);
        }
        for (const out of Object.values(entry.outputs ?? {})) {
            const img = out.images?.find((i) => i.type === "output");
            if (img) return { filename: img.filename, subfolder: img.subfolder ?? "" };
        }
        if (entry.status?.completed) throw new Error("ComfyUI finished without an output image (the workflow needs a SaveImage node)");
    }
    const err = new Error(`Timed out after ${timeoutMs / 1000}s waiting for ComfyUI${lastErr ? ` (${lastErr.message})` : ""}`);
    err.name = "TimeoutError";
    throw err;
}

/** Best effort: drop the job from the queue and interrupt it if running. */
export async function cancel(host, promptId) {
    const post = (path, body) =>
        req(`${trim(host)}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }).catch(() => {});
    await post("/queue", { delete: [promptId] });
    await post("/interrupt", { prompt_id: promptId });
}

export function buildImageUrl(host, { filename, subfolder }) {
    const params = new URLSearchParams({ filename, type: "output" });
    if (subfolder) params.set("subfolder", subfolder);
    return `${trim(host)}/view?${params}`;
}

async function downscale(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
        const scale = Math.min(1, MAX_DIM / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(bitmap.width * scale);
        canvas.height = Math.round(bitmap.height * scale);
        canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const out = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", WEBP_QUALITY));
        if (!out) throw new Error("Canvas returned no image data");
        return out;
    } finally {
        bitmap.close();
    }
}

const toBase64 = (blob) =>
    new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });

function imageFolder() {
    const ctx = SillyTavern.getContext();
    const group = ctx.groupId && ctx.groups?.find((g) => g.id === ctx.groupId);
    return group?.name || ctx.name2 || FALLBACK_FOLDER;
}

/** Saves into ST; no filename is sent so ST names it by timestamp and never overwrites. */
async function upload(base64, folder, signal) {
    const res = await req("/api/images/upload", {
        method: "POST",
        headers: SillyTavern.getContext().getRequestHeaders(),
        body: JSON.stringify({ image: base64, format: "webp", ch_name: folder }),
    }, TRANSFER_MS, signal);
    if (!res.ok) throw httpError(`SillyTavern rejected the image upload (${res.status})`, res.status);
    const { path } = await res.json();
    if (!path) throw new Error("Upload response missing path");
    return path;
}

/** @returns {Promise<string>} ST-served image path */
export async function render(s, workflow, { signal } = {}) {
    const host = trim(s.comfy_host);
    const promptId = await submit(host, workflow, signal);
    try {
        const file = await poll(host, promptId, s.comfy_timeout_ms, signal);
        const res = await req(buildImageUrl(host, file), {}, TRANSFER_MS, signal);
        if (!res.ok) throw httpError(`Failed to download image from ComfyUI (${res.status})`, res.status);
        return await upload(await toBase64(await downscale(await res.blob())), imageFolder(), signal);
    } catch (err) {
        // Only abort/timeout leave the job live; after an execution error cancelling could hit the next job.
        if (signal?.aborted || err.name === "TimeoutError") await cancel(host, promptId);
        throw err;
    }
}
