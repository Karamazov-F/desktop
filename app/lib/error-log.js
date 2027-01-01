"use strict";
// One bounded, rotating error log for every process. A record holds structure
// only: error type and code, the source module, whitelisted context tokens and
// stack frames. Free text (error messages, console strings and objects) is never
// written; a message is kept as its length and a short hash so repeats can still
// be told apart. Writing must never throw, recurse or flood the disk.
const nodeFs = require("node:fs");
const nodePath = require("node:path");
const crypto = require("node:crypto");

const LIMITS = Object.freeze({ fileBytes: 512 * 1024, keptFiles: 2, lineBytes: 8 * 1024, stackChars: 3000,
  stackLines: 12, repeatMs: 60_000, perMinute: 30, keys: 500, failurePauseMs: 60_000 });
const LEVELS = ["error", "warn", "info"];
const PROCESSES = ["main", "renderer"];
const CONTEXT_KEYS = ["channel", "page", "line", "column", "status", "provider", "protocol", "request", "stage", "bytes",
  "reason", "tools", "exitCode", "processType", "date", "cursor", "file", "kind", "dropped",
  "previousRoute", "ratio", "landingClear", "coveringWindows", "ignoredOwnWindows", "wallpaperSmoke", "elapsedMs"];
// Context strings are program tokens (channel names, enums, file names); anything else is dropped.
const CONTEXT_TOKEN = /^[A-Za-z0-9_.:@/+-]{1,120}$/;
// A V8 stack frame: "at name (location:line:col)", "at location:line:col" or a native/anonymous frame.
// Spaces and parentheses are valid in paths. A raw double quote belongs in neither
// a Windows path nor a file URL (where it is encoded as %22).
const FRAME_ABSOLUTE_PATH = String.raw`(?:file:\/\/\/(?:[A-Za-z]:)?|[A-Za-z]:[\\/])[^\r\n:"]+`;
const FRAME_LOC = String.raw`(?:(?:${FRAME_ABSOLUTE_PATH}|(?:node:)?[^\r\n():]+):\d+:\d+|native|<anonymous>)`;
const FRAME_BARE_LOC = String.raw`(?:${FRAME_ABSOLUTE_PATH}|(?:node:)?[^\s():]+):\d+:\d+`;
const FRAME_FN = String.raw`(?:async\s+)?(?:new\s+)?[A-Za-z0-9_.$<>\[\]/:-]+(?:\s+\[as\s+[A-Za-z0-9_.$<>\[\]]+\])?`;
const FRAME = new RegExp(`^\\s*at\\s+(?:${FRAME_FN}\\s+\\(${FRAME_LOC}\\)|(?:async\\s+)?${FRAME_BARE_LOC})$`);
const TYPE = /^[A-Za-z0-9_.:-]{1,121}$/;

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function pathPattern(dir) {
  if (typeof dir !== "string" || dir.length < 4) return null;
  const parts = dir.split(/[\\/]+/).filter(Boolean).map(escapeRegExp);
  return parts.length ? new RegExp(`(?:file:/{2,3})?${parts.join("[\\\\/]+")}`, "gi") : null;
}

/** Removes secrets, query strings and user-identifying paths (used on stack frames). */
function sanitizeText(value, { homeDir = "", appRoot = "" } = {}) {
  let text = String(value ?? "");
  const app = pathPattern(appRoot), home = pathPattern(homeDir);
  if (app) text = text.replace(app, "<app>");
  if (home) text = text.replace(home, "<home>");
  return text
    .replace(/\b(Bearer)\s+[^\s,;"'<>]+/gi, "$1 [redacted]")
    .replace(/((?:x-)?api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)(["']?\s*[=:]\s*["']?)(?!Bearer\b)[^\s,;"'&<>]+/gi, "$1$2[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|xai-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,}|AIza[A-Za-z0-9_-]{6,})/g, "[redacted]")
    // Zhipu-style "id.secret" keys: both halves go.
    .replace(/(?<![A-Za-z0-9_.-])[A-Za-z0-9]{20,}\.[A-Za-z0-9]{10,}(?![A-Za-z0-9_-])/g, "[redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, "$1[redacted]@")
    .replace(/\b((?:https?|wss?|ftp):\/\/[^\s?#"'<>]*)\?[^\s#"'<>]*/gi, "$1?[redacted]")
    .replace(/\b((?:https?|wss?|ftp):\/\/[^\s#"'<>]*)#[^\s"'<>]*/gi, "$1")
    .replace(/((?:file:\/{2,3})?[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)[^\\/\s"'<>:]+/gi, "$1<user>")
    .replace(/(\/(?:Users|home)\/)[^/\s"'<>:]+/g, "$1<user>")
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g, opaqueToken);
}

/** A long letter+digit run with no readable word (e.g. a model folder name) is treated as a secret. */
function opaqueToken(run) {
  if (!/[A-Za-z]/.test(run) || !/[0-9]/.test(run) || /(?:^|[-_])[A-Za-z]{5,}(?=[-_]|$)/.test(run)) return run;
  return "[redacted]";
}
function isErrorLike(item) {
  return item instanceof Error || Boolean(item && typeof item === "object" && typeof item.stack === "string" && typeof item.message === "string");
}
function clip(text, chars) { return text.length > chars ? text.slice(0, chars) + "…" : text; }
function shortName(value, fallback) {
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  return /^[A-Za-z0-9_.:-]{1,60}$/.test(text) ? text : fallback;
}
function typeOf(error) {
  const name = shortName(error?.name, "Error"), code = shortName(error?.code, "");
  return code ? `${name}:${code}` : name;
}

/**
 * The frame lines of a stack, never its header. The message is cut off first
 * when the stack still contains it; then only the trailing run of frame-shaped
 * lines is kept, so a multi-line message cannot pass as part of the stack.
 */
function stackFrames(stack, message = "") {
  if (typeof stack !== "string" || !stack) return [];
  let rest = stack;
  const at = message ? rest.indexOf(message) : -1;
  if (at >= 0) rest = rest.slice(at + message.length);
  const lines = rest.replace(/\s+$/, "").split("\n"), frames = [];
  for (let index = lines.length - 1; index >= 0 && FRAME.test(lines[index]); index--) frames.unshift(lines[index].replace(/\s+$/, ""));
  return frames;
}

function messageDigest(message, salt = "") {
  const text = String(message ?? "");
  if (!text) return {};
  const hash = crypto.createHash("sha256");
  if (salt) hash.update(salt).update("\0");
  hash.update(text);
  return { messageChars: text.length, messageHash: hash.digest("hex").slice(0, 8) };
}

/** Type, cause type, message length/hash and frames of anything thrown. Never the message text. */
function describeError(error, salt = "") {
  if (error && typeof error === "object") {
    const message = String(error.message ?? "");
    const described = { type: typeOf(error), ...messageDigest(message, salt), frames: stackFrames(error.stack, message) };
    if (error.cause && typeof error.cause === "object") described.cause = typeOf(error.cause);
    return described;
  }
  return { type: "Value", ...messageDigest(error, salt), frames: [] };
}

/** A console call keeps only its first Error's structure, or the call site when there is none. */
function describeConsoleArgs(args, site, salt = "") {
  const error = Array.isArray(args) ? args.find(isErrorLike) : null;
  if (error) return describeError(error, salt);
  // The first frame of `site` is the console wrapper itself.
  return { type: "Console", frames: stackFrames(site instanceof Error ? site.stack : site, site?.message).slice(1) };
}

function safeContext(context, sanitize = sanitizeText) {
  if (!context || typeof context !== "object") return undefined;
  const row = {};
  for (const key of CONTEXT_KEYS) {
    const value = context[key];
    if (typeof value === "number" && Number.isFinite(value)) row[key] = value;
    else if (typeof value === "boolean") row[key] = value;
    else if (typeof value === "string") {
      if (value === "[redacted]") row[key] = value;
      else if (CONTEXT_TOKEN.test(value)) {
        const cleaned = sanitize(value);
        row[key] = cleaned === value ? value : "[redacted]";
      }
    }
  }
  return Object.keys(row).length ? row : undefined;
}

function createErrorLog({ dir, fs = nodeFs, path = nodePath, now = Date.now, homeDir = "", appRoot = "",
  print = () => {}, limits = {}, salt } = {}) {
  const limit = { ...LIMITS, ...limits };
  const hashSalt = typeof salt === "string" && salt ? salt : crypto.randomBytes(16).toString("hex");
  const file = path.join(dir, "errors.log");
  const pending = path.join(dir, "errors.rotating.log");
  const rotated = index => path.join(dir, `errors.${index}.log`);
  const sanitize = text => sanitizeText(text, { homeDir, appRoot });
  const stackText = frames => clip(frames.slice(0, limit.stackLines).map(sanitize).join("\n"), limit.stackChars);
  const seen = new Map();
  // One thrown object is recorded once, even when it passes model -> IPC -> process hooks.
  const recorded = new WeakSet();
  let size = null, busy = false, pausedUntil = 0, minute = { start: 0, count: 0, dropped: 0 };

  function currentSize() {
    if (size === null) { try { size = fs.statSync(file).size; } catch (_) { size = 0; } }
    return size;
  }
  function exists(target) { try { fs.statSync(target); return true; } catch (_) { return false; } }
  // The full file moves aside first: when it is locked nothing older is touched.
  // A rotation interrupted after that step is finished by the next one.
  function rotate() {
    if (!exists(pending)) fs.renameSync(file, pending);
    for (let index = limit.keptFiles; index >= 2; index--) {
      try { fs.renameSync(rotated(index - 1), rotated(index)); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    }
    fs.renameSync(pending, rotated(1));
    size = null;
  }
  function write(entry) {
    let line = JSON.stringify(entry) + "\n";
    if (Buffer.byteLength(line) > limit.lineBytes) line = JSON.stringify({ ...entry, stack: undefined }) + "\n";
    const bytes = Buffer.byteLength(line);
    fs.mkdirSync(dir, { recursive: true });
    if (currentSize() > 0 && currentSize() + bytes > limit.fileBytes) rotate();
    fs.appendFileSync(file, line, "utf8");
    size = currentSize() + bytes;
  }
  function safeWrite(entry) {
    const at = now();
    if (at < pausedUntil) return false;
    try { write(entry); return true; }
    catch (error) {
      pausedUntil = at + limit.failurePauseMs;
      size = null;
      try { print("error log write failed", error?.code || error?.name || "Error"); } catch (_) { /* Never recurse. */ }
      return false;
    }
  }
  function admit(at) {
    if (at - minute.start >= 60_000) {
      const dropped = minute.dropped;
      minute = { start: at, count: 0, dropped: 0 };
      if (dropped) {
        minute.count++;
        safeWrite({ time: new Date(at).toISOString(), level: "warn", process: "main", source: "error-log",
          type: "RateLimited", context: { dropped } });
      }
    }
    if (minute.count >= limit.perMinute) { minute.dropped++; return false; }
    minute.count++;
    return true;
  }

  /** record({ level, process, source, error | console + site, context }) — never throws. */
  function record(input = {}) {
    if (busy) return false;
    busy = true;
    try {
      const thrown = input.console ? input.console.find(isErrorLike) : input.error;
      if (thrown && typeof thrown === "object") {
        if (recorded.has(thrown)) return false;
        recorded.add(thrown);
      }
      const at = now();
      const described = input.console ? describeConsoleArgs(input.console, input.site, hashSalt) : describeError(input.error, hashSalt);
      const entry = {
        time: new Date(at).toISOString(),
        level: LEVELS.includes(input.level) ? input.level : "error",
        process: PROCESSES.includes(input.process) ? input.process : "main",
        source: shortName(input.source, "unknown"),
        type: described.type,
      };
      if (described.cause) entry.cause = described.cause;
      if (described.messageChars) Object.assign(entry, { messageChars: described.messageChars, messageHash: described.messageHash });
      const stack = stackText(described.frames);
      if (stack) entry.stack = stack;
      const context = safeContext(input.context, sanitize);
      if (context) entry.context = context;
      // Informational decisions describe distinct events even when the outcome repeats.
      if (entry.level === "info") return admit(at) && safeWrite(entry);
      // Same message = same failure; a console line without one is told apart by its call site.
      const key = [entry.process, entry.source, entry.type, entry.messageHash || described.frames[0] || ""].join("|");
      const previous = seen.get(key);
      if (previous && at - previous.at < limit.repeatMs) { previous.repeated++; return false; }
      if (previous?.repeated) entry.repeated = previous.repeated;
      if (!admit(at)) return false;
      seen.delete(key);
      seen.set(key, { at, repeated: 0, entry });
      while (seen.size > limit.keys) seen.delete(seen.keys().next().value);
      return safeWrite(entry);
    } catch (_) {
      return false;
    } finally { busy = false; }
  }

  /** Writes pending repeat counts so an export or exit does not hide them. */
  function flush() {
    if (busy) return;
    busy = true;
    try {
      const at = now();
      for (const state of seen.values()) {
        if (!state.repeated) continue;
        if (safeWrite({ ...state.entry, time: new Date(at).toISOString(), repeated: state.repeated, summary: true })) {
          state.repeated = 0;
          state.at = at;
        }
      }
    } catch (_) { /* Flushing is best effort. */ } finally { busy = false; }
  }

  const fileNames = () => [...Array.from({ length: limit.keptFiles }, (_, i) => `errors.${limit.keptFiles - i}.log`),
    "errors.rotating.log", "errors.log"];
  /** Oldest to newest entries from all kept files, re-validated field by field. */
  function readEntries() {
    const entries = [], files = [];
    let skippedLines = 0;
    for (const name of fileNames()) {
      let text;
      try { text = fs.readFileSync(path.join(dir, name), "utf8"); } catch (_) { continue; }
      files.push(name);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch (_) { skippedLines++; continue; }
        const clean = cleanEntry(row);
        if (clean) entries.push(clean); else skippedLines++;
      }
    }
    return { entries, files, skippedLines };
  }
  // Rebuilds an entry from known fields only; free text from any older or edited line is dropped.
  function cleanEntry(row) {
    if (!row || typeof row !== "object" || typeof row.time !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(row.time)) return null;
    const entry = { time: row.time, level: LEVELS.includes(row.level) ? row.level : "error",
      process: PROCESSES.includes(row.process) ? row.process : "main", source: shortName(row.source, "unknown"),
      type: TYPE.test(String(row.type ?? "")) ? row.type : "Error" };
    if (TYPE.test(String(row.cause ?? ""))) entry.cause = row.cause;
    if (Number.isSafeInteger(row.messageChars) && row.messageChars > 0 && /^[0-9a-f]{8}$/.test(String(row.messageHash))) {
      Object.assign(entry, { messageChars: row.messageChars, messageHash: row.messageHash });
    }
    if (typeof row.stack === "string") {
      const stack = stackText(row.stack.split("\n").filter(line => FRAME.test(line)));
      if (stack) entry.stack = stack;
    }
    const context = safeContext(row.context, sanitize);
    if (context) entry.context = context;
    if (Number.isSafeInteger(row.repeated) && row.repeated > 0) entry.repeated = row.repeated;
    if (row.summary === true) entry.summary = true;
    return entry;
  }

  return { record, flush, readEntries, file, files: () => fileNames().map(name => path.join(dir, name)) };
}

let active = null, activePrint = null;
/** Installs the process-wide log; until then report() is a no-op (tests, workers). */
function configure(options) {
  active = options ? createErrorLog(options) : null;
  activePrint = options?.print || null;
  return active;
}
/**
 * Records an error with its module. `echo` also prints a developer console line,
 * never the log: an array is printed as given (also before the log is installed),
 * `true` prints the sanitized message once the log is installed. The print goes
 * around the console capture, so one failure stays one entry.
 */
function report(source, error, { level = "error", context, process: processType = "main", echo = false } = {}) {
  const recorded = active ? active.record({ level, process: processType, source, error, context }) : false;
  try {
    if (Array.isArray(echo)) (activePrint || console.warn)(...echo);
    else if (echo && activePrint) activePrint(`[${source}]`, sanitizeText(error?.message ?? error));
  } catch (_) { /* Console is optional. */ }
  return recorded;
}
/** Runs a handler; a sync throw or async rejection is recorded, then propagates unchanged. */
function logged(source, context, handler, args = []) {
  const note = error => { report(source, error, { context }); throw error; };
  let result;
  try { result = handler(...args); } catch (error) { note(error); }
  return result && typeof result.then === "function" ? result.then(value => value, note) : result;
}

module.exports = { LIMITS, sanitizeText, stackFrames, describeError, describeConsoleArgs, isErrorLike, createErrorLog,
  configure, report, logged, active: () => active };
