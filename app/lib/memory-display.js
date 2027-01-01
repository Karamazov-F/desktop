"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const durable = require("./durable-json");
const { memoryDir } = require("./paths");
const { derivedMemoryPath, generationBackupDirectory } = require("./memory-generation");
const { stripModelProtocol, visibleDialogue } = require("./control-tags");
const { t } = require("./i18n");
const errorLog = require("./error-log");

const MAX_TEXT = 480, MAX_BYTES = 1024 * 1024, MAX_BATCH = 40;
const FACT_LABELS = Object.freeze(["用户称呼", "用户性别"]); // i18n-keep: 持久化记忆字段名，展示使用 memories.fallback_address 和 memories.fallback_gender
const pending = new Map();
let epoch = 0, notice = () => {};
const factId = text => crypto.createHash("sha256").update(String(text).trim().toLowerCase()).digest("hex");
const legacyCachePath = (dir, id) => path.join(memoryDir(dir), id + ".display.json");
const cachePath = (dir, id) => derivedMemoryPath(memoryDir(dir), id, "display", legacyCachePath(dir, id));

function setNotice(fn) { notice = typeof fn === "function" ? fn : () => {}; }
function notify(text, key) { try { notice(text, key); } catch { console.warn("memory display notice failed"); } }
// Faults in this derived cache never ask the user to act: the page shows the plain
// form, writes the sentence again later, and the fault goes to the error log only.
// A corrupt file is the exception: its backup location is told (AGENTS.md 61).
const fault = code => Object.assign(new Error("memory display " + code), { name: "MemoryDisplayError", code });
function logFault(error, reason) { errorLog.report("memory-display", error, { level: "warn", context: { reason } }); }
function invalidatePending() { epoch++; }
// Short template for a fact that has no role-voice sentence yet (not backfilled,
// just corrected, or a corrupt cache). Storage keeps its format; only display changes.
const LABELLED = new RegExp("^(" + FACT_LABELS.join("|") + ")\\s*[:\\uFF1A]\\s*(.*)$", "u");
const USER_WORD = "用户", USER_SUBJECT = new RegExp("^" + USER_WORD, "u"); // i18n-keep: 持久化事实主语，展示使用 memories.fallback_subject
function fallbackText(fact) {
  const text = String(fact ?? "").trim(), label = text.match(LABELLED);
  if (!label) return text.replace(USER_SUBJECT, () => t("memories.fallback_subject"));
  const value = label[2].trim();
  if (!value) return "";
  return t(label[1] === FACT_LABELS[0] ? "memories.fallback_address" : "memories.fallback_gender", { value });
}
// The correction field edits the short form the page shows, not the stored line.
// editForm gives the field; storedText turns the edited value back into storage format.
const MAX_FACT = 240;
function editForm(fact) {
  const text = String(fact ?? "").trim(), label = text.match(LABELLED);
  if (label) return { kind: label[1] === FACT_LABELS[0] ? "address" : "gender", value: label[2].trim(), max: MAX_FACT - label[1].length - 1 };
  const subject = USER_SUBJECT.test(text) ? t("memories.fallback_subject") : "";
  return { kind: "fact", value: fallbackText(text), max: MAX_FACT - (subject ? 2 - subject.length : 0) };
}
function storedText(fact, value) {
  const text = String(fact ?? "").trim(), label = text.match(LABELLED), next = String(value ?? "").trim();
  if (!next) return "";
  if (label) {
    // Tolerate a caller that still sends the stored line, so the label is never doubled.
    const again = next.match(LABELLED), value = again && again[1] === label[1] ? again[2].trim() : next;
    return value ? label[1] + "：" + value : "";
  }
  const subject = t("memories.fallback_subject");
  return USER_SUBJECT.test(text) && next.startsWith(subject) ? USER_WORD + next.slice(subject.length) : next;
}
function validateText(value, options) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_TEXT || /[\r\n\u2028\u2029]/u.test(value)) {
    throw new Error(t("memory_display.error_text_invalid", { max: MAX_TEXT }));
  }
  const text = visibleDialogue(value, options).trim();
  if (!text) throw new Error(t("memory_display.error_text_empty"));
  return text;
}
function validateModelText(value) {
  return validateText(typeof value === "string" ? stripModelProtocol(value) : value);
}
function load(dir, id) {
  const file = cachePath(dir, id);
  if (durable.isWriteHeld(file) || !fs.existsSync(file)) return {};
  // IO errors are reported by the caller. Only invalid bytes/schema are quarantined.
  if (fs.statSync(file).size > MAX_BYTES) throw new Error(t("memory_display.error_too_large"));
  const decoded = durable.readDecoded(file);
  try {
    const data = decoded.ok && JSON.parse(decoded.text);
    if (!data || data.version !== 1 || !data.entries || typeof data.entries !== "object" || Array.isArray(data.entries)) throw Error();
    for (const [key, value] of Object.entries(data.entries)) {
      // Version 1 predates model protocol filtering. Apply that filter when displaying the sentence.
      if (!/^[a-f0-9]{64}$/.test(key) || validateText(value, { cleanModelProtocol: false }) !== value) throw Error();
    }
    return data.entries;
  } catch {
    try {
      const backup = durable.quarantine(file, generationBackupDirectory(file));
      notify(t("memory_display.notice_corrupt", { path: backup }), backup);
    } catch {
      notify(t("memory_display.notice_backup_failed", { path: file }), `display-backup-failed:${file}`);
    }
    return {};
  }
}
function write(dir, id, entries) {
  const text = JSON.stringify({ version: 1, entries }, null, 2);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error(t("memory_display.error_full"));
  durable.writeAtomic(cachePath(dir, id), text);
}
function readEntries(dir, id) {
  try { return load(dir, id); }
  catch (error) { logFault(error, "unreadable"); return {}; }
}
function displayText(entries, fact) {
  return visibleDialogue(entries[factId(fact)]).trim() || fallbackText(fact);
}
// Invalidate before the fact write. A failed cache removal must not leave a
// deleted/re-added fact associated with its old display sentence on disk.
function reconcile(dir, id, facts, previousFacts = []) {
  invalidatePending();
  const file = cachePath(dir, id);
  if (!fs.existsSync(file)) return;
  const exact = new Set(facts), removed = new Set(previousFacts.filter(text => !exact.has(text)).map(factId));
  try {
    const entries = load(dir, id), allowed = new Set(facts.map(factId));
    const next = Object.fromEntries(Object.entries(entries).filter(([key]) => allowed.has(key) && !removed.has(key)));
    if (Object.keys(next).length !== Object.keys(entries).length) {
      write(dir, id, next);
      return () => write(dir, id, entries);
    }
  } catch (error) {
    // Derived data must not block additions, summaries or provenance updates.
    // Deletion/correction still requires durable invalidation before committing.
    if (removed.size) throw error;
    logFault(error, "unavailable");
  }
}
function remember(dir, id, fact, value, isCurrent) {
  const text = validateModelText(value);
  if (isCurrent() !== true) throw fault("role-changed");
  const entries = load(dir, id);
  if (isCurrent() !== true) throw fault("role-changed");
  entries[factId(fact)] = text;
  write(dir, id, entries);
}
// The fact itself is saved; the page shows its plain form until the next backfill.
function reportSaveFailure() { logFault(fault("save-failed"), "save-failed"); }

// The caller supplies a live identity check. A single flight covers the whole
// process, including a role switch while an earlier request is still returning.
function backfill({ dir, pack, settings, facts, isCurrent, complete, messages, memoryStamp }) {
  const key = cachePath(dir, pack.id);
  if (pending.has(key)) return pending.get(key);
  if (pending.size) return Promise.resolve({ status: "busy" });
  const started = epoch;
  const work = Promise.resolve().then(async () => {
    try {
      if (started !== epoch || isCurrent() !== true || key !== cachePath(dir, pack.id)) return { status: "stale" };
      const { modelAvailability } = require("./model-availability");
      if (modelAvailability(settings) !== "ready") return { status: "unavailable" };
      const entries = load(dir, pack.id);
      const missing = [...new Map(facts.map(text => [factId(text), text])).entries()]
        .filter(([id]) => !entries[id]);
      const batch = missing.slice(0, MAX_BATCH).map(([id, fact]) => ({ id, fact }));
      if (!batch.length) return { status: "ready", written: 0, remaining: 0 };
      if (Buffer.byteLength(JSON.stringify(batch)) > MAX_BYTES) throw Error();
      const stamp = memoryStamp();
      const result = await complete({ connection: settings.modelConnection, apiKey: settings.deepseekApiKey,
        baseUrl: settings.deepseekBaseUrl, model: settings.deepseekModel, messages: messages(batch),
        maxTokens: 8192, temperature: 0.7, thinking: "disabled", timeoutMs: 45000,
        deferFailureNotice: true, audit: { source: "memory-display", roleId: pack.id } });
      if (started !== epoch || isCurrent() !== true || key !== cachePath(dir, pack.id) || stamp !== memoryStamp()) return { status: "stale" };
      if (result.tool_calls?.length || typeof result.content !== "string" || Buffer.byteLength(result.content) > MAX_BYTES) throw Error();
      const rows = JSON.parse(result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
      const wanted = new Set(batch.map(row => row.id)), seen = new Set();
      if (!Array.isArray(rows) || rows.length !== batch.length) throw Error();
      for (const row of rows) {
        if (!row || !wanted.has(row.id) || seen.has(row.id)) throw Error();
        entries[row.id] = validateModelText(row.displayText); seen.add(row.id);
      }
      // A remember call may have populated another entry during the request.
      const live = load(dir, pack.id);
      if (started !== epoch || isCurrent() !== true || stamp !== memoryStamp()) return { status: "stale" };
      write(dir, pack.id, { ...entries, ...live });
      return { status: "ready", written: batch.length, remaining: missing.length - batch.length };
    } catch (error) {
      logFault(error, "backfill");
      return { status: "retry" };
    }
  }).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

module.exports = { MAX_TEXT, MAX_BYTES, MAX_BATCH, MAX_FACT, FACT_LABELS, factId, cachePath, legacyCachePath, setNotice,
  fallbackText, editForm, storedText, validateText, readEntries, displayText, reconcile, remember, reportSaveFailure, backfill, invalidatePending };
