const { buildChatRequest, supportsToolChoiceNone, requiresDeclaredTools } = require("./model-providers");
const { t } = require("./i18n");
const { buildProtocolRequest, readProtocolResponse } = require("./provider-protocols");
const { createProviderStream } = require("./provider-stream");

const DEFAULT_BASE = "https://api.deepseek.com";
const DEFAULT_MODEL = "deepseek-flash";
// Callers that need long dialogue replies should pass this (or higher) as maxTokens.
const DEFAULT_CHAT_MAX_TOKENS = 4096;
const MAX_RESPONSE_BYTES = 1024 * 1024;
// Stream events repeat the response metadata for each token.
const MAX_STREAM_BYTES = 16 * MAX_RESPONSE_BYTES;

function bodyTooLarge() {
  const err = new Error("response body exceeded limit");
  err.code = "EMAXBODY";
  return err;
}

function extractMessage(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return { content: "", tool_calls: [] };
  let content = msg.content;
  if (Array.isArray(content)) {
    content = content
      .map(part => {
        if (typeof part === "string") return part;
        const type = part?.type;
        if (type === "refusal") return typeof part.refusal === "string" ? part.refusal : "";
        if (type == null || type === "text" || type === "output_text") {
          return typeof part?.text === "string" ? part.text : "";
        }
        return "";
      })
      .join("");
  }
  return {
    content: content || "",
    tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    reasoning: msg.reasoning_content || "",
  };
}

/**
 * OpenAI-compatible Chat Completions against DeepSeek (or a compatible proxy).
 */
function resolveToolChoice(tools, toolChoice, tool_choice) {
  const choice = toolChoice !== undefined ? toolChoice : tool_choice;
  if (choice === undefined) return "auto";
  if (
    choice &&
    typeof choice === "object" &&
    !Array.isArray(choice) &&
    choice.type === "function"
  ) {
    const name = choice.function && choice.function.name;
    const names = (tools || [])
      .map((t) => (t && t.function && t.function.name) || (t && t.name))
      .filter(Boolean);
    if (!name || !names.includes(name)) {
      const err = new Error("tool_choice function not in tools");
      err.code = "ETOOLCHOICE";
      throw err;
    }
  }
  return choice;
}

async function performChatCompletions({
  apiKey,
  baseUrl = DEFAULT_BASE,
  model = DEFAULT_MODEL,
  messages,
  tools,
  toolChoice,
  tool_choice,
  temperature = 0.7,
  maxTokens,
  thinking = "disabled",
  timeoutMs = 45000,
  signal,
  connection,
  redirect,
  stream = false,
  onTextDelta,
  onPrepared,
  onHeaders,
}) {
  if (!apiKey) throw new Error("missing api key");
  if (signal?.aborted) {
    const err = new Error(t('errors.model.thinking_timeout'));
    err.name = "AbortError";
    throw err;
  }
  // Omit max_tokens unless the caller sets it. A library default (previously 512)
  // still truncates long replies; the API default applies when the field is absent.
  // For normal chat that must support long replies, pass DEFAULT_CHAT_MAX_TOKENS (or higher).
  const choice = tools && tools.length ? resolveToolChoice(tools, toolChoice, tool_choice) : undefined;
  const packed = buildProtocolRequest({
    connection,
    apiKey,
    baseUrl,
    model,
    messages,
    temperature,
    maxTokens,
    tools,
    toolChoice: choice,
    thinking,
  });

  if (stream) {
    packed.body.stream = true;
    packed.headers.Accept = "text/event-stream";
    if (connection?.providerId === "openai" && packed.wire === "openai") {
      packed.body.stream_options = { include_usage: true };
    }
  }
  onPrepared?.(packed.body);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", onAbort);
  }
  let res;
  let text;
  let data;
  try {
    res = await fetch(packed.url, {
      method: "POST",
      headers: packed.headers,
      body: JSON.stringify(packed.body),
      signal: ac.signal,
      redirect,
    });
    onHeaders?.();
    if (res.ok && stream && res.headers?.get("content-type")?.includes("text/event-stream")) {
      const decoder = createProviderStream(packed.wire, onTextDelta);
      await readAbortableText(res, ac.signal, decoder.push);
      data = decoder.finish();
    } else {
      text = await readAbortableText(res, ac.signal);
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }

  if (data === undefined) {
    try {
      data = JSON.parse(text);
    } catch {
      const e = new Error(t('errors.model.not_json', { status: res.status }));
      e.status = res.status;
      throw e;
    }
  }
  if (!res.ok) {
    const err = data?.error?.message || text.slice(0, 400);
    const e = new Error(t('errors.model.http', { status: res.status, detail: err }));
    e.status = res.status;
    e.body = data;
    throw e;
  }
  const native = readProtocolResponse(packed.wire, data);
  if (native) return native;
  const parsed = extractMessage(data);
  const message = data?.choices?.[0]?.message;
  if (packed.wire === "kimi-chat" && message?.role === "assistant" && parsed.tool_calls.length) {
    return { ...parsed, providerItems: { wire: packed.wire, items: [message] }, raw: data };
  }
  return { ...parsed, raw: data };
}

async function chatCompletions(input) {
  // The one entry every model request passes: the interface language setting rides along here,
  // and the audit records the same messages that are sent.
  let options = input;
  const connection = input?.connection;
  let finish = () => {};
  try {
    options = { ...input, messages: require("./language-context").withLanguageContext(input.messages, input.interfaceLanguage) };
    const nativeProtocol = connection && ["responses", "messages", "interactions"].includes(connection.protocol);
    const officialChatStream = connection && ["deepseek", "openai", "claude", "gemini", "xai"].includes(connection.providerId);
    const stream = options.stream ?? Boolean(nativeProtocol || officialChatStream);
    const result = await performChatCompletions({ ...options, stream, onPrepared: body => { finish = require("./request-audit").begin(options, body); }, onHeaders: () => finish.received?.() });
    finish(result);
    return result;
  }
  catch (error) {
    finish(null, error);
    if (error?.name !== "AbortError") {
      // Status and provider only: the log keeps the message as a length and hash, so
      // the request body, reply and Key never reach it.
      require("./error-log").report("model", error, { context: { status: error?.status,
        provider: connection?.providerId, protocol: connection?.protocol, request: options?.audit?.source } });
    }
    if (!options?.deferFailureNotice) require("./llm-failure").notifyFailure(error, options);
    throw error;
  }
}

function abortError() {
  const err = new Error(t('errors.model.thinking_timeout'));
  err.name = "AbortError";
  return err;
}

async function readAbortableText(res, signal, onChunk) {
  const maxBytes = onChunk ? MAX_STREAM_BYTES : MAX_RESPONSE_BYTES;
  if (signal?.aborted) throw abortError();
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (signal?.aborted) throw abortError();
    if (Buffer.byteLength(text) > maxBytes) throw bodyTooLarge();
    onChunk?.(text);
    return text;
  }
  const reader = res.body.getReader();
  const onAbort = () => {
    reader.cancel(abortError()).catch(() => {});
  };
  if (signal) signal.addEventListener("abort", onAbort);
  const chunks = [];
  const textDecoder = onChunk ? new TextDecoder() : null;
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw bodyTooLarge();
      }
      if (textDecoder) onChunk(textDecoder.decode(buf, { stream: true }));
      else chunks.push(buf);
    }
  } catch (err) {
    if (onChunk) await reader.cancel().catch(() => {});
    if (err && err.code === "EMAXBODY") throw err;
    if (signal?.aborted || err?.name === "AbortError") throw abortError();
    throw err;
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
  }
  if (textDecoder) onChunk(textDecoder.decode());
  return Buffer.concat(chunks).toString("utf8");
}

async function chatCompletionsRetry(opts) {
  try {
    return await chatCompletions({ ...opts, deferFailureNotice: true });
  } catch (err) {
    if (opts?.signal?.aborted || err?.name === "AbortError") throw err;
    // Last tool round: a provider that rejects tool_choice "none" is asked again without the tools.
    // Only when that request was really sent with the tools (buildProtocolRequest drops them where
    // "none" is not verified), and never on the native Claude wire, whose history holds tool_use
    // blocks and would be refused again without them.
    if (err.status === 400 && opts.toolChoice === "none" && opts.tools?.length &&
        supportsToolChoiceNone(opts.connection) && !requiresDeclaredTools(opts.connection)) {
      opts.beforeRetry?.();
      try {
        return await chatCompletions({ ...opts, tools: undefined, toolChoice: undefined, deferFailureNotice: true });
      } catch (retryError) {
        // Both attempts stay in the log (each request reports itself); the caller sees the first, real cause.
        if (opts?.signal?.aborted || retryError?.name === "AbortError") throw retryError;
        require("./llm-failure").notifyFailure(err, opts);
        throw err;
      }
    }
    const msg = String(err.body?.error?.message || err.message || err);
    // Only an explicitly rejected flag is compatible with omitting it. A 400
    // can instead mean invalid messages, missing reasoning history, etc.
    const rejectedThinking = /(?:unknown|unsupported|unrecognized|unexpected)\s+(?:parameter|field|argument)?\s*[:`'" ]*thinking\b|\bthinking\b[^\n]{0,50}(?:not supported|not allowed|unsupported\b|unrecognized\b|unknown parameter)/i.test(msg);
    if (err.status === 400 && rejectedThinking && (!opts.connection?.protocol || opts.connection.protocol === "chat-completions")) {
      const packed = buildChatRequest({ ...opts, baseUrl: opts.baseUrl || DEFAULT_BASE,
        model: opts.model || DEFAULT_MODEL, thinking: opts.thinking === undefined ? "disabled" : opts.thinking });
      if (Object.hasOwn(packed.body, "thinking")) {
        opts.beforeRetry?.();
        try {
          return await chatCompletions({ ...opts, thinking: null, deferFailureNotice: true });
        } catch (retryError) {
          err = retryError;
        }
      }
    }
    if (!(opts.probeTools && require("./model-capabilities").rejectsTools(err))) {
      require("./llm-failure").notifyFailure(err, opts);
    }
    throw err;
  }
}

module.exports = {
  DEFAULT_BASE,
  DEFAULT_MODEL,
  DEFAULT_CHAT_MAX_TOKENS,
  chatCompletions,
  chatCompletionsRetry,
  performChatCompletions,
  extractMessage,
  readAbortableText,
  MAX_RESPONSE_BYTES,
};
