/**
 * Bounded diary reader pages for the Codex UI contract.
 * cursor is an opaque token bound to sender/role/epochs; no role_id/path from client.
 *
 * Production: pass `store` + `directory` (metadata only). Never pin full book text.
 * Test adapter: pass `entries` array (whole-book fixture only for unit tests).
 */
"use strict";

const crypto = require("crypto");

const MAX_PARAS = 24;
const MAX_CHARS = 20000;
const MAX_PARA_CHARS = 4000;

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(token) {
  try {
    const json = Buffer.from(String(token || ""), "base64url").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isNonNegInt(n) {
  return Number.isInteger(n) && n >= 0;
}

let _segmenter = null;
function graphemeSegmenter() {
  if (_segmenter) return _segmenter;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    _segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  }
  return _segmenter;
}

/** Split text into chunks of at most maxChars UTF-16 code units without
 *  breaking grapheme clusters (emoji ZWJ, combining marks, surrogate pairs).
 *  Cursor offsets remain UTF-16 indices into the original string.
 */
function splitByGraphemeBudget(text, maxChars) {
  const s = String(text || "");
  if (s.length <= maxChars) return s ? [s] : [];
  const seg = graphemeSegmenter();
  if (!seg) {
    // Extremely old runtimes: fall back to code-unit slices but never split a
    // surrogate pair in the middle.
    const out = [];
    let i = 0;
    while (i < s.length) {
      let end = Math.min(s.length, i + maxChars);
      if (end < s.length) {
        const code = s.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1; // keep high surrogate with low
      }
      if (end <= i) end = i + 1;
      out.push(s.slice(i, end));
      i = end;
    }
    return out;
  }
  const out = [];
  let buf = "";
  for (const { segment } of seg.segment(s)) {
    if (buf.length + segment.length > maxChars && buf.length > 0) {
      out.push(buf);
      buf = segment;
    } else {
      buf += segment;
    }
  }
  if (buf) out.push(buf);
  return out;
}

function flattenParagraphs(entry) {
  const paras = [];
  for (const p of entry.paragraphs || []) {
    const text = typeof p === "string" ? p : String(p?.text || "");
    if (!text) continue;
    if (text.length <= MAX_PARA_CHARS) paras.push(text);
    else paras.push(...splitByGraphemeBudget(text, MAX_PARA_CHARS));
  }
  return paras;
}

/** Main-process diagnostics for an entry the book silently skips. Never logs body text. */
function logDiaryReadSkip({ date, file, reason, cursor }) {
  require("./error-log").report("diary", { name: "DiaryEntrySkipped", message: String(reason || "unreadable") },
    { level: "warn", echo: true, context: { date, file, reason, cursor } });
}

function skipReason(error) {
  return String(error?.code || error?.name || "unreadable");
}

function createDiaryReaderSession({
  roleId,
  roleName,
  entries,
  store,
  directory,
  senderId,
  memoryEpoch,
  sessionEpoch,
  generationEpoch,
  windowEpoch,
  issuedId = null,
  revokeRevision = null,
  roleGeneration = null,
  onReadSkip = logDiaryReadSkip,
}) {
  const useStore = Boolean(store) && !entries;
  const byDate = (a, b) => String(a.event_date).localeCompare(String(b.event_date));
  // Index order is oldest -> newest; the book opens at the newest readable entry.
  const ordered = useStore ? [...(directory || [])].sort(byDate) : [...(entries || [])].sort(byDate);

  const tokenSecret = crypto.randomBytes(8).toString("hex");
  const readable = new Map();
  let closed = false;

  function entryCount() {
    return ordered.length;
  }

  function fetchEntry(entryIndex) {
    const row = ordered[entryIndex];
    if (!row) return null;
    return useStore ? store.getEntry(row.entry_id) : row;
  }

  /** Returns the entry or null; an unreadable entry is remembered and logged once. */
  function loadEntry(entryIndex) {
    if (readable.get(entryIndex) === false) return null;
    let entry = null, reason = "missing";
    try { entry = fetchEntry(entryIndex); }
    catch (error) { entry = null; reason = skipReason(error); }
    if (entry && typeof entry === "object" && entry.entry_id) {
      readable.set(entryIndex, true);
      return entry;
    }
    readable.set(entryIndex, false);
    try {
      onReadSkip({ date: ordered[entryIndex]?.event_date ?? null, file: useStore ? "diary.jsonl" : "fixture",
        reason, cursor: entryIndex });
    } catch { /* diagnostics must not break reading */ }
    return null;
  }

  function isReadable(entryIndex) {
    if (!readable.has(entryIndex)) loadEntry(entryIndex);
    return readable.get(entryIndex) === true;
  }

  /** Nearest readable entry index from `from` (inclusive) walking `dir`, or -1. */
  function nearestReadable(from, dir) {
    for (let i = from; i >= 0 && i < entryCount(); i += dir) if (isReadable(i)) return i;
    return -1;
  }

  function bind(extra) {
    return encodeCursor({
      v: 1,
      secret: tokenSecret,
      senderId,
      roleId,
      memoryEpoch,
      sessionEpoch,
      generationEpoch,
      windowEpoch,
      ...extra,
    });
  }

  function startCursor(entryIndex, dir) {
    return entryIndex < 0 ? null : bind({ entryIndex, paraIndex: 0, charOffset: 0, dir });
  }

  function assertCursor(token) {
    if (closed) {
      const err = new Error("diary reader closed");
      err.code = "DIARY_CLOSED";
      throw err;
    }
    const cur = decodeCursor(token);
    if (!cur || cur.secret !== tokenSecret) {
      const err = new Error("invalid diary cursor");
      err.code = "DIARY_CURSOR";
      throw err;
    }
    if (cur.senderId !== senderId || cur.roleId !== roleId) {
      const err = new Error("diary cursor sender/role mismatch");
      err.code = "DIARY_CURSOR";
      throw err;
    }
    if (
      cur.memoryEpoch !== memoryEpoch ||
      cur.sessionEpoch !== sessionEpoch ||
      cur.generationEpoch !== generationEpoch ||
      cur.windowEpoch !== windowEpoch
    ) {
      const err = new Error("diary cursor epoch mismatch");
      err.code = "DIARY_EPOCH";
      throw err;
    }
    const { entryIndex, paraIndex, charOffset } = cur;
    if (!isNonNegInt(entryIndex) || !isNonNegInt(paraIndex) || !isNonNegInt(charOffset) ||
        (cur.dir !== undefined && cur.dir !== 1 && cur.dir !== -1)) {
      const err = new Error("diary cursor fields must be non-negative integers");
      err.code = "DIARY_CURSOR";
      throw err;
    }
    if (entryIndex > entryCount()) {
      const err = new Error("diary cursor entryIndex out of range");
      err.code = "DIARY_CURSOR";
      throw err;
    }
    return cur;
  }

  /**
   * One date/entry per batch. At most MAX_PARAS segments / MAX_CHARS chars.
   * Same cursor always yields the same page (stable).
   * continued=true: nextCursor resumes the same entry. Otherwise nextCursor is the
   * next newer readable entry. prevCursor is always the next older readable entry.
   */
  function sliceFrom(entryIndex, paraIndex, charOffset) {
    const entry = entryIndex < entryCount() ? loadEntry(entryIndex) : null;
    if (!entry) return null;
    const paras = flattenParagraphs(entry);
    const chunks = [];
    let chars = 0;
    let pi = paraIndex;
    let co = charOffset;
    let splitMid = false;
    while (pi < paras.length && chunks.length < MAX_PARAS && chars < MAX_CHARS) {
      const full = paras[pi];
      const slice = full.slice(co);
      const room = MAX_CHARS - chars;
      const take = slice.slice(0, room);
      if (take) {
        chunks.push(take);
        chars += take.length;
      }
      if (co + take.length < full.length) {
        splitMid = true;
        co = co + take.length;
        break;
      }
      co = 0;
      pi += 1;
    }
    const continued = splitMid || pi < paras.length;
    const nextCursor = continued
      ? bind({ entryIndex, paraIndex: pi, charOffset: splitMid ? co : 0 })
      : startCursor(nearestReadable(entryIndex + 1, 1), 1);
    return {
      entry: {
        entry_id: entry.entry_id,
        event_date: entry.event_date,
        title: entry.title || "",
        paragraphs: chunks,
        signature: entry.signature || "",
      },
      continued,
      // The first chunk continues a paragraph the previous batch split mid-way.
      resumesParagraph: charOffset > 0,
      nextCursor,
      prevCursor: startCursor(nearestReadable(entryIndex - 1, -1), -1),
    };
  }

  function bootstrap() {
    const role = { id: roleId, name: roleName || roleId };
    const newest = nearestReadable(entryCount() - 1, -1);
    const page = newest < 0 ? null : sliceFrom(newest, 0, 0);
    if (!page) return { ok: true, role, empty: true, entry: null, continued: false, nextCursor: null, prevCursor: null };
    return { ok: true, role, ...page };
  }

  function readPages(cursor) {
    const cur = assertCursor(cursor);
    let index = cur.entryIndex;
    // A start cursor whose entry became unreadable moves on in the reading direction.
    if (cur.paraIndex === 0 && cur.charOffset === 0 && cur.dir && !isReadable(index)) {
      index = nearestReadable(index + cur.dir, cur.dir);
    }
    const page = index < 0 ? null : sliceFrom(index, cur.paraIndex, cur.charOffset);
    if (!page) return { ok: true, entry: null, continued: false, nextCursor: null, prevCursor: null };
    return { ok: true, ...page };
  }

  function close() {
    closed = true;
  }

  return {
    bootstrap,
    readPages,
    close,
  };
}

module.exports = {
  createDiaryReaderSession,
  logDiaryReadSkip,
  encodeCursor,
  decodeCursor,
  flattenParagraphs,
  splitByGraphemeBudget,
  MAX_PARAS,
  MAX_CHARS,
  MAX_PARA_CHARS,
};
