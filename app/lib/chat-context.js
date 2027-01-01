"use strict";
const fs = require("node:fs");
const durable = require("./durable-json");
const { SCHEMA, contextFile, isOwnedCurrentCheckpoint, isOwnedLegacyCheckpoint, migrateLegacyContext, clearActiveContexts, checkContextDirectory } =
  require("./chat-context-storage");
const { generationBackupDirectory } = require("./memory-generation");
const { contextFactStamp } = require("./memory");
const config = require("./prompt-config");
const { conversationSource, isBlockedSource, isConversationEvidence } = require("./chat-sources");
const { stripModelProtocol } = require("./control-tags");
const { promptMessages } = require("./prompt-assembly");
const { createHash } = require("node:crypto");
const { historyMinute } = require("./time-context");
const transient = new Map();
const backgroundJobs = new Map();
const contextOwners = new Map();
const roleEpochs = new Map();
const failedSources = new Map();
const FAILURE_RETRY_MS = 60000;
const KINDS = new Set(["user_fact", "shared_event", "character_state", "open_thread"]);

// A conservative, provider-neutral working budget, not a provider context-window
// claim. UTF-8 bytes plus envelope overhead deliberately overestimate text tokens.
function cost(value) { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
function policy() {
  const p = config.loadJson("chat-context.json");
  for (const key of ["inputBudget", "recentBudget", "timelineBudget", "summaryBatchBudget", "summaryMaxTokens", "maxNotes", "messageOverhead", "backgroundTimeoutMs"]) {
    if (!Number.isSafeInteger(p[key]) || p[key] <= 0) throw Error("Invalid chat context budget");
  }
  if (!(p.warmThresholdRatio > 0 && p.warmThresholdRatio < 1) ||
      !Array.isArray(p.weekdays) || p.weekdays.length !== 7 || p.weekdays.some(day => typeof day !== "string")) {
    throw Error("Invalid chat context configuration");
  }
  return p;
}
function ref(row) { return String(row.source_ref || row.message_id || row.ref || ""); }
function archiveEvidence(meta, roleId) {
  if (meta.readBlocked) throw Error("Chat context source recovery required");
  const blocked = new Set((meta.blocked_source_refs || []).map(row => typeof row === "string" ? row : row.id));
  return (row, index) => {
    const source = conversationSource(row, index, roleId);
    return source && !isBlockedSource(source, blocked) ? source : null;
  };
}

function dialogueRow(row) {
  if (row.role === "expression") {
    const text = require("./model-expressions").tag(row.expressionId);
    return text ? { ...row, role: "assistant", text } : null;
  }
  return ["user", "bot", "assistant"].includes(row.role) && typeof row.text === "string" ? row : null;
}

function normalize(rows) {
  const seen = new Set();
  return rows.filter(isConversationEvidence).map(dialogueRow).filter(Boolean)
    .map((row, i) => ({ ...row, ref: ref(row) || `session-${i}` }))
    .filter(row => !seen.has(row.ref) && seen.add(row.ref));
}
function modelRowText(row) {
  return row.role === "user" ? row.text : stripModelProtocol(row.text);
}
function validateNotes(notes, rows, maxNotes) {
  if (!Array.isArray(notes) || notes.length > maxNotes) throw Error("Invalid context notes");
  const sources = new Map(rows.map(row => [row.ref, row]));
  return notes.map(note => {
    const text = typeof note?.text === "string" ? stripModelProtocol(note.text) : "";
    if (!note || !KINDS.has(note.kind) || !text.trim() ||
        !Array.isArray(note.evidence) || !note.evidence.length) throw Error("Invalid context note");
    const evidence = note.evidence.map(item => {
      const source = sources.get(item.ref);
      const sourceText = source ? modelRowText(source) : "";
      const quote = item.quote === undefined ? Array.from(sourceText).slice(0, 80).join("") : item.quote;
      if (!source || typeof quote !== "string" || !quote.trim() || !sourceText.includes(quote) ||
          (["user_fact", "shared_event"].includes(note.kind) && source.role !== "user")) {
        throw Error("Ungrounded context note");
      }
      return { ref: item.ref, quote, role: source.role,
        date: source.event_date || null, at: source.at || null };
    });
    return { kind: note.kind, text, evidence };
  });
}
function readCheckpoint(file) {
  checkContextDirectory(file);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw Error("Context path is not a regular file");
  const read = durable.readDecoded(file);
  if (!read.ok) { durable.quarantine(file, generationBackupDirectory(file)); return null; }
  try { return JSON.parse(read.text); }
  catch (_) { durable.quarantine(file, generationBackupDirectory(file)); return null; }
}
function renderRow(row) {
  return { role: row.role === "user" ? "user" : "assistant",
    content: config.loadText("chat-context-message.md", { text: modelRowText(row) }) };
}
function recordIndex(rows) {
  return JSON.stringify(rows.map((row, index) => {
  const ymd = row.event_date;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(ymd || "") ? new Date(ymd + "T12:00:00Z") : null;
  const weekday = date && !Number.isNaN(date.getTime())
    ? config.loadJson("chat-context.json").weekdays[date.getUTCDay()] : "";
    return { index, role: row.role === "user" ? "user" : "assistant",
      date: row.event_date || row.at || null, weekday, time: historyMinute(row), ref: row.ref };
  }));
}
function timelineIndex(rows, currentDate, budget) {
  const out = [];
  for (const row of rows.slice().reverse()) {
    if (row.role !== "user") continue;
    const date = row.event_date;
    const delta = /^\d{4}-\d{2}-\d{2}$/.test(date || "")
      ? (Date.parse(currentDate + "T12:00:00Z") - Date.parse(date + "T12:00:00Z")) / 86400000 : null;
    const item = { ref: row.ref, date, daysBeforeNow: Number.isInteger(delta) ? delta : null,
      quote: Array.from(row.text).slice(0, 160).join("") };
    if (cost(out) + cost(item) > budget) break;
    out.unshift(item);
  }
  return JSON.stringify(out);
}
function insertBlock(prompt, notes, now, timeline, records, tools) {
  const content = config.loadText("chat-context-envelope.md", {
    current_time: now, notes: JSON.stringify(notes), timeline, records: recordIndex(records),
  });
  const canSearch = tools?.some(tool => (tool.function?.name || tool.name) === "search_chat_history");
  return { ...prompt, segments: [...prompt.segments.slice(0, -1),
    { id: "continuity-data", layer: "memory", content },
    ...(canSearch ? [{ id: "continuity-lookup", layer: "base", content: config.loadText("chat-context-lookup.md") }] : []),
    prompt.segments.at(-1)] };
}

async function prepareContext({ userData, roleId, persistent, snapshot, fallbackRows = [],
  current, prompt, tools, generate, ensureActive = () => {}, signal, budgets = policy(),
  background = false, maxCompactions = Infinity, retryNow = Date.now }) {
  const key = userData + "\0" + roleId;
  const epoch = roleEpochs.get(roleId) || 0, checkHost = ensureActive;
  // File ownership survives a memory-mode toggle until explicit clear.
  const owner = contextOwners.get(key) || { roleId, userData, file: null };
  if (persistent) owner.file = contextFile(userData, roleId);
  contextOwners.set(key, owner);
  ensureActive = () => {
    if (signal?.aborted || (roleEpochs.get(roleId) || 0) !== epoch) {
      throw Object.assign(Error("Context cancelled"), { name: "AbortError", cause: signal?.reason });
    }
    checkHost();
  };
  ensureActive();
  if (!background) backgroundJobs.get(key)?.controller.abort();
  const initial = snapshot();
  const rows = normalize(persistent ? initial.rows : fallbackRows);
  const file = persistent ? owner.file : null;
  let checkpoint = transient.get(key), compactionError = null;
  let storageError = false;
  if (persistent) {
    try {
      checkpoint = readCheckpoint(file) ?? migrateLegacyContext(userData, roleId, file);
      if (checkpoint && !isOwnedCurrentCheckpoint(checkpoint, roleId) && !isOwnedLegacyCheckpoint(checkpoint, roleId)) {
        throw Object.assign(Error("Unexpected context checkpoint"), { code: "CONTEXT_CHECKPOINT_FORMAT" });
      }
    } catch (error) {
      checkpoint = null;
      compactionError = error.code || error.name;
      storageError = true;
    }
  }
  const byRef = new Map(rows.map(row => [row.ref, row]));
  // Revocation/clear rotates the owner epoch. A checkpoint never authenticates
  // itself: all retained evidence must still occur verbatim in live sources.
  if (checkpoint?.owner !== initial.owner || !Array.isArray(checkpoint?.covered) ||
      checkpoint.covered.some(id => !byRef.has(id))) checkpoint = null;
  if (checkpoint) {
    try { checkpoint.notes = validateNotes(checkpoint.notes, rows, budgets.maxNotes); }
    catch (_) { checkpoint = null; }
  }
  let notes = checkpoint?.notes || [], covered = new Set(checkpoint?.covered || []);
  const userRow = { role: "user", text: current.text, ref: current.ref,
    event_date: current.date, at: current.at, timezone: current.timezone };
  const timeline = timelineIndex(rows.filter(row => row.ref !== current.ref), current.date,
    Math.min(budgets.timelineBudget ?? policy().timelineBudget, Math.floor(budgets.inputBudget / 5)));
  // The IPC host has already appended this user row. It is injected exactly once.
  let pending = rows.filter(row => !covered.has(row.ref) && row.ref !== current.ref);
  // This script line is an assistant utterance for this turn only. Keep it
  // out of the archive, search results, summaries and background warm-up.
  const invitation = typeof current.invitation === "string" && stripModelProtocol(current.invitation).trim();
  const recent = invitation ? [{ role: "bot", text: invitation }, userRow] : [userRow];
  const activeRows = () => pending.concat(recent);
  const makeMessages = () => activeRows().map(renderRow);
  const total = () => cost(promptMessages(insertBlock(prompt, notes, current.now, timeline, activeRows(), tools), makeMessages())) + cost(tools) +
    (pending.length + recent.length + 3) * budgets.messageOverhead;
  let compacted = 0, sourceFingerprint, factStamp;
  // Keep complete recent messages. Never cut a user's current text or character
  // configuration merely to meet this soft allocation.
  try { while (!compactionError && total() > budgets.inputBudget && pending.length > 2 &&
      cost(pending) > budgets.recentBudget && compacted < maxCompactions) {
    let recentCost = 0, split = pending.length;
    while (split > 0 && recentCost + cost(pending[split - 1]) < budgets.recentBudget) {
      recentCost += cost(pending[--split]);
    }
    split = Math.max(1, Math.min(split, pending.length - 2));
    // Compact complete turns so an answer cannot outlive its source user row.
    if (split < pending.length && pending[split].role !== "user") split++;
    let batch = pending.slice(0, split);
    while (batch.length > 2 && cost(batch) > budgets.summaryBatchBudget) batch.splice(-2);
    ensureActive();
    sourceFingerprint = createHash("sha256").update(JSON.stringify({ owner: initial.owner, notes,
      batch: batch.map(row => [row.ref, row.text]) })).digest("hex");
    const failure = failedSources.get(key);
    if (failure?.source === sourceFingerprint && retryNow() < failure.retryAt) {
      compactionError = failure.error;
      storageError = failure.storageError;
      break;
    }
    // Short request-local source aliases avoid asking an LLM to reproduce UUIDs.
    // Restore the real IDs before validating or persisting anything.
    const pool = [...new Set([...notes.flatMap(note => note.evidence.map(item => item.ref)), ...batch.map(row => row.ref)])];
    const aliases = new Map(pool.map((id, i) => [id, "s" + i]));
    const originals = new Map(pool.map((id, i) => ["s" + i, id]));
    if (persistent) factStamp ??= contextFactStamp(userData, roleId);
    const result = await generate({ messages: [
      { role: "system", content: config.loadText("chat-context-summary.md", { max_notes: budgets.maxNotes }) },
      { role: "user", content: JSON.stringify({
        notes: notes.map(note => ({ ...note, evidence: note.evidence.map(item => ({ ...item, ref: aliases.get(item.ref) })) })),
        records: batch.map(row => ({ ...row, text: modelRowText(row), time: historyMinute(row), ref: aliases.get(row.ref),
          source_ref: undefined, message_id: undefined })),
      }) },
    ], temperature: 0, maxTokens: budgets.summaryMaxTokens, signal });
    ensureActive();
    let nextNotes;
    try {
      const candidate = JSON.parse(String(result.content || "").trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
      if (Array.isArray(candidate?.notes)) {
        for (const note of candidate.notes) {
          if (Array.isArray(note?.evidence)) for (const item of note.evidence) item.ref = originals.get(item.ref) || item.ref;
        }
      }
      nextNotes = validateNotes(candidate?.notes, rows, budgets.maxNotes);
    } catch (error) {
      throw Object.assign(new Error("Invalid model summary", { cause: error }), { code: "CONTEXT_SUMMARY_FORMAT" });
    }
    const live = snapshot();
    const liveRows = new Map(normalize(persistent ? live.rows : fallbackRows).map(row => [row.ref, row]));
    if (live.owner !== initial.owner || batch.some(row => liveRows.get(row.ref)?.text !== row.text)) {
      throw Object.assign(Error("Context sources changed"), { name: "AbortError" });
    }
    const nextCovered = new Set([...covered, ...batch.map(row => row.ref)]);
    const next = { schema: SCHEMA, roleId, owner: initial.owner, notes: nextNotes, covered: [...nextCovered],
      updatedAt: new Date().toISOString() };
    ensureActive();
    if (persistent) {
      if (contextFactStamp(userData, roleId) !== factStamp) {
        throw Object.assign(Error("Context sources changed"), { name: "AbortError" });
      }
      try { durable.writeAtomic(contextFile(userData, roleId), JSON.stringify(next, null, 2)); }
      catch (error) { storageError = true; throw error; }
    } else transient.set(key, next);
    covered = nextCovered; notes = nextNotes; pending = pending.slice(batch.length); compacted++;
    failedSources.delete(key);
  } } catch (error) {
    if (error?.name === "AbortError") throw error;
    ensureActive();
    // A bad/failed derived summary never replaces the last checkpoint or
    // discards raw messages. The ordinary reply can still use intact sources.
    compactionError = error?.code || error?.name || "Error";
    if (sourceFingerprint) failedSources.set(key, { source: sourceFingerprint,
      retryAt: retryNow() + FAILURE_RETRY_MS, error: compactionError, storageError });
  }
  return { prompt: insertBlock(prompt, notes, current.now, timeline, activeRows(), tools), messages: makeMessages(), compacted,
    estimate: total(), covered: covered.size, compactionError, storageError };
}
function forgetTransient(userData, roleId) { transient.delete(userData + "\0" + roleId); }
function clearRoleContext(roleId, userData, { preserveCheckpoint = false } = {}) {
  if (userData) {
    const key = userData + "\0" + roleId;
    const owner = contextOwners.get(key) || { roleId, userData };
    owner.file ||= contextFile(userData, roleId);
    contextOwners.set(key, owner);
  }
  roleEpochs.set(roleId, (roleEpochs.get(roleId) || 0) + 1);
  for (const [key, owner] of contextOwners) {
    if (owner.roleId !== roleId) continue;
    backgroundJobs.get(key)?.controller.abort("session-cleared");
    backgroundJobs.delete(key); transient.delete(key); failedSources.delete(key);
    if (owner.file && !preserveCheckpoint) clearActiveContexts(owner.userData, roleId);
  }
}
function clearAllContexts() {
  for (const roleId of new Set([...roleEpochs.keys(), ...[...contextOwners.values()].map(owner => owner.roleId)])) clearRoleContext(roleId);
}
function warmContext(options) {
  const key = options.userData + "\0" + options.roleId;
  if (backgroundJobs.has(key)) return backgroundJobs.get(key).promise;
  const p = policy(), controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), p.backgroundTimeoutMs);
  const job = { controller };
  const check = () => {
    if (controller.signal.aborted) throw Object.assign(Error("Context warm cancelled"), { name: "AbortError" });
    options.ensureActive?.();
  };
  job.promise = prepareContext({ ...options, background: true, maxCompactions: 1,
    signal: controller.signal, ensureActive: check,
    current: { ...options.current, ref: "context-warm", text: "" },
    budgets: { ...p, inputBudget: Math.floor(p.inputBudget * p.warmThresholdRatio) } })
    .catch(error => ({ error: error.name })).finally(() => {
      clearTimeout(timer); if (backgroundJobs.get(key) === job) backgroundJobs.delete(key);
    });
  backgroundJobs.set(key, job);
  return job.promise;
}
module.exports = { prepareContext, warmContext, validateNotes, contextFile, renderRow, modelRowText, cost, forgetTransient,
  clearRoleContext, clearAllContexts, policy, archiveEvidence, dialogueRow };
