/**
 * Per-role private diary: diary.jsonl body + rebuildable index + state.json.
 * Production paths never load the whole book into an array.
 * Prefer node:sqlite (Electron 44 / Node 24); else a bounded metadata+tokens
 * JSON index. Never silently fall back to a full-book read.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ensureDir } = require("./paths");
const durable = require("./durable-json");
const { t } = require("./i18n");
const { asSourceRefs } = require("./diary-source-refs");

const SEARCH_HIT_LIMIT = 5;
const SEARCH_CHAR_CAP = 6000;
const SNIPPET_RADIUS = 80;
// Unversioned indexes may stop at damaged rows. Version 1 skips string source refs.
const INDEX_VERSION = 2;

function trySqlite() {
  try {
    // eslint-disable-next-line import/no-unresolved
    const mod = require("node:sqlite");
    if (mod && mod.DatabaseSync) return mod;
  } catch (_) {
    /* unavailable on older system Node */
  }
  return null;
}

function roleDiaryDir(userData, roleId) {
  return path.join(userData, "diaries", String(roleId || "unknown"));
}

function pathsFor(userData, roleId) {
  const dir = roleDiaryDir(userData, roleId);
  return {
    dir,
    body: path.join(dir, "diary.jsonl"),
    state: path.join(dir, "state.json"),
    indexDb: path.join(dir, "index.sqlite"),
    indexJson: path.join(dir, "index.json"),
  };
}

function resumePendingRevokes(userData) {
  if (typeof userData !== "string" || !path.isAbsolute(userData)) return;
  let roles;
  try {
    roles = fs.readdirSync(path.join(userData, "diaries"), { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") require("./settings").reportDataRecovery(t("diary.storage.revoke_recovery_failed"));
    return;
  }
  for (const role of roles) {
    if (!role.isDirectory() || !/^[a-zA-Z0-9_-]{1,80}$/.test(role.name)) continue;
    const file = pathsFor(userData, role.name).state;
    try {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      if (state?.revokePending === true && isValidIssuedId(state.issuedId)) createDiaryStore(userData, role.name);
    } catch (error) {
      if (!(error instanceof SyntaxError)) require("./settings").reportDataRecovery(t("diary.storage.revoke_recovery_failed"));
    }
  }
}

function emptyState() {
  return {
    archived: {}, // event_date -> { entry_id|null, source_version, written_at, empty? }
    checkpoints: {},
    issuedId: null,
    roleGeneration: null,
    memoryRev: null,
    revokeRevision: null,
    blocked_source_refs: [], // [{id, version?}] — never forgotten query/fact full text
    updatedAt: null,
    readBlocked: false,
  };
}

function normalizeBlockedRefMeta(ref) {
  if (ref == null) return null;
  if (typeof ref === "string") {
    const id = ref.trim();
    return id ? { id } : null;
  }
  if (typeof ref === "object" && !Array.isArray(ref)) {
    const id = String(ref.id || ref.source_ref || ref.message_id || "").trim();
    if (!id) return null;
    if (ref.version != null && String(ref.version).trim()) {
      return { id, version: String(ref.version).trim() };
    }
    if (ref.source_version != null && String(ref.source_version).trim()) {
      return { id, version: String(ref.source_version).trim() };
    }
    return { id };
  }
  return null;
}

/** Persist only source ids + optional version metadata — never body/query text. */
function mergeBlockedSourceRefs(existing, incoming) {
  const map = new Map();
  for (const raw of [...(existing || []), ...(incoming || [])]) {
    const n = normalizeBlockedRefMeta(raw);
    if (!n) continue;
    const prev = map.get(n.id);
    if (!prev) {
      map.set(n.id, n.version ? { id: n.id, version: n.version } : { id: n.id });
      continue;
    }
    // Once blocked without version, stays all-versions; else keep first version tag.
    if (!prev.version) continue;
    if (!n.version) map.set(n.id, { id: n.id });
  }
  return [...map.values()];
}

function entryHitsBlockedRefs(entry, blockedIds) {
  if (!blockedIds || !blockedIds.size) return false;
  if (asSourceRefs(entry.source_refs).some((r) => blockedIds.has(String(r)))) return true;
  return (entry.paragraphs || []).some(
    (para) => asSourceRefs(para?.source_refs).some((r) => blockedIds.has(String(r)))
  );
}

function normalizeParagraphRefs(paragraphs) {
  return (paragraphs || []).map(para => typeof para?.source_refs === "string"
    ? { ...para, source_refs: asSourceRefs(para.source_refs) } : para);
}

function mintIssuedId() {
  return crypto.randomBytes(16).toString("hex");
}

function isValidIssuedId(value) {
  return typeof value === "string" && /^[a-f0-9]{16,}$/i.test(value);
}

function isValidIssuedGen(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 && Math.floor(n) === n;
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  durable.writeAtomic(file, JSON.stringify(value, null, 2), { sync: true });
}

function appendJsonlLine(file, obj, needsSeparator) {
  ensureDir(path.dirname(file));
  const line = JSON.stringify(obj) + "\n";
  const fd = fs.openSync(file, "a");
  try {
    fs.writeFileSync(fd, needsSeparator ? "\n" + line : line, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return Buffer.byteLength(line, "utf8");
}

function chineseTokens(text) {
  const s = String(text || "").toLowerCase();
  const tokens = new Set();
  for (const m of s.matchAll(/[a-z0-9_]{2,}|[\u4e00-\u9fff]{1,}/g)) {
    const t = m[0];
    tokens.add(t);
    if (/^[\u4e00-\u9fff]+$/.test(t)) {
      for (let i = 0; i < t.length - 1; i += 1) tokens.add(t.slice(i, i + 2));
    }
  }
  return [...tokens];
}

/** Space-separated bigrams so FTS unicode61 can match 2-char CJK queries. */
function ftsSearchBlob(title, recall, body) {
  const raw = `${title || ""} ${recall || ""} ${body || ""}`;
  const toks = chineseTokens(raw);
  return `${raw}\n${toks.join(" ")}`;
}

function entryBodyText(entry) {
  return (entry.paragraphs || [])
    .map((p) => (typeof p === "string" ? p : p?.text || ""))
    .join("\n");
}

function entryRecallText(entry) {
  return Array.isArray(entry.recall_terms) ? entry.recall_terms.join(" ") : "";
}

function validBodyRow(row) {
  const optionalRefs = refs => refs == null || typeof refs === "string" || Array.isArray(refs);
  return typeof row?.entry_id === "string" && !!row.entry_id.trim() &&
    (row.status === "tombstone" || (
      typeof row.event_date === "string" && !!row.event_date.trim() &&
      typeof row.source_version === "string" && !!row.source_version.trim() &&
      (row.title == null || typeof row.title === "string") &&
      optionalRefs(row.source_refs) &&
      (row.paragraphs == null || (Array.isArray(row.paragraphs) && row.paragraphs.every(
        para => typeof para === "string" || (para && typeof para === "object" && optionalRefs(para.source_refs))
      )))
    ));
}

/** Stream valid rows with their original byte ranges, including after a damaged line. */
function streamBodyEntries(bodyFile, onRow, onInvalid = () => {}) {
  let count = 0;
  const result = durable.scanJsonl(bodyFile, (row, range, line) => {
    if (row.status !== "tombstone") {
      onRow(row, range, line);
      count += 1;
    }
  }, { validate: validBodyRow, onInvalid });
  return { count, ...result };
}
const MAX_BODY_READ_BYTES = 32 * 1024 * 1024;

function assertSafeRange(start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < 0) {
    const err = new Error("diary body range invalid");
    err.code = "DIARY_RANGE";
    throw err;
  }
  if (end < start) {
    const err = new Error("diary body range inverted");
    err.code = "DIARY_RANGE";
    throw err;
  }
  const len = end - start;
  if (len > MAX_BODY_READ_BYTES) {
    const err = new Error("diary body range too large to read");
    err.code = "DIARY_RANGE_TOO_LARGE";
    err.byteLength = len;
    throw err;
  }
  return len;
}

function readBytes(file, start, end) {
  // Never use |0 — it truncates offsets above 2^31-1 to signed 32-bit.
  const len = assertSafeRange(start, end);
  if (len === 0) return "";
  if (!fs.existsSync(file)) return null;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
    } catch {
      return null;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function parseJsonlLine(text) {
  const trimmed = String(text || "").replace(/\n$/, "");
  if (!trimmed.trim()) return null;
  try {
    const row = JSON.parse(trimmed);
    return validBodyRow(row) && row.status !== "tombstone" ? row : null;
  } catch {
    return null;
  }
}

function snippetWithRange(hay, query, maxLen = 240) {
  const h = String(hay || "");
  const q = String(query || "").trim();
  let start = 0;
  if (q) {
    const idx = h.toLowerCase().indexOf(q.toLowerCase());
    if (idx >= 0) start = Math.max(0, idx - SNIPPET_RADIUS);
    else {
      const toks = chineseTokens(q);
      for (const t of toks) {
        const i = h.indexOf(t);
        if (i >= 0) {
          start = Math.max(0, i - SNIPPET_RADIUS);
          break;
        }
      }
    }
  }
  const slice = h.slice(start, start + maxLen);
  return {
    snippet: slice,
    snippet_start: start,
    snippet_end: start + slice.length,
  };
}

function openIndex(p, { create = true } = {}) {
  const sqlite = trySqlite();
  if (!sqlite) {
    if (!create && !fs.existsSync(p.indexJson)) {
      return { kind: "json", data: { entries: [] }, persist() {}, close() {} };
    }
    return {
      kind: "json",
      data: readJson(p.indexJson, { entries: [] }),
      persist() {
        writeJsonAtomic(p.indexJson, this.data);
      },
      close() {},
      capability: "bounded-json-metadata",
    };
  }
  if (create) ensureDir(p.dir);
  const db = new sqlite.DatabaseSync(p.indexDb);
  db.exec(`
    CREATE TABLE IF NOT EXISTS diary_entries (
      entry_id TEXT PRIMARY KEY,
      event_date TEXT NOT NULL,
      title TEXT,
      byte_start INTEGER NOT NULL,
      byte_end INTEGER NOT NULL,
      source_version TEXT,
      source_refs TEXT,
      recall TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS diary_fts USING fts5(
      entry_id UNINDEXED,
      event_date UNINDEXED,
      title,
      recall,
      search_blob,
      tokenize = 'unicode61'
    );
  `);
  return {
    kind: "sqlite",
    db,
    persist() {},
    close() {
      try {
        db.close();
      } catch (_) {
        /* ignore */
      }
    },
    capability: "sqlite",
  };
}

function clearSqliteTables(index) {
  index.db.exec("DELETE FROM diary_fts; DELETE FROM diary_entries;");
}

function upsertIndex(index, entry, byteRange) {
  if (
    !byteRange ||
    typeof byteRange.start !== "number" ||
    typeof byteRange.end !== "number" ||
    byteRange.start < 0 ||
    byteRange.end < byteRange.start
  ) {
    const err = new Error("diary index byteRange required");
    err.code = "DIARY_INDEX_RANGE";
    throw err;
  }
  const recall = entryRecallText(entry);
  const body = entryBodyText(entry);
  const title = entry.title || "";
  const refs = asSourceRefs(entry.source_refs);
  const searchBlob = ftsSearchBlob(title, recall, body);
  const tokens = chineseTokens(`${title} ${recall} ${body}`);

  if (index.kind === "json") {
    index.data.entries = (index.data.entries || []).filter(
      (e) => e.entry_id !== entry.entry_id
    );
    // Bounded metadata only — no full body text in the JSON index.
    index.data.entries.push({
      entry_id: entry.entry_id,
      event_date: entry.event_date,
      title,
      recall,
      tokens,
      byte_start: byteRange.start,
      byte_end: byteRange.end,
      source_version: entry.source_version || "",
      source_refs: refs,
    });
    return;
  }
  index.db.prepare("DELETE FROM diary_fts WHERE entry_id = ?").run(entry.entry_id);
  index.db.prepare("DELETE FROM diary_entries WHERE entry_id = ?").run(entry.entry_id);
  index.db
    .prepare(
      `INSERT INTO diary_entries(entry_id,event_date,title,byte_start,byte_end,source_version,source_refs,recall)
       VALUES (?,?,?,?,?,?,?,?)`
    )
    .run(
      entry.entry_id,
      entry.event_date,
      title,
      byteRange.start,
      byteRange.end,
      entry.source_version || "",
      JSON.stringify(refs),
      recall
    );
  index.db
    .prepare(
      `INSERT INTO diary_fts(entry_id,event_date,title,recall,search_blob) VALUES (?,?,?,?,?)`
    )
    .run(entry.entry_id, entry.event_date, title, recall, searchBlob);
}

function metaFromIndexRow(row) {
  return {
    entry_id: row.entry_id,
    event_date: row.event_date,
    title: row.title || "",
    byte_start: row.byte_start,
    byte_end: row.byte_end,
    source_version: row.source_version || "",
    source_refs: asSourceRefs(
      typeof row.source_refs === "string"
        ? JSON.parse(row.source_refs || "[]")
        : row.source_refs),
    recall: row.recall || "",
  };
}

function listJsonRows(index, { dateFrom, dateTo }) {
  let rows = index.data.entries || [];
  if (dateFrom) rows = rows.filter((e) => e.event_date >= dateFrom);
  if (dateTo) rows = rows.filter((e) => e.event_date <= dateTo);
  return rows.slice().sort((a, b) => String(a.event_date).localeCompare(String(b.event_date)));
}

function listMeta(index, { dateFrom, dateTo } = {}) {
  if (index.kind === "json") {
    return listJsonRows(index, { dateFrom, dateTo }).map((e) => ({
      entry_id: e.entry_id,
      event_date: e.event_date,
      title: e.title || "",
      byte_start: e.byte_start,
      byte_end: e.byte_end,
      source_version: e.source_version || "",
      source_refs: asSourceRefs(e.source_refs),
      recall: e.recall || "",
    }));
  }
  return index.db
    .prepare(
      `SELECT entry_id, event_date, title, byte_start, byte_end, source_version, source_refs, recall
       FROM diary_entries
       WHERE (? IS NULL OR event_date >= ?)
         AND (? IS NULL OR event_date <= ?)
       ORDER BY event_date ASC`
    )
    .all(dateFrom || null, dateFrom || null, dateTo || null, dateTo || null)
    .map(metaFromIndexRow);
}

function findMetaById(index, entryId) {
  if (index.kind === "json") {
    return (index.data.entries || []).find((e) => e.entry_id === entryId) || null;
  }
  const row = index.db
    .prepare(
      `SELECT entry_id, event_date, title, byte_start, byte_end, source_version, source_refs, recall
       FROM diary_entries WHERE entry_id = ?`
    )
    .get(entryId);
  return row ? metaFromIndexRow(row) : null;
}

function findMetaByDateVersion(index, eventDate, sourceVersion) {
  if (index.kind === "json") {
    return (
      (index.data.entries || []).find(
        (e) => e.event_date === eventDate && e.source_version === sourceVersion
      ) || null
    );
  }
  const row = index.db
    .prepare(
      `SELECT entry_id, event_date, title, byte_start, byte_end, source_version, source_refs, recall
       FROM diary_entries WHERE event_date = ? AND source_version = ? LIMIT 1`
    )
    .get(eventDate, sourceVersion);
  return row ? metaFromIndexRow(row) : null;
}

function searchIndex(index, query, { limit = SEARCH_HIT_LIMIT, dateFrom, dateTo, readEntry } = {}) {
  const q = String(query || "").trim();
  const max = Math.max(1, Math.min(SEARCH_HIT_LIMIT, Number(limit) || SEARCH_HIT_LIMIT));
  const qTokens = chineseTokens(q);

  function scoreAndSnippet(meta, bodyText) {
    const hay = `${meta.title || ""}\n${meta.recall || ""}\n${bodyText || ""}`;
    let score = 0;
    for (const t of qTokens) {
      if (hay.includes(t) || (meta.title || "").includes(t)) score += t.length >= 2 ? 2 : 1;
    }
    if (q && hay.includes(q)) score += 3;
    const sn = snippetWithRange(bodyText || meta.title || "", q || qTokens[0] || "");
    return { score, ...sn };
  }

  if (index.kind === "json") {
    // Bounded path: match on stored tokens/title only; pull snippet via byte-range read.
    const rows = listJsonRows(index, { dateFrom, dateTo });
    const scored = [];
    let chars = 0;
    for (const meta of rows) {
      const tokenHit =
        !q ||
        qTokens.some((t) => (meta.tokens || []).includes(t) || (meta.title || "").includes(t)) ||
        (meta.title || "").includes(q);
      if (q && !tokenHit) continue;
      const parsed = readEntry(meta);
      if (!parsed) continue;
      const bodyText = entryBodyText(parsed);
      const { score, snippet, snippet_start, snippet_end } = scoreAndSnippet(meta, bodyText);
      if (q && score <= 0) continue;
      const room = SEARCH_CHAR_CAP - chars;
      if (room <= 0) break;
      const snip = String(snippet || "").slice(0, room);
      chars += snip.length;
      scored.push({
        entry_id: meta.entry_id,
        event_date: meta.event_date,
        title: meta.title,
        snippet: snip,
        snippet_start,
        snippet_end: snippet_start + snip.length,
        source_version: meta.source_version,
        score,
      });
      if (scored.length >= max) break;
    }
    scored.sort(
      (a, b) => b.score - a.score || String(b.event_date).localeCompare(String(a.event_date))
    );
    return scored.slice(0, max).map(({ score: _s, ...rest }) => rest);
  }

  // sqlite: FTS with bigram blob, then token fallback — never a full-book file read.
  let rows = [];
  if (q) {
    try {
      const ftsQuery = qTokens
        .filter((t) => t.length >= 1)
        .map((t) => `"${String(t).replace(/"/g, '""')}"`)
        .join(" OR ");
      if (ftsQuery) {
        const params = [ftsQuery];
        let dateSql = "";
        if (dateFrom) {
          dateSql += " AND e.event_date >= ?";
          params.push(dateFrom);
        }
        if (dateTo) {
          dateSql += " AND e.event_date <= ?";
          params.push(dateTo);
        }
        params.push(max);
        rows = index.db
          .prepare(
            `SELECT e.entry_id, e.event_date, e.title, e.byte_start, e.byte_end, e.source_version, e.recall
             FROM diary_fts f
             JOIN diary_entries e ON e.entry_id = f.entry_id
             WHERE diary_fts MATCH ?${dateSql}
             LIMIT ?`
          )
          .all(...params);
      }
    } catch {
      rows = [];
    }
  }
  if (!rows.length) {
    rows = listMeta(index, { dateFrom, dateTo });
    if (q) {
      rows = rows.filter((e) => {
        // Prefer token/title hit without body; if needed read one entry range.
        if (qTokens.some((t) => (e.title || "").includes(t) || (e.recall || "").includes(t))) {
          return true;
        }
        if ((e.title || "").includes(q)) return true;
        const parsed = readEntry(e);
        if (!parsed) return false;
        const hay = `${e.title}\n${entryBodyText(parsed)}\n${e.recall || ""}`;
        return qTokens.some((t) => hay.includes(t)) || hay.includes(q);
      });
    }
  }

  const out = [];
  let chars = 0;
  for (const row of rows.slice(0, max * 3)) {
    const meta = metaFromIndexRow(row);
    const parsed = readEntry(meta);
    if (!parsed) continue;
    const bodyText = entryBodyText(parsed);
    const { snippet, snippet_start, snippet_end } = scoreAndSnippet(meta, bodyText);
    const room = SEARCH_CHAR_CAP - chars;
    if (room <= 0) break;
    const snip = String(snippet || "").slice(0, room);
    chars += snip.length;
    out.push({
      entry_id: meta.entry_id,
      event_date: meta.event_date,
      title: meta.title,
      snippet: snip,
      snippet_start,
      snippet_end: snippet_start + snip.length,
      source_version: meta.source_version,
    });
    if (out.length >= max) break;
  }
  return out;
}

function unlinkOrThrow(file) {
  if (!fs.existsSync(file)) return;
  fs.unlinkSync(file);
}

function createDiaryStore(userData, roleId) {
  const p = pathsFor(userData, roleId);
  ensureDir(p.dir);
  let state = loadOrInitState();
  let verifiedBodyStamp = null;
  let bodyNeedsSeparator = false;

  function bodyStamp() {
    if (!fs.existsSync(p.body)) return "missing";
    const stat = fs.statSync(p.body, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  }

  function unverifiableState(partial = {}) {
    return {
      archived:
        partial.archived && typeof partial.archived === "object" && !Array.isArray(partial.archived)
          ? { ...partial.archived }
          : {},
      checkpoints:
        partial.checkpoints &&
        typeof partial.checkpoints === "object" &&
        !Array.isArray(partial.checkpoints)
          ? { ...partial.checkpoints }
          : {},
      issuedId: null,
      roleGeneration: null,
      memoryRev: null,
      revokeRevision: null,
      blocked_source_refs: Array.isArray(partial.blocked_source_refs)
        ? mergeBlockedSourceRefs(partial.blocked_source_refs, [])
        : [],
      updatedAt: partial.updatedAt || null,
      readBlocked: partial.readBlocked === true || partial.revokePending === true,
      revokePending: partial.revokePending === true,
      _unverifiable: true,
    };
  }

  /**
   * First-time (no state.json): persist a fresh non-reusable issuedId + gens.
   * Existing file missing/invalid identity fields: fail closed (null) — never default 1/1.
   * Legacy format without issuedId: fail closed so prior jobs cannot match defaults.
   */
  function loadOrInitState() {
    if (!fs.existsSync(p.state)) {
      const fresh = {
        archived: {},
        checkpoints: {},
        issuedId: mintIssuedId(),
        roleGeneration: 1,
        memoryRev: 1,
        revokeRevision: 1,
        blocked_source_refs: [],
        updatedAt: new Date().toISOString(),
        readBlocked: false,
      };
      writeJsonAtomic(p.state, fresh);
      return fresh;
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(p.state, "utf8"));
    } catch {
      return unverifiableState();
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return unverifiableState();
    }
    const archived =
      raw.archived && typeof raw.archived === "object" && !Array.isArray(raw.archived)
        ? { ...raw.archived }
        : {};
    const checkpoints =
      raw.checkpoints && typeof raw.checkpoints === "object" && !Array.isArray(raw.checkpoints)
        ? { ...raw.checkpoints }
        : {};
    const blocked_source_refs = mergeBlockedSourceRefs(raw.blocked_source_refs, []);
    const revokeRevision = isValidIssuedGen(raw.revokeRevision)
      ? Math.floor(Number(raw.revokeRevision))
      : null;

    // Missing issuedId with valid positive gens -> fail-closed load (explicit upgradeLegacyIdentity).
    if (
      !isValidIssuedId(raw.issuedId) ||
      !isValidIssuedGen(raw.roleGeneration) ||
      !isValidIssuedGen(raw.memoryRev)
    ) {
      return unverifiableState({
        archived,
        checkpoints,
        blocked_source_refs,
        updatedAt: raw.updatedAt || null,
        readBlocked: raw.readBlocked,
        revokePending: raw.revokePending,
      });
    }
    return {
      archived,
      checkpoints,
      issuedId: String(raw.issuedId),
      roleGeneration: Math.floor(Number(raw.roleGeneration)),
      memoryRev: Math.floor(Number(raw.memoryRev)),
      revokeRevision: revokeRevision != null ? revokeRevision : 1,
      blocked_source_refs,
      updatedAt: raw.updatedAt || null,
      readBlocked: raw.readBlocked === true || raw.revokePending === true,
      revokePending: raw.revokePending === true,
    };
  }

  function reloadStateFromDisk() {
    state = loadOrInitState();
    return state;
  }

  function saveState() {
    if (state._unverifiable) {
      const err = new Error("diary identity unverifiable; refuse to persist");
      err.code = "DIARY_IDENTITY_UNVERIFIABLE";
      throw err;
    }
    if (
      !isValidIssuedId(state.issuedId) ||
      !isValidIssuedGen(state.roleGeneration) ||
      !isValidIssuedGen(state.memoryRev)
    ) {
      const err = new Error("diary identity incomplete; refuse to persist");
      err.code = "DIARY_IDENTITY_UNVERIFIABLE";
      throw err;
    }
    state.updatedAt = new Date().toISOString();
    writeJsonAtomic(p.state, {
      archived: state.archived || {},
      checkpoints: state.checkpoints || {},
      issuedId: state.issuedId,
      roleGeneration: state.roleGeneration,
      memoryRev: state.memoryRev,
      revokeRevision: isValidIssuedGen(state.revokeRevision) ? state.revokeRevision : 1,
      blocked_source_refs: mergeBlockedSourceRefs(state.blocked_source_refs, []),
      updatedAt: state.updatedAt,
      readBlocked: state.readBlocked === true,
      ...(state.revokePending && { revokePending: true }),
    });
  }

  function assertReadable() {
    reloadStateFromDisk();
    if (state.readBlocked) {
      const err = new Error("diary reads blocked pending storage recovery");
      err.code = "DIARY_READ_BLOCKED";
      throw err;
    }
  }

  function assertIdentityWritable() {
    reloadStateFromDisk();
    if (
      state._unverifiable ||
      !isValidIssuedId(state.issuedId) ||
      !isValidIssuedGen(state.roleGeneration) ||
      !isValidIssuedGen(state.memoryRev)
    ) {
      const err = new Error("diary identity unverifiable");
      err.code = "DIARY_IDENTITY_UNVERIFIABLE";
      throw err;
    }
  }

  function ensureIndex() {
    assertReadable();
    const indexPath = trySqlite() ? p.indexDb : p.indexJson;
    if (fs.existsSync(indexPath)) {
      const index = openIndex(p);
      try {
        const version = index.kind === "sqlite"
          ? index.db.prepare("PRAGMA user_version").get().user_version
          : index.data.version;
        if (version === INDEX_VERSION &&
            (listMeta(index).length || !fs.existsSync(p.body) || fs.statSync(p.body).size === 0)) return;
      } finally {
        index.close();
      }
    }
    rebuildIndexFromBody();
  }

  function rebuildIndex() {
    assertReadable();
    rebuildIndexFromBody();
  }

  function rebuildIndexFromBody({ revoke = false } = {}) {
    // Safe swap: build into temp then replace, so a crash mid-rebuild keeps old index.
    const sqlite = trySqlite();
    if (sqlite) {
      ensureDir(p.dir);
      durable.withAtomicTemporaryDirectory(`${p.indexDb}.rebuild-`, directory => {
        const tmpDb = path.join(directory, path.basename(p.indexDb));
        const tmpPaths = { ...p, dir: directory, indexDb: tmpDb };
        const index = openIndex(tmpPaths);
        try {
          clearSqliteTables(index);
          streamBodyEntries(p.body, (entry, range) => {
            upsertIndex(index, entry, range);
          });
          index.db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
        } finally {
          index.close();
        }
        // Replace old DB (+ sidecars)
        for (const side of ["-wal", "-shm"]) {
          const old = p.indexDb + side;
          if (fs.existsSync(old)) {
            try {
              unlinkOrThrow(old);
            } catch (err) {
              if (revoke) throw err;
              /* best-effort before rename */
            }
          }
        }
        fs.renameSync(tmpDb, p.indexDb);
        if (fs.existsSync(p.indexJson)) {
          try {
            unlinkOrThrow(p.indexJson);
          } catch (err) {
            if (revoke) throw err;
            /* optional */
          }
        }
      });
      return;
    }
    // Bounded JSON metadata index (no full bodies).
    const index = openIndex(p);
    try {
      index.data = { entries: [], version: INDEX_VERSION };
      streamBodyEntries(p.body, (entry, range) => {
        upsertIndex(index, entry, range);
      });
      index.persist();
    } finally {
      index.close();
    }
    if (revoke) {
      for (const suffix of ["", "-wal", "-shm"]) unlinkOrThrow(p.indexDb + suffix);
    }
  }

  function rewriteBody(keep, blockedIds, revokeBackup) {
    const canIsolate = (raw, parsed) => {
      const text = raw.toString("utf8");
      const decoded = parsed === undefined ? "" : JSON.stringify(parsed);
      for (const id of blockedIds) {
        if (text.includes(id) || decoded.includes(id)) return false;
      }
      return true;
    };
    let backup = revokeBackup && fs.existsSync(revokeBackup) ? revokeBackup : null;
    let damaged;
    durable.writeAtomicWith(p.body, fd => {
      let needsBackup = false;
      const scanned = streamBodyEntries(p.body, (entry, range, raw) => {
        if (!keep(entry)) return;
        fs.writeFileSync(fd, raw);
        if (raw.at(-1) !== 0x0a) fs.writeFileSync(fd, "\n");
      }, (raw, parsed) => { needsBackup ||= canIsolate(raw, parsed); });
      damaged = scanned.badTail;
      // A resumed revoke can reuse the completed isolation file for its issuedId.
      if (needsBackup && !backup) {
        backup = revokeBackup || durable.backupPath(p.body);
        durable.writeAtomicWith(backup, backupFd => {
          streamBodyEntries(p.body, () => {}, (raw, parsed) => {
            if (canIsolate(raw, parsed)) fs.writeFileSync(backupFd, raw);
          });
          fs.fsyncSync(backupFd);
        });
      }
      fs.fsyncSync(fd);
    });
    if (backup || damaged) {
      require("./settings").reportDataRecovery(backup
        ? t("diary.storage.repair_isolated", { backup })
        : t("diary.storage.repair_removed"));
    }
  }

  /** Directory listing from index metadata only — never full book bodies. */
  function listDirectory(opts) {
    ensureIndex();
    const index = openIndex(p);
    try {
      return listMeta(index, opts);
    } finally {
      index.close();
    }
  }

  /**
   * listEntries: production returns metadata directory (no paragraphs).
   * Kept for callers that only need count/ids/dates.
   */
  function listEntries(opts) {
    return listDirectory(opts);
  }

  function readWithIndex(read) {
    ensureIndex();
    let stale = false;
    function fromIndex() {
      const index = openIndex(p);
      try {
        return read(index, meta => {
          const row = parseJsonlLine(readBytes(p.body, meta.byte_start, meta.byte_end));
          if (row?.entry_id === meta.entry_id) return row;
          stale = true;
          return null;
        });
      } finally {
        index.close();
      }
    }
    const result = fromIndex();
    if (!stale) return result;
    rebuildIndexFromBody();
    return fromIndex();
  }

  function getEntry(entryId) {
    return readWithIndex((index, readEntry) => {
      const meta = findMetaById(index, entryId);
      const row = meta ? readEntry(meta) : null;
      if (!row) return null;
      return { ...row, source_refs: asSourceRefs(row.source_refs), paragraphs: normalizeParagraphRefs(row.paragraphs) };
    });
  }

  function findByDate(eventDate) {
    const metas = listDirectory().filter((e) => e.event_date === eventDate);
    return metas.map((m) => getEntry(m.entry_id)).filter(Boolean);
  }

  function saveCheckpoint(eventDate, sourceVersion, checkpoint) {
    assertReadable();
    assertIdentityWritable();
    if (!eventDate || !sourceVersion) {
      const err = new Error("checkpoint missing date/source_version");
      err.code = "DIARY_INVALID";
      throw err;
    }
    state.checkpoints[eventDate] = {
      source_version: sourceVersion,
      checkpoint: checkpoint || null,
      updated_at: new Date().toISOString(),
    };
    saveState();
    return { ok: true };
  }

  function loadCheckpoint(eventDate, sourceVersion) {
    reloadStateFromDisk();
    if (state.readBlocked) return null;
    const hit = state.checkpoints[eventDate];
    if (!hit) return null;
    if (sourceVersion && hit.source_version !== sourceVersion) return null;
    return hit.checkpoint || null;
  }

  function hasArchive(eventDate, sourceVersion) {
    const hit = state.archived[eventDate];
    return Boolean(hit && hit.source_version === sourceVersion);
  }

  function markArchiveOnly(eventDate, sourceVersion, opts = {}) {
    assertReadable();
    assertIdentityWritable();
    if (!eventDate || !sourceVersion) {
      const err = new Error("diary archive missing event_date/source_version");
      err.code = "DIARY_INVALID";
      throw err;
    }
    if (hasArchive(eventDate, sourceVersion)) {
      return {
        ok: true,
        deduped: true,
        empty: true,
        entry_id: state.archived[eventDate].entry_id,
      };
    }
    const writtenAt =
      typeof opts.written_at === "string" && opts.written_at
        ? opts.written_at
        : new Date().toISOString();
    state.archived[eventDate] = {
      entry_id: null,
      source_version: sourceVersion,
      written_at: writtenAt,
      empty: true,
    };
    saveState();
    return { ok: true, deduped: false, empty: true, entry_id: null };
  }

  function appendEntry(entry) {
    assertReadable();
    const blockedIds = new Set(state.blocked_source_refs.map(r => r.id));
    if (entryHitsBlockedRefs(entry, blockedIds)) {
      const err = new Error("appendEntry rejects blocked source_refs");
      err.code = "DIARY_SOURCE_BLOCKED";
      throw err;
    }
    assertIdentityWritable();
    const eventDate = entry.event_date;
    const sourceVersion = entry.source_version;
    if (!eventDate || !sourceVersion) {
      const err = new Error("diary entry missing event_date/source_version");
      err.code = "DIARY_INVALID";
      throw err;
    }
    // Verify the tail once per body stamp so a new record starts on its own line.
    if (durable.isWriteHeld(p.body)) throw new Error(t("diary.storage.restore_pending"));
    if (verifiedBodyStamp !== bodyStamp()) {
      const validIds = new Set();
      let lastStart = -1;
      const scanned = streamBodyEntries(p.body, (row, range) => {
        validIds.add(row.entry_id);
        lastStart = range.start;
      });
      bodyNeedsSeparator = scanned.unterminated && !scanned.badTail;
      if (scanned.badTail) {
        const preserveFullOriginal = lastStart < scanned.validBytes && !blockedIds.size;
        try {
          if (preserveFullOriginal) {
            const backup = durable.recoverPrefix(p.body, scanned.validBytes);
            require("./settings").reportDataRecovery(t("diary.storage.recovered", { backup }));
          } else {
            rewriteBody(() => true, blockedIds);
          }
        } catch (cause) {
          const key = preserveFullOriginal ? "diary.storage.recovery_failed" : "diary.storage.save_failed";
          require("./settings").reportDataRecovery(t(key));
          throw new Error(t("diary.storage.save_failed"), { cause });
        }
      }
      let staleArchive = false;
      for (const [date, archived] of Object.entries(state.archived)) {
        if (archived.entry_id && !validIds.has(archived.entry_id)) { delete state.archived[date]; staleArchive = true; }
      }
      if (scanned.badTail || staleArchive) {
        saveState();
        rebuildIndex();
      }
      verifiedBodyStamp = bodyStamp();
    }
    if (hasArchive(eventDate, sourceVersion)) {
      return { ok: true, deduped: true, entry_id: state.archived[eventDate].entry_id };
    }
    // Idempotent: crash after body write but before state → recover from index/body.
    ensureIndex();
    const indexProbe = openIndex(p);
    try {
      const existing = findMetaByDateVersion(indexProbe, eventDate, sourceVersion);
      if (existing) {
        state.archived[eventDate] = {
          entry_id: existing.entry_id,
          source_version: sourceVersion,
          written_at: new Date().toISOString(),
        };
        saveState();
        return { ok: true, deduped: true, entry_id: existing.entry_id };
      }
    } finally {
      indexProbe.close();
    }

    const entryId = entry.entry_id || `ent_${crypto.randomBytes(8).toString("hex")}`;
    const record = {
      entry_id: entryId,
      event_date: eventDate,
      written_at: entry.written_at || new Date().toISOString(),
      timezone: entry.timezone || null,
      title: entry.title || "",
      paragraphs: normalizeParagraphRefs(entry.paragraphs),
      recall_terms: entry.recall_terms || [],
      source_refs: asSourceRefs(entry.source_refs),
      source_version: sourceVersion,
      entry_revision: entry.entry_revision || 1,
      role_id: roleId,
      signature: entry.signature || "",
    };
    const before = (fs.existsSync(p.body) ? fs.statSync(p.body).size : 0) + Number(!!bodyNeedsSeparator);
    const written = appendJsonlLine(p.body, record, bodyNeedsSeparator);
    bodyNeedsSeparator = false;
    verifiedBodyStamp = bodyStamp();
    const after = before + written;
    const index = openIndex(p);
    try {
      upsertIndex(index, record, { start: before, end: after });
      index.persist();
    } finally {
      index.close();
    }
    state.archived[eventDate] = {
      entry_id: entryId,
      source_version: sourceVersion,
      written_at: record.written_at,
    };
    saveState();
    return { ok: true, deduped: false, entry_id: entryId, record };
  }

  function search(query, opts) {
    return readWithIndex((index, readEntry) => searchIndex(index, query, { ...opts, readEntry }));
  }

  function clearAll() {
    // 1) Persist revoke first (new non-reusable issuedId + bumped gens) so late jobs cannot match.
    // Missing/corrupt prior identity still gets a fresh positive id — never reset to 0.
    reloadStateFromDisk();
    const prevGen = isValidIssuedGen(state.roleGeneration) ? state.roleGeneration : 0;
    const prevMem = isValidIssuedGen(state.memoryRev) ? state.memoryRev : 0;
    const prevRev = isValidIssuedGen(state.revokeRevision) ? state.revokeRevision : 0;
    const next = {
      archived: {},
      checkpoints: {},
      issuedId: mintIssuedId(),
      roleGeneration: prevGen + 1,
      memoryRev: prevMem + 1,
      revokeRevision: prevRev + 1,
      blocked_source_refs: state.blocked_source_refs,
      updatedAt: new Date().toISOString(),
      readBlocked: true,
    };
    try {
      writeJsonAtomic(p.state, next);
    } catch (err) {
      const fail = new Error(
        `diary clearAll revoke persist failed: ${err && err.message ? err.message : err}`
      );
      fail.code = "DIARY_CLEAR_FAILED";
      fail.cause = err;
      throw fail;
    }
    state = next;

    // 2) Delete body / sqlite / sidecars — failures must NOT report ok:true.
    // Issued identity has no body and must not reset to zero with business clear.
    const targets = [p.body, p.indexDb, p.indexJson, p.indexDb + "-wal", p.indexDb + "-shm"];
    const errors = [];
    for (const f of targets) {
      try {
        unlinkOrThrow(f);
      } catch (err) {
        errors.push({ file: f, code: err.code, message: err.message });
      }
    }
    if (errors.length) {
      const fail = new Error(
        `diary clearAll incomplete: ${errors.map((e) => e.file).join(", ")}`
      );
      fail.code = "DIARY_CLEAR_FAILED";
      fail.errors = errors;
      fail.result = {
        ok: false,
        roleGeneration: state.roleGeneration,
        issuedId: state.issuedId,
        errors,
      };
      throw fail;
    }
    writeJsonAtomic(p.state, { ...state, readBlocked: false });
    state.readBlocked = false;
    verifiedBodyStamp = null;
    return {
      ok: true,
      roleGeneration: state.roleGeneration,
      issuedId: state.issuedId,
      memoryRev: state.memoryRev,
      revokeRevision: state.revokeRevision,
    };
  }

  // Only the host that finished deleting the source chat may release this filter.
  function releaseBlockedSourcesAfterChatClear() {
    assertIdentityWritable();
    if (!state.blocked_source_refs.length) return;
    writeJsonAtomic(p.state, { ...state, blocked_source_refs: [] });
    state.blocked_source_refs = [];
  }

  /**
   * Trusted-host source-ref revoke closed loop.
   * Order: persist revoke revision + non-reusable issuedId + blocked_source_refs
   * (checkpoints cleared) -> stream-physically drop whole entries containing those refs
   * -> clear archive marks -> rebuild index. Never accumulates full kept[] book.
   * Failure => readBlocked (cross-instance), real error, temps cleaned; never "fully forgotten".
   */
  function revokeBySourceRefs(refs) {
    const incoming = mergeBlockedSourceRefs([], refs);
    if (!incoming.length) {
      const err = new Error("revokeSources requires a non-empty legal source_ref array");
      err.code = "DIARY_REVOKE_INVALID";
      throw err;
    }
    // Arbitrary paths rejected — only source id / optional version metadata.
    for (const r of incoming) {
      if (!r.id || /[\\/]/.test(r.id) || r.id.includes("..")) {
        const err = new Error("revokeSources rejects path-like source refs");
        err.code = "DIARY_REVOKE_INVALID";
        throw err;
      }
    }

    reloadStateFromDisk();
    if (state._unverifiable) {
      const err = new Error("diary identity unverifiable; upgradeLegacyIdentity before revoke");
      err.code = "DIARY_IDENTITY_UNVERIFIABLE";
      throw err;
    }
    if (
      !isValidIssuedId(state.issuedId) ||
      !isValidIssuedGen(state.roleGeneration) ||
      !isValidIssuedGen(state.memoryRev)
    ) {
      const err = new Error("diary identity incomplete; refuse revoke");
      err.code = "DIARY_IDENTITY_UNVERIFIABLE";
      throw err;
    }

    const prevGen = state.roleGeneration;
    const prevMem = state.memoryRev;
    const prevRev = isValidIssuedGen(state.revokeRevision) ? state.revokeRevision : 0;
    const nextBlocked = mergeBlockedSourceRefs(state.blocked_source_refs, incoming);
    // Persist the unreadable state before touching either body or index.
    const next = {
      archived:
        state.archived && typeof state.archived === "object" ? { ...state.archived } : {},
      checkpoints: {},
      issuedId: mintIssuedId(),
      roleGeneration: prevGen + 1,
      memoryRev: prevMem + 1,
      revokeRevision: prevRev + 1,
      blocked_source_refs: nextBlocked,
      updatedAt: new Date().toISOString(),
      readBlocked: true,
      revokePending: true,
    };
    try {
      writeJsonAtomic(p.state, next);
    } catch (err) {
      const fail = new Error(
        `diary revoke persist failed: ${err && err.message ? err.message : err}`
      );
      fail.code = "DIARY_REVOKE_FAILED";
      fail.cause = err;
      throw fail;
    }
    state = next;
    let removed;
    try {
      removed = finishPendingRevoke();
    } catch (cause) {
      const fail = new Error(
        `diary revoke incomplete: ${cause && cause.message ? cause.message : cause}`
      );
      fail.code = "DIARY_REVOKE_FAILED";
      fail.cause = cause;
      fail.result = {
        ok: false,
        issuedId: state.issuedId,
        roleGeneration: state.roleGeneration,
        revokeRevision: state.revokeRevision,
        readBlocked: true,
      };
      throw fail;
    }

    return {
      ok: true,
      removed,
      issuedId: state.issuedId,
      roleGeneration: state.roleGeneration,
      memoryRev: state.memoryRev,
      revokeRevision: state.revokeRevision,
      blocked_source_refs: mergeBlockedSourceRefs(state.blocked_source_refs, []),
    };
  }

  function finishPendingRevoke() {
    const blockedIds = new Set(state.blocked_source_refs.map(r => r.id));
    const archived = { ...state.archived };
    const remainingMarks = new Set(Object.values(archived).map(mark => mark?.entry_id).filter(Boolean));
    let removed = 0;
    if (fs.existsSync(p.body)) {
      rewriteBody(entry => {
        if (entryHitsBlockedRefs(entry, blockedIds)) {
          removed++;
          return false;
        }
        remainingMarks.delete(entry.entry_id);
        return true;
      }, blockedIds, `${p.body}.corrupt-revoke-${state.issuedId}`);
    }
    // Recover stale archive marks even when a prior run already replaced the body.
    for (const [date, mark] of Object.entries(archived)) {
      if (remainingMarks.has(mark?.entry_id)) delete archived[date];
    }
    rebuildIndexFromBody({ revoke: true });
    const next = { ...state, archived, updatedAt: new Date().toISOString(), readBlocked: false };
    delete next.revokePending;
    writeJsonAtomic(p.state, next);
    state = next;
    verifiedBodyStamp = null;
    return removed;
  }

  if (state.revokePending && !state._unverifiable) {
    try {
      finishPendingRevoke();
    } catch (_) {
      require("./settings").reportDataRecovery(t("diary.storage.revoke_recovery_failed"));
    }
  }

  /** Alias for trusted-host callers. */
  function revokeSources(refs) {
    return revokeBySourceRefs(refs);
  }

  function indexKind() {
    return trySqlite() ? "sqlite" : "bounded-json";
  }

  function indexCapability() {
    if (trySqlite()) return { ok: true, kind: "sqlite" };
    return {
      ok: true,
      kind: "bounded-json",
      note: "node:sqlite unavailable; using bounded metadata+tokens index (no full-book fallback)",
    };
  }

  return {
    paths: p,
    listEntries,
    listDirectory,
    findByDate,
    hasArchive,
    markArchiveOnly,
    saveCheckpoint,
    loadCheckpoint,
    appendEntry,
    rebuildIndex,
    search,
    getEntry,
    clearAll,
    releaseBlockedSourcesAfterChatClear,
    revokeBySourceRefs,
    revokeSources,
    reloadStateFromDisk,
    getIssuedId() {
      reloadStateFromDisk();
      return isValidIssuedId(state.issuedId) ? state.issuedId : null;
    },
    getIssuedGeneration() {
      reloadStateFromDisk();
      return isValidIssuedGen(state.roleGeneration) ? state.roleGeneration : null;
    },
    getMemoryRev() {
      reloadStateFromDisk();
      return isValidIssuedGen(state.memoryRev) ? state.memoryRev : null;
    },
    getRevokeRevision() {
      reloadStateFromDisk();
      return isValidIssuedGen(state.revokeRevision) ? state.revokeRevision : null;
    },
    getBlockedSourceRefs() {
      reloadStateFromDisk();
      return mergeBlockedSourceRefs(state.blocked_source_refs, []);
    },
    isSourceBlocked(refId) {
      reloadStateFromDisk();
      const id = String(refId || "").trim();
      if (!id) return false;
      return mergeBlockedSourceRefs(state.blocked_source_refs, []).some((r) => r.id === id);
    },
    bumpMemoryRev() {
      assertIdentityWritable();
      state.memoryRev = state.memoryRev + 1;
      saveState();
      return state.memoryRev;
    },
    /**
     * Legacy/corrupt repair: mint a NEW issuedId and invalidate prior jobs.
     * Does not silently accept old jobs.
     */
    reissueIdentity() {
      reloadStateFromDisk();
      const prevGen = isValidIssuedGen(state.roleGeneration) ? state.roleGeneration : 0;
      const prevMem = isValidIssuedGen(state.memoryRev) ? state.memoryRev : 0;
      const prevRev = isValidIssuedGen(state.revokeRevision) ? state.revokeRevision : 0;
      state = {
        archived:
          state.archived && typeof state.archived === "object" ? { ...state.archived } : {},
        checkpoints: {},
        issuedId: mintIssuedId(),
        roleGeneration: prevGen + 1,
        memoryRev: prevMem + 1,
        revokeRevision: prevRev + 1,
        blocked_source_refs: mergeBlockedSourceRefs(state.blocked_source_refs, []),
        updatedAt: new Date().toISOString(),
        readBlocked: state.readBlocked === true,
        ...(state.revokePending && { revokePending: true }),
      };
      writeJsonAtomic(p.state, state);
      return {
        ok: true,
        issuedId: state.issuedId,
        roleGeneration: state.roleGeneration,
        memoryRev: state.memoryRev,
        revokeRevision: state.revokeRevision,
      };
    },
    /**
     * Explicit upgrade for legacy state: positive integer generation/memoryRev present,
     * archive/body kept, but issuedId missing. Mints non-reusable issuedId, discards
     * checkpoints (old jobs fail), never defaults gens to 1/1 from missing.
     * Corrupt / missing gens -> needs-recovery (fail-closed).
     */
    upgradeLegacyIdentity() {
      reloadStateFromDisk();
      if (
        !state._unverifiable &&
        isValidIssuedId(state.issuedId) &&
        isValidIssuedGen(state.roleGeneration) &&
        isValidIssuedGen(state.memoryRev)
      ) {
        return {
          ok: true,
          upgraded: false,
          issuedId: state.issuedId,
          roleGeneration: state.roleGeneration,
          memoryRev: state.memoryRev,
          revokeRevision: state.revokeRevision,
        };
      }

      if (!fs.existsSync(p.state)) {
        return { ok: false, needsRecovery: true, error: "no-state" };
      }
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(p.state, "utf8"));
      } catch {
        return { ok: false, needsRecovery: true, error: "corrupt-state" };
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, needsRecovery: true, error: "corrupt-state" };
      }
      if (!isValidIssuedGen(raw.roleGeneration) || !isValidIssuedGen(raw.memoryRev)) {
        return { ok: false, needsRecovery: true, error: "missing-generation" };
      }
      if (isValidIssuedId(raw.issuedId)) {
        return { ok: false, needsRecovery: true, error: "unverifiable-other" };
      }

      const archived =
        raw.archived && typeof raw.archived === "object" && !Array.isArray(raw.archived)
          ? { ...raw.archived }
          : {};
      const blocked = mergeBlockedSourceRefs(raw.blocked_source_refs, []);
      const prevGen = Math.floor(Number(raw.roleGeneration));
      const prevMem = Math.floor(Number(raw.memoryRev));
      const prevRev = isValidIssuedGen(raw.revokeRevision)
        ? Math.floor(Number(raw.revokeRevision))
        : 0;
      const upgraded = {
        archived,
        checkpoints: {},
        issuedId: mintIssuedId(),
        roleGeneration: prevGen,
        memoryRev: prevMem,
        revokeRevision: prevRev >= 1 ? prevRev + 1 : 1,
        blocked_source_refs: blocked,
        updatedAt: new Date().toISOString(),
        readBlocked: raw.readBlocked === true || raw.revokePending === true,
        ...(raw.revokePending === true && { revokePending: true }),
      };
      try {
        writeJsonAtomic(p.state, upgraded);
      } catch (err) {
        return {
          ok: false,
          needsRecovery: true,
          error: "persist-failed",
          detail: String(err && err.message ? err.message : err),
        };
      }
      state = upgraded;
      return {
        ok: true,
        upgraded: true,
        issuedId: state.issuedId,
        roleGeneration: state.roleGeneration,
        memoryRev: state.memoryRev,
        revokeRevision: state.revokeRevision,
      };
    },
    getState: () => {
      reloadStateFromDisk();
      return {
        ...state,
        archived: { ...state.archived },
        checkpoints: { ...state.checkpoints },
      };
    },
    indexKind,
    indexCapability,
    /** Test-only helper: stream-parse without exporting readAllEntries. */
    _streamBodyEntries: (cb) => streamBodyEntries(p.body, cb),
  };
}

module.exports = {
  MAX_BODY_READ_BYTES,
  assertSafeRange,
  createDiaryStore,
  resumePendingRevokes,
  roleDiaryDir,
  pathsFor,
  trySqlite,
  chineseTokens,
  emptyState,
  mintIssuedId,
  isValidIssuedId,
  isValidIssuedGen,
  mergeBlockedSourceRefs,
  normalizeBlockedRefMeta,
  entryHitsBlockedRefs,
  streamBodyEntries,
  readBytes,
  SEARCH_HIT_LIMIT,
  SEARCH_CHAR_CAP,
};
