"use strict";
const errors = require("./user-errors");
// One public failure shape. Provider details belong in redacted diagnostics,
// never in character prose or local dialogue pretending to be an LLM reply.
function llmFailure(error, { displayName, secrets = [] } = {}) {
  const known = [errors.KEY_INVALID, errors.KEY_FORBIDDEN, errors.BALANCE_REPLY,
    errors.RATE_LIMIT, errors.MODEL_CONNECTION_FAILED, errors.REPLY_UNAVAILABLE];
  const classified = errors.userFacingError(error);
  const message = known.includes(classified) ? classified : errors.MODEL_CONNECTION_FAILED;
  // "reply-unavailable": the model answered, but not with a usable line. "connection": the request itself failed.
  const kind = message === errors.REPLY_UNAVAILABLE ? "reply-unavailable" : "connection";
  return { text: "", action: null, move: null, source: "llm-error", error: message, kind,
    fallbackNote: message, ...(displayName ? { displayName } : {}) };
}
/** A completed request without a usable reply. Always leaves one error-log entry, whichever surface shows it. */
function unavailableReply(reason, { displayName, tools } = {}) {
  const error = Object.assign(new Error("Model reply unavailable"), { code: "REPLY_UNAVAILABLE" });
  try { require("./error-log").report("agent", error, { context: { reason, ...(tools ? { tools } : {}) } }); } catch (_) {}
  return llmFailure(error, { displayName });
}
/**
 * One token for the log: every tool call of a turn as name:1 (accepted) or name:0 (rejected), joined by "+".
 * Names only, never arguments or results; unknown names collapse to "other"; capped to the log's token length.
 */
function toolTraceToken(trace, declared) {
  const parts = [];
  let length = 0;
  for (const call of Array.isArray(trace) ? trace : []) {
    const name = /^[A-Za-z0-9_]{1,40}$/.test(String(call?.tool)) && (!declared || declared.has(call.tool)) ? call.tool : "other";
    const part = `${name}:${call?.ok ? 1 : 0}`;
    if (length + part.length + 1 > 116) { parts.push("more"); break; }
    parts.push(part); length += part.length + 1;
  }
  return parts.join("+");
}
// Only a turn the user started may put a failure notice above the pet; everything else is logged only.
const FOREGROUND_SOURCES = new Set(["chat", "tarot"]);
function isBackgroundSource(source) { return !FOREGROUND_SOURCES.has(source); }
let reporter = null;
function setFailureReporter(callback) { reporter = typeof callback === "function" ? callback : null; }
function notifyFailure(error, options = {}) {
  if (options.signal?.aborted) return;
  const parent = require("./request-audit").currentOwner();
  const owner = { ...parent, ...options.audit };
  try { reporter?.(error, { roleId: owner.roleId, version: owner.version, source: owner.source,
    parentSource: parent.source, ...(options.signal ? { requestId: options.signal } : {}) }); } catch (_) {}
}
module.exports = { llmFailure, unavailableReply, toolTraceToken, isBackgroundSource, setFailureReporter, notifyFailure };
