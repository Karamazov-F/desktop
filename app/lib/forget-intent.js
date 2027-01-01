/**
 * Production forget-intent classifier (semantic tool-call, not regex gate).
 * Inject `request` for fixtures; default wraps deepseek.chatCompletions.
 */
"use strict";

const { loadText, loadJson } = require("./prompt-config");

const deepseek = require("./deepseek");

const TOOL_NAME = "submit_forget_intent";
const TIMEOUT_MS = 10_000;
const MAX_USER_TEXT = 12_000;
const MAX_QUERY_LEN = 200;


function buildTools() {
  return [
    {
      type: "function",
      function: {
        name: TOOL_NAME,
        description: loadJson("forget-intent-tools.json").description,
        parameters: {
          type: "object",
          properties: {
            approved: { type: "boolean" },
          },
          required: ["approved"],
          additionalProperties: false,
        },
      },
    },
  ];
}

function fail(error) {
  return { ok: false, approved: false, error };
}

function parseToolArgs(raw) {
  if (raw == null) return { error: "missing-args" };
  if (typeof raw === "object") return { value: raw };
  if (typeof raw !== "string") return { error: "unparseable" };
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return { error: "unparseable" };
  }
}

function validateApprovedPayload(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return fail("invalid-args");
  }
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== "approved") {
    return fail("unknown-fields");
  }
  if (typeof args.approved !== "boolean") {
    return fail("invalid-approved");
  }
  return { ok: true, approved: args.approved };
}

function parseClassifyResult(result) {
  if (!result || typeof result !== "object") {
    return fail("invalid-result");
  }
  const content = result.content;
  if (content != null && String(content).trim() !== "") {
    return fail("extra-content");
  }
  const toolCalls = Array.isArray(result.tool_calls) ? result.tool_calls : null;
  if (!toolCalls || toolCalls.length === 0) {
    return fail("no-tool-call");
  }
  if (toolCalls.length !== 1) {
    return fail("multi-call");
  }
  const call = toolCalls[0];
  const fn = call?.function || call;
  const name = fn?.name || call?.name;
  if (name !== TOOL_NAME) {
    return fail("wrong-function");
  }
  const parsed = parseToolArgs(fn?.arguments ?? call?.arguments);
  if (parsed.error) return fail(parsed.error);
  return validateApprovedPayload(parsed.value);
}

/**
 * Production settings shape: deepseekApiKey / deepseekBaseUrl / deepseekModel / deepseekEnabled.
 * Fixture aliases apiKey / baseUrl / model / enabled remain accepted.
 */
function resolveRequestSettings(settings) {
  const s = settings && typeof settings === "object" ? settings : {};
  const hasProdEnabled = Object.prototype.hasOwnProperty.call(s, "deepseekEnabled");
  const hasAliasEnabled = Object.prototype.hasOwnProperty.call(s, "enabled");
  let enabled;
  if (hasProdEnabled) enabled = Boolean(s.deepseekEnabled);
  else if (hasAliasEnabled) enabled = Boolean(s.enabled);
  else enabled = true;

  const apiKey = s.deepseekApiKey ?? s.apiKey ?? "";
  const baseUrl = s.deepseekBaseUrl ?? s.baseUrl;
  const model = s.deepseekModel ?? s.model;
  return {
    enabled,
    connection: s.modelConnection,
    apiKey: typeof apiKey === "string" ? apiKey : "",
    baseUrl,
    model,
  };
}

function defaultRequest(opts) {
  return deepseek.chatCompletions(opts);
}

function createForgetIntentClassifier({ request = defaultRequest, getSettings } = {}) {
  if (typeof request !== "function") {
    throw new Error("createForgetIntentClassifier requires request(fn)");
  }

  async function classify({ rawUserText, query, signal } = {}) {
    if (signal?.aborted) return fail("abort");

    if (typeof rawUserText !== "string") return fail("invalid-user-text");
    const text = rawUserText.trim();
    if (!text || text.length > MAX_USER_TEXT) return fail("empty");

    if (typeof query !== "string") return fail("invalid-query");
    const q = query.trim();
    if (!q || q.length > MAX_QUERY_LEN) return fail("invalid-query");

    const rawSettings =
      typeof getSettings === "function" ? getSettings() || {} : {};
    const settings = resolveRequestSettings(rawSettings);
    if (!settings.enabled) return fail("disabled");
    if (!settings.apiKey.trim()) return fail("missing-key");

    const userContent = loadText("forget-intent-user.md", { text, query: q });

    let result;
    try {
      result = await request({
        ...(settings.connection ? { connection: settings.connection } : {}),
        apiKey: settings.apiKey,
        baseUrl: settings.baseUrl,
        model: settings.model,
        messages: [
          { role: "system", content: loadText("forget-intent-system.md") },
          { role: "user", content: userContent },
        ],
        tools: buildTools(),
        tool_choice: {
          type: "function",
          function: { name: TOOL_NAME },
        },
        temperature: 0,
        timeoutMs: TIMEOUT_MS,
        signal,
      });
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") return fail("abort");
      if (/timeout|aborted|AbortError/i.test(String(err?.message || err))) {
        return fail("timeout");
      }
      return fail("request-failed");
    }

    if (signal?.aborted) return fail("abort");
    return parseClassifyResult(result);
  }

  return { classify };
}

module.exports = {
  createForgetIntentClassifier,
  TOOL_NAME,
  parseClassifyResult,
  resolveRequestSettings,
  buildTools,
  TIMEOUT_MS,
};
