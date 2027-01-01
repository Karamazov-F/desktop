"use strict";

const { t } = require("./i18n");

const { buildChatRequest, providerConnection, supportsToolChoiceNone } = require("./model-providers");

const API_VERSION = "2026-10-21";
const FALLBACK_MAX_TOKENS = 4096;
const TEXT = "text";
const CLAUDE_AUTO_TOOL_MODELS = new Set([
  "claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-mythos-5-2",
  "claude-fable-5-1", "claude-mythos-5-1",
]);

function textParts(content) {
  if (typeof content === "string") return content;
  return (content || []).filter(part => typeof part === "string" || part?.type === TEXT)
    .map(part => typeof part === "string" ? part : part.text).join("");
}

function messageParts(content, onText, onImage) {
  if (typeof content === "string") return content ? [onText(content)] : [];
  return (content || []).flatMap(part => {
    if (typeof part === "string") return part ? [onText(part)] : [];
    if (part?.type === TEXT && part.text) return [onText(part.text)];
    if (part?.type === "image_url") return [onImage(part.image_url)];
    return [];
  });
}

function imageSource(value, inline, remote) {
  const url = typeof value === "string" ? value : value?.url;
  const dataUrl = /^data:(image\/[-+.\w]+);base64,([a-z\d+/=\r\n]+)$/i.exec(url || "");
  if (dataUrl) return inline(dataUrl[1], dataUrl[2]);
  if (typeof url === "string" && /^https:\/\//i.test(url) && remote) return remote(url);
  throw Object.assign(new Error(t('errors.model.image_unsupported')), { code: "EIMAGE" });
}

function replay(message, wire) {
  return message.role === "assistant" && message.providerItems?.wire === wire &&
    Array.isArray(message.providerItems.items) ? message.providerItems.items : null;
}

function functions(tools) {
  return (tools || []).map(tool => tool.function || tool);
}

function argumentObject(json) {
  if (json && typeof json === "object" && !Array.isArray(json)) return json;
  try {
    const value = JSON.parse(json || "{}");
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw Object.assign(new Error(t('errors.model.tool_args_invalid')), { code: "ETOOLARGS" });
}

function genericToolCall(call, id = call.id, args = call.arguments) {
  return {
    id,
    type: "function",
    function: { name: call.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
  };
}

function responseBody(opts, model, providerId) {
  const input = [];
  for (const message of opts.messages || []) {
    const original = replay(message, "responses");
    if (original) {
      input.push(...original);
    } else if (message.role === "tool") {
      input.push({ type: "function_call_output", call_id: message.tool_call_id, output: textParts(message.content) });
    } else {
      const assistant = message.role === "assistant";
      const content = messageParts(message.content,
        text => ({ type: assistant ? "output_text" : "input_text", text, ...(assistant ? { annotations: [] } : {}) }),
        value => ({ type: "input_image", image_url: typeof value === "string" ? value : value.url, detail: value.detail || "auto" }));
      if (content.length) input.push({ type: "message", role: message.role, content });
      for (const call of message.tool_calls || []) {
        input.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
  }
  const body = { model, input, store: false, stream: false, include: ["reasoning.encrypted_content"] };
  if (opts.maxTokens != null) body.max_output_tokens = opts.maxTokens;
  if (opts.temperature != null && providerId === "xai") body.temperature = opts.temperature;
  const tools = functions(opts.tools);
  if (tools.length) {
    body.tools = tools.map(({ name, description, parameters }) => ({
      type: "function", name, description, parameters, strict: false,
    }));
    body.tool_choice = opts.toolChoice?.function ?
      { type: "function", name: opts.toolChoice.function.name } : opts.toolChoice;
  }
  return body;
}

function claudeBody(opts, model) {
  const system = [];
  const messages = [];
  function append(role, blocks) {
    if (!blocks.length) return;
    const last = messages[messages.length - 1];
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }
  for (const message of opts.messages || []) {
    if (message.role === "system" || message.role === "developer") {
      const text = textParts(message.content);
      if (text) system.push({ type: TEXT, text });
      continue;
    }
    if (message.role === "tool") {
      append("user", [{ type: "tool_result", tool_use_id: message.tool_call_id, content: textParts(message.content),
        ...(message.isError === true ? { is_error: true } : {}) }]);
      continue;
    }
    const original = replay(message, "messages");
    const blocks = original || messageParts(message.content, text => ({ type: TEXT, text }),
      value => ({ type: "image", source: imageSource(value,
        (media_type, data) => ({ type: "base64", media_type, data }),
        url => ({ type: "url", url })) }));
    if (!original) {
      for (const call of message.tool_calls || []) {
        blocks.push({ type: "tool_use", id: call.id, name: call.function.name, input: argumentObject(call.function.arguments) });
      }
    }
    append(message.role, blocks.slice());
  }
  const body = { model, messages, stream: false, max_tokens: opts.maxTokens ?? FALLBACK_MAX_TOKENS };
  if (system.length) body.system = system;
  const tools = functions(opts.tools);
  if (tools.length) {
    body.tools = tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters }));
    if (opts.toolChoice === "none") body.tool_choice = { type: "none" };
    else if (CLAUDE_AUTO_TOOL_MODELS.has(model)) body.tool_choice = { type: "auto" };
    else if (opts.toolChoice?.function) body.tool_choice = { type: "tool", name: opts.toolChoice.function.name };
    else body.tool_choice = { type: opts.toolChoice === "required" ? "any" : "auto" };
  }
  return body;
}

function interactionsBody(opts, model) {
  const system = [];
  const input = [];
  const callNames = new Map();
  for (const message of opts.messages || []) {
    if (message.role === "system" || message.role === "developer") {
      const text = textParts(message.content);
      if (text) system.push(text);
    } else if (message.role === "tool") {
      input.push({ type: "function_result", call_id: message.tool_call_id,
        name: callNames.get(message.tool_call_id) || message.name,
        result: [{ type: TEXT, text: textParts(message.content) }] });
    } else {
      const original = replay(message, "interactions");
      if (original) {
        input.push(...original);
        for (const step of original) {
          if (step.type === "function_call") callNames.set(step.id, step.name);
        }
        continue;
      }
      const content = messageParts(message.content, text => ({ type: TEXT, text }),
        value => imageSource(value, (mime_type, data) => ({ type: "image", mime_type, data })));
      if (content.length) input.push({ type: message.role === "assistant" ? "model_output" : "user_input", content });
      for (const call of message.tool_calls || []) {
        callNames.set(call.id, call.function.name);
        input.push({ type: "function_call", id: call.id, name: call.function.name, arguments: argumentObject(call.function.arguments) });
      }
    }
  }
  const body = { model, input, store: false, stream: false };
  if (system.length) body.system_instruction = system.join("\n\n");
  const config = {};
  if (opts.maxTokens != null) config.max_output_tokens = opts.maxTokens;
  if (opts.temperature != null) config.temperature = opts.temperature;
  const tools = functions(opts.tools);
  if (tools.length) {
    body.tools = tools.map(({ name, description, parameters }) => ({ type: "function", name, description, parameters }));
    config.tool_choice = opts.toolChoice?.function
      ? { allowed_tools: { mode: "any", tools: [opts.toolChoice.function.name] } }
      : opts.toolChoice === "required" ? "any" : opts.toolChoice;
  }
  if (Object.keys(config).length) body.generation_config = config;
  return body;
}

function addHeader(headers, name, value) {
  const cleaned = typeof value === "string" ? value.trim() : "";
  if (cleaned) headers[name] = cleaned;
}

function buildProtocolRequest(request) {
  // "none" means: no more tool calls, answer in words. Where that value is not documented the
  // tools are left out of the request instead, so the provider cannot reject the turn over it.
  const opts = request.toolChoice === "none" && !supportsToolChoiceNone(request.connection)
    ? { ...request, tools: undefined, toolChoice: undefined } : request;
  const connection = opts.connection;
  if (!connection?.providerId) return buildChatRequest(opts);
  const { providerId, protocol, baseUrl } = providerConnection(connection.providerId, {
    ...connection, baseUrl: opts.baseUrl,
  });
  const packed = buildChatRequest({ ...opts, baseUrl });
  const { body: { model }, headers } = packed;
  if (providerId === "openai") {
    addHeader(headers, "OpenAI-Organization", connection.organization);
    addHeader(headers, "OpenAI-Project", connection.project);
  }
  if (providerId === "qianfan") addHeader(headers, "appid", connection.appId);
  if (providerId === "claude") addHeader(headers, "anthropic-workspace-id", connection.workspaceId);
  if (protocol === "chat-completions") return packed;
  let body;
  if (protocol === "responses") {
    body = responseBody(opts, model, providerId);
  } else if (protocol === "messages") {
    body = claudeBody(opts, model);
    headers["anthropic-version"] = API_VERSION;
  } else {
    body = interactionsBody(opts, model);
    delete headers.Authorization;
    headers["x-goog-api-key"] = opts.apiKey;
  }
  return { ...packed, url: baseUrl + "/" + protocol, wire: protocol, body };
}

function normalized(data, wire, items, content, calls, finishReason, inputTokens, outputTokens, cachedTokens) {
  const usage = { ...data.usage, prompt_tokens: inputTokens, completion_tokens: outputTokens };
  if (Number.isSafeInteger(cachedTokens)) usage.prompt_tokens_details = { cached_tokens: cachedTokens };
  const raw = { ...data, usage, choices: [{ finish_reason: calls.length ? "tool_calls" : finishReason }] };
  return { content, tool_calls: calls, reasoning: "", providerItems: { wire, items }, raw };
}

function outputText(parts, type) {
  return parts.filter(part => part.type === type).map(part => part.text || "").join("");
}

function completionReason(status, incomplete) {
  if (status === "completed") return "stop";
  if (status === "incomplete" && incomplete?.reason === "max_output_tokens") return "length";
  return status || "unknown";
}

function checkTerminal(data, expected) {
  if (expected.includes(data?.status) && !data?.error) return;
  const error = Object.assign(new Error(t('errors.model.request_incomplete')), { code: "EINCOMPLETE" });
  error.body = data;
  throw error;
}

function readProtocolResponse(wire, data) {
  const usage = data?.usage || {};
  if (wire === "responses") {
    checkTerminal(data, ["completed", "incomplete"]);
    const items = data.output || [];
    const content = outputText(items.flatMap(item => item.type === "message" ? item.content || [] : []), "output_text");
    const calls = data.status === "completed" ? items.filter(item => item.type === "function_call")
      .map(call => genericToolCall(call, call.call_id)) : [];
    return normalized(data, wire, items, content, calls,
      completionReason(data.status, data.incomplete_details), usage.input_tokens, usage.output_tokens, usage.input_tokens_details?.cached_tokens);
  }
  if (wire === "messages") {
    const items = data.content || [];
    const content = outputText(items, TEXT);
    const calls = data.stop_reason === "tool_use" ? items.filter(item => item.type === "tool_use")
      .map(call => genericToolCall(call, call.id, call.input)) : [];
    const finish = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length" }[data.stop_reason] || data.stop_reason;
    const inputTokens = Number.isSafeInteger(usage.input_tokens)
      ? usage.input_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0)
      : undefined;
    return normalized(data, wire, items, content, calls, finish, inputTokens, usage.output_tokens, usage.cache_read_input_tokens);
  }
  if (wire === "interactions") {
    checkTerminal(data, ["completed", "requires_action", "incomplete"]);
    const items = data.steps || [];
    const content = outputText(items.flatMap(step => step.type === "model_output" ? step.content || [] : []), TEXT);
    const calls = data.status === "incomplete" ? [] : items.filter(step => step.type === "function_call").map(call => genericToolCall(call));
    const outputTokens = Number.isSafeInteger(usage.total_output_tokens)
      ? usage.total_output_tokens + (usage.total_thought_tokens || 0)
      : undefined;
    return normalized(data, wire, items, content, calls,
      completionReason(data.status, data.incomplete_details), usage.total_input_tokens, outputTokens, usage.total_cached_tokens);
  }
  return null;
}

module.exports = { buildProtocolRequest, readProtocolResponse };
