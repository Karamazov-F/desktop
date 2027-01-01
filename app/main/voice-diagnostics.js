// Voice failures: a bounded in-memory list of enum fields for the diagnostic export,
// plus a sanitized record in the unified error log (lib/error-log). The old
// voice-errors.log on disk is left untouched and no longer appended to.
const errorLog = require("../lib/error-log");

const recent = [];
let dropped = 0;
function recentErrors() {
  return { entries: recent.filter(entry => Date.now() - entry.at <= 30 * 60_000), truncated: dropped };
}
function record(stage, err, byteCount = 0) {
  const knownStages = ["microphone", "start", "chunk", "finish", "recognize", "engine", "worker", "audio"];
  const knownCodes = ["NotAllowedError", "NotFoundError", "NotReadableError", "OverconstrainedError", "AbortError", "ENOENT", "ETIMEDOUT", "EPIPE"];
  const code = err?.code || err?.name;
  const bytes = Number.isSafeInteger(byteCount) && byteCount >= 0 ? byteCount : 0;
  recent.push({ at: Date.now(), stage: knownStages.includes(stage) ? stage : "other",
    code: knownCodes.includes(code) ? code : "unknown", bytes });
  while (recent.length > 2000) { recent.shift(); dropped++; }
  errorLog.report("voice", err ?? "unknown error", { context: { stage: String(stage || "other"), bytes } });
}

module.exports = { record, recentErrors };
