// Anthropic Messages transport: a tool-use exchange (answered with "ok" until the model stops), plus a /v1/models lookup for the key check.

const ANTHROPIC_VERSION = "2023-06-01";

// Accepts https://host, https://host/v1 or https://host/v1/messages; `leaf` is "messages" or "models".
function endpointUrl(base, leaf) {
    const root = String(base || "").trim().replace(/\/+$/, "").replace(/\/v1(\/messages)?$/, "");
    if (!root) throw new Error("LLM endpoint URL is not set.");
    if (!URL.canParse(root)) throw new Error(`LLM endpoint URL is not a valid URL: ${root}`);
    return `${root}/v1/${leaf}`;
}

// Lowercase names so ST's "Content-Type" and ours never travel as two headers
// (the ST CORS proxy forwards an empty body when that happens).
function mergeHeaders(...sources) {
    const merged = {};
    for (const source of sources) {
        for (const [name, value] of Object.entries(source || {})) merged[name.toLowerCase()] = value;
    }
    return merged;
}

function oneLine(data, raw, response) {
    return String(data?.error?.message || data?.message || raw || response.statusText || "no response body")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 300);
}

async function exchange(s, endpoint, init, signal) {
    const key = String(s.llm_key || "").trim();
    const auth = { "anthropic-version": ANTHROPIC_VERSION };
    if (key) {
        if (s.llm_auth === "bearer") auth.authorization = `Bearer ${key}`;
        else auth["x-api-key"] = key;
    }
    const proxy = !!s.llm_cors_proxy;
    // Anthropic refuses browser calls without this; behind the proxy the call is server-side.
    if (!proxy) auth["anthropic-dangerous-direct-browser-access"] = "true";

    const timeoutMs = Math.max(1000, Number(s.llm_timeout_ms) || 60000);
    const deadline = AbortSignal.timeout(timeoutMs);
    let response;
    try {
        response = await fetch(proxy ? `/proxy/${endpoint}` : endpoint, {
            ...init,
            headers: mergeHeaders(proxy && SillyTavern.getContext().getRequestHeaders(), auth, init.headers),
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        });
    } catch (err) {
        if (signal?.aborted) throw err;
        if (err?.name === "TimeoutError") {
            throw Object.assign(new Error(`The LLM did not answer within ${timeoutMs} ms. Raise Timeout (ms) under ${s.timeout_section ?? "Tracker LLM"}.`), { retryable: true });
        }
        const hint = proxy ? "" : " If the endpoint blocks browser CORS, enable the CORS proxy option.";
        throw Object.assign(new Error(`Could not reach ${endpoint}: ${err?.message || err}.${hint}`), { retryable: true });
    }

    const raw = await response.text().catch(() => "");
    let data = null;
    try {
        data = JSON.parse(raw);
    } catch {}

    if (!response.ok) {
        const detail = oneLine(data, raw, response);
        if (response.status === 401 || response.status === 403) {
            throw new Error(`The endpoint rejected the API key (${response.status}): ${detail}`);
        }
        if (s.llm_thinking && response.status === 400 && /thinking/i.test(raw)) {
            throw new Error(`The model rejected the thinking setting (${detail}). Pick another Thinking option.`);
        }
        const hint = proxy && response.status === 404
            ? " If the CORS proxy is disabled, set enableCorsProxy: true in SillyTavern's config.yaml."
            : "";
        // Timeout, rate limit, overload (529) and server errors pass; a rejected request would fail again.
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw Object.assign(new Error(`LLM request failed (${response.status}): ${detail}${hint}`), { retryable });
    }
    if (!data || typeof data !== "object") {
        throw new Error(`The endpoint returned an unreadable response: ${raw.slice(0, 300) || "empty body"}`);
    }
    return data;
}

// Some models (Haiku) make one tool call per response and wait for its result.
const MAX_ROUNDS = 6;

// 1-hour breakpoints: replies are often more than 5 minutes apart, and a 5-minute entry would expire unread.
// The system prompt (with the tools before it) is the same for every message of a chat; WORLD INFO often repeats.
// The last user block (NPC STATE and the messages) changes every message and gets no breakpoint: a run usually
// ends in round 1, so its write would go unread. The API allows 4 breakpoints: the system prompt plus at most 3.
const cached = (text) => ({ type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } });

/** @param {{ system: string, user: string[], tools: object[], signal?: AbortSignal }} args  user: the first message's non-empty text blocks in order; every block but the last is cached, at most 4. */
export async function callTools(s, { system, user, tools, signal }) {
    const endpoint = endpointUrl(s.llm_url, "messages");
    const model = String(s.llm_model || "").trim();
    if (!model) throw new Error("LLM model is not set.");

    // No tool_choice: auto is the default and some newer Claude models reject forced tool use.
    const body = {
        model,
        max_tokens: s.llm_max_tokens,
        stream: false,
        system: [cached(system)],
        messages: [{ role: "user", content: user.map((text, i) => (i < user.length - 1 ? cached(text) : { type: "text", text })) }],
        tools,
        ...(s.llm_thinking ? { thinking: { type: s.llm_thinking } } : {}),
    };
    const calls = [];
    for (let round = 1; ; round++) {
        let data;
        try {
            data = await exchange(s, endpoint, {
                method: "POST",
                body: JSON.stringify(body),
                headers: { "content-type": "application/json" },
            }, signal);
        } catch (err) {
            // Round 1 fails as before (and retries); later rounds keep what earlier ones returned.
            if (round === 1 || signal?.aborted) throw err;
            return { calls, warning: `LLM round ${round} failed, kept the calls from earlier rounds: ${err.message}` };
        }
        const content = Array.isArray(data.content) ? data.content : [];
        const uses = content.filter(b => b?.type === "tool_use");
        logRound("LLM", round, data, uses);
        calls.push(...uses.map(({ name, input }) => ({ name, input })));
        if (data.stop_reason === "max_tokens") {
            return { calls, warning: "The LLM reply was cut off by the token limit; raise llm_max_tokens." };
        }
        // generate_image is the tracker's last step: no round just to hear the model stop.
        if (data.stop_reason !== "tool_use" || !uses.length || uses.some(u => u.name === "generate_image")) {
            return { calls, warning: null };
        }
        if (round === MAX_ROUNDS) {
            return { calls, warning: `The LLM was still making tool calls after ${MAX_ROUNDS} rounds; some calls may be missing.` };
        }
        body.messages.push(
            { role: "assistant", content },
            { role: "user", content: uses.map(u => ({ type: "tool_result", tool_use_id: u.id, content: "ok" })) },
        );
    }
}

function logRound(label, round, data, uses) {
    const u = data.usage ?? {};
    console.info("[ComfyState]", `${label} round ${round}: stop_reason ${data.stop_reason}, ${uses.length} tool calls, tokens: in ${u.input_tokens ?? "?"}, cache read ${u.cache_read_input_tokens ?? 0}, cache write ${u.cache_creation_input_tokens ?? 0}, out ${u.output_tokens ?? "?"}`);
}

/**
 * One user turn of the NPC generator: runs rounds until the model stops, answering tool calls through `onTool`.
 * `messages` (Anthropic format) is extended in place with every assistant and tool_result message; `context` is sent
 * as a cached first block of the first message but never stored in `messages`.
 * `signal` aborts the request in flight (Stop); the caller rolls back.
 * @returns {Promise<{ text: string, warning: string | null }>} text: the reply's text blocks of the last round.
 */
export async function chatTurn(s, { system, context, messages, tools, onTool, signal }) {
    const model = String(s.gen_model || "").trim();
    if (!model) throw new Error("NPC generator model is not set.");
    const g = { ...s, llm_timeout_ms: s.gen_timeout_ms, llm_thinking: s.gen_thinking, timeout_section: "NPC generator" };
    const endpoint = endpointUrl(s.llm_url, "messages");
    for (let round = 1; ; round++) {
        // Breakpoints: system 1h, context 1h, then the newest block 5m; the longer TTLs must come first.
        const sent = messages.map(m => ({ role: m.role, content: [...m.content] }));
        sent[0].content.unshift(cached(context));
        const last = sent.at(-1).content;
        last[last.length - 1] = { ...last.at(-1), cache_control: { type: "ephemeral" } };
        const body = {
            model,
            max_tokens: s.gen_max_tokens,
            stream: false,
            system: [cached(system)],
            messages: sent,
            tools,
            ...(s.gen_thinking ? { thinking: { type: s.gen_thinking } } : {}),
        };
        const data = await exchange(g, endpoint, {
            method: "POST",
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
        }, signal);
        const content = Array.isArray(data.content) ? data.content : [];
        const uses = content.filter(b => b?.type === "tool_use");
        logRound("NPC generator", round, data, uses);
        // An empty assistant message would make every later request fail; the next user text merges into the last user message.
        if (content.length) messages.push({ role: "assistant", content });
        const text = content.filter(b => b?.type === "text").map(b => b.text).join("\n\n");

        const stop = data.stop_reason === "max_tokens"
            ? "The reply was cut off by the token limit; raise Max tokens of the NPC generator."
            : data.stop_reason === "tool_use" && uses.length && round === MAX_ROUNDS
                ? `The generator was still calling tools after ${MAX_ROUNDS} rounds.`
                : null;
        if (stop) {
            // Every tool_use needs a result, or the transcript is invalid for the next turn.
            if (uses.length) {
                messages.push({ role: "user", content: uses.map(u => ({ type: "tool_result", tool_use_id: u.id, content: stop, is_error: true })) });
            }
            return { text, warning: stop };
        }
        if (data.stop_reason !== "tool_use" || !uses.length) return { text, warning: null };

        const results = [];
        for (const u of uses) {
            const r = await onTool(u.name, u.input ?? {});
            results.push({ type: "tool_result", tool_use_id: u.id, content: r.content, ...(r.is_error ? { is_error: true } : {}) });
        }
        messages.push({ role: "user", content: results });
    }
}

export async function listModels(s, signal) {
    const data = await exchange(s, endpointUrl(s.llm_url, "models"), { method: "GET" }, signal);
    if (!Array.isArray(data.data)) throw new Error("The endpoint returned no model list.");
    return data.data.map(m => m?.id).filter(id => typeof id === "string" && id);
}
