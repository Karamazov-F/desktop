/**
 * Production diary view-intent classifier (semantic tool-call, not regex gate).
 * Inject `request` for fixtures; default hosts wrap deepseek.chatCompletions.
 */
"use strict";

const { loadText, loadJson } = require("./prompt-config");

const INTENT_VALUES = new Set([
  "view",
  "deny",
  "ask",
  "ambiguous",
  "quoted",
  "none",
]);
const TOOL_NAME = "submit_diary_view_intent";
const TIMEOUT_MS = 10_000;


function buildTools() {
  return [
    {
      type: "function",
      function: {
        name: TOOL_NAME,
        description: loadJson("diary-intent-tools.json").description,
        parameters: {
          type: "object",
          properties: {
            intent: {
              type: "string",
              enum: ["view", "deny", "ask", "ambiguous", "quoted", "none"],
            },
          },
          required: ["intent"],
          additionalProperties: false,
        },
      },
    },
  ];
}

function fail(error, intent = "none") {
  return { ok: false, intent, error };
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

function validateIntentPayload(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return fail("invalid-args");
  }
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== "intent") {
    return fail("unknown-fields");
  }
  const intent = args.intent;
  if (!INTENT_VALUES.has(intent)) {
    return fail("invalid-intent");
  }
  return { ok: true, intent };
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
  return validateIntentPayload(parsed.value);
}

/**
 * Host-approved structured clarification shape:
 *   { text|assistantText|content: string, trustedHost: true, sameRole: true, adjacent: true }
 * Untrusted / wrong-role / non-adjacent / non-string text are omitted (never String(object)).
 * Plain string clarifications remain supported.
 * Model parameters must not inject trustedHost/sameRole/adjacent — only the host may.
 */
function formatClarification(clarification) {
  if (clarification == null) return null;
  if (typeof clarification === "string") {
    const t = clarification.trim();
    return t || null;
  }
  if (typeof clarification === "object" && !Array.isArray(clarification)) {
    if (clarification.trustedHost !== true) return null;
    if (clarification.sameRole !== true) return null;
    if (clarification.adjacent !== true) return null;
    const raw =
      clarification.text ??
      clarification.assistantText ??
      clarification.content;
    if (typeof raw !== "string") return null;
    const t = raw.trim();
    return t || null;
  }
  return null;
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
    apiKey: typeof apiKey === "string" ? apiKey : "",
    baseUrl,
    model,
  };
}

function createDiaryIntentClassifier({ request, getSettings } = {}) {
  if (typeof request !== "function") {
    throw new Error("createDiaryIntentClassifier requires request(fn)");
  }

  async function classify({ rawUserText, clarification, signal } = {}) {
    if (signal?.aborted) return fail("abort");
    const text = String(rawUserText ?? "").trim();
    if (!text) return fail("empty");

    const rawSettings =
      typeof getSettings === "function" ? getSettings() || {} : {};
    const settings = resolveRequestSettings(rawSettings);
    if (!settings.enabled) return fail("disabled");
    if (!settings.apiKey.trim()) return fail("missing-key");

    const clarificationText = formatClarification(clarification);
    const userContent = clarificationText
      ? loadText("diary-intent-user-clarified.md", { text, clarification: clarificationText })
      : loadText("diary-intent-user.md", { text });

    let result;
    try {
      result = await request({
        apiKey: settings.apiKey,
        baseUrl: settings.baseUrl,
        model: settings.model,
        messages: [
          { role: "system", content: loadText("diary-intent-system.md") },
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

    // Late success after abort must not return view (HTTP may not throw AbortError).
    if (signal?.aborted) return fail("abort");
    return parseClassifyResult(result);
  }

  return { classify };
}

module.exports = {
  createDiaryIntentClassifier,
  INTENT_VALUES: [...INTENT_VALUES],
  TOOL_NAME,
  parseClassifyResult,
  formatClarification,
  resolveRequestSettings,
};
