/**
 * Host-injected user_chat diary tools core (A4c1).
 * Pure module: no Electron, no agent/runtime wiring.
 */
"use strict";
const promptConfig = require("./prompt-config");
const { USER_NOT_CONFIRMED } = require("./user-tool-cap");
const { resolveTimezone } = require("./time-context");

const { performance } = require("node:perf_hooks");

const SNAPSHOT_KEYS = [
  "roleId",
  "sessionId",
  "roleGeneration",
  "memoryEpoch",
  "sourceVersion",
  "permissionEpoch",
  "windowEpoch",
  "memoryEnabled",
];
const CAP_TTL_MS = 30_000;
const MAX_QUERY_CHARS = 200;
const MAX_LIMIT = 6;
const DEFAULT_LIMIT = 6;
const MAX_IO_CALLS = 3;
const MAX_MODEL_CHARS = 6000;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const SEARCH_HIT_FIELDS = ["entry_id", "event_date", "title", "snippet"];
const READ_FIELDS = ["entry_id", "event_date", "title", "excerpt", "includes_role_feeling"];

function formatLocalDateTime(utcMs, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(utcMs));
    const { year, month, day, hour, minute, second } =
      Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    const date = `${year}-${month}-${day}`;
    return {
      date,
      time: `${hour}:${minute}:${second}`,
      weekday: new Date(`${date}T00:00:00Z`).getUTCDay(),
    };
  } catch {
    return null;
  }
}

function isValidYmd(s) {
  if (typeof s !== "string") return false;
  const m = YMD_RE.exec(s);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(d)) {
    return false;
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const utc = Date.UTC(y, mo - 1, d, 12, 0, 0);
  const dt = new Date(utc);
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === mo &&
    dt.getUTCDate() === d
  );
}

function ymdCompare(a, b) {
  return String(a).localeCompare(String(b));
}

function freezeSnapshot(snap) {
  if (!snap || typeof snap !== "object") return null;
  const out = {};
  for (const k of SNAPSHOT_KEYS) {
    out[k] = snap[k];
  }
  return Object.freeze(out);
}

function identityPresent(snap) {
  if (!snap || typeof snap !== "object") return false;
  for (const k of SNAPSHOT_KEYS) {
    if (snap[k] === undefined || snap[k] === null || snap[k] === "") {
      if (k === "memoryEnabled") {
        if (typeof snap[k] !== "boolean") return false;
        continue;
      }
      return false;
    }
  }
  if (typeof snap.memoryEnabled !== "boolean") return false;
  return true;
}

function snapshotsMatch(a, b) {
  if (!identityPresent(a) || !identityPresent(b)) return false;
  for (const k of SNAPSHOT_KEYS) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function pickFields(row, fields) {
  const out = {};
  for (const f of fields) {
    if (row && Object.prototype.hasOwnProperty.call(row, f)) {
      out[f] = row[f];
    }
  }
  return out;
}

function measureModelChars(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function limitResult(reason, extra = {}) {
  return { ok: false, error: "limit", reason, ...extra };
}

function reject(error, extra = {}) {
  return { ok: false, error, ...extra };
}

function createChatDiaryTools({
  mode,
  turn,
  snapshot,
  liveSnapshot,
  clock,
  search,
  readExcerpt,
  openReader,
  signal,
  nowMono,
} = {}) {
  // Copy fixed identity fields at create — do not retain mutable object refs.
  const frozenSnapshot = freezeSnapshot(snapshot);
  const monoNow =
    typeof nowMono === "function" ? nowMono : () => performance.now();
  const createdMono = monoNow();
  const hitEntryIds = new Set();
  let ioCalls = 0;
  let modelChars = 0;
  let openConsumed = false;

  function aborted() {
    return Boolean(signal?.aborted);
  }

  function capAlive() {
    return monoNow() - createdMono <= CAP_TTL_MS;
  }

  function readLive() {
    // Missing liveSnapshot is fail-closed (never self-prove against create snapshot).
    if (typeof liveSnapshot !== "function") return null;
    try {
      const live = liveSnapshot();
      return freezeSnapshot(live);
    } catch {
      return null;
    }
  }

  function guardIdentity() {
    if (!identityPresent(frozenSnapshot)) return false;
    if (!capAlive()) return false;
    if (aborted()) return false;
    const live = readLive();
    return snapshotsMatch(frozenSnapshot, live);
  }

  function tools() {
    if (mode !== "user_chat") return [];
    if (!identityPresent(frozenSnapshot)) return [];
    if (!turn || !turn.turnId) return [];

    const list = [
      {
        type: "function",
        function: {
          name: "get_local_time",
          description: promptConfig.loadJson("tools-chat-diary.json").getLocalTime,
          parameters: { type: "object", properties: {} },
        },
      },
    ];

    if (frozenSnapshot.memoryEnabled) {
      list.push(
        {
          type: "function",
          function: {
            name: "search_diary",
            description: promptConfig.loadJson("tools-chat-diary.json").searchDiary,
            parameters: {
              type: "object",
              properties: {
                query: { type: "string" },
                date_from: { type: "string", description: promptConfig.loadJson("tools-chat-diary.json").dateFrom },
                date_to: { type: "string", description: promptConfig.loadJson("tools-chat-diary.json").dateTo },
                limit: { type: "number" },
              },
              required: ["query"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "read_diary_excerpt",
            description: promptConfig.loadJson("tools-chat-diary.json").readDiaryExcerpt,
            parameters: {
              type: "object",
              properties: {
                entry_id: { type: "string" },
              },
              required: ["entry_id"],
            },
          },
        }
      );
    }

    list.push({
      type: "function",
      function: {
        name: "open_diary",
        description: promptConfig.loadJson("tools-chat-diary.json").openDiary,
        parameters: {
          type: "object",
          properties: {
            date: { type: "string" },
            entry_id: { type: "string" },
          },
        },
      },
    });

    return list;
  }

  function budgetAllow(payload) {
    const n = measureModelChars(payload);
    if (modelChars + n > MAX_MODEL_CHARS) {
      return { ok: false, size: n };
    }
    modelChars += n;
    return { ok: true, size: n };
  }

  async function execGetLocalTime(args) {
    if (args && Object.keys(args).length) return reject("unknown-args");
    if (!guardIdentity()) return reject("identity");
    if (typeof clock?.now !== "function") return reject("no-clock");
    let now;
    try {
      now = clock.now();
    } catch {
      return reject("no-clock");
    }
    if (!now || typeof now !== "object") return reject("no-clock");
    const utcMs = now.utcMs;
    const utcIso = now.utcIso;
    if (
      typeof utcMs !== "number" ||
      !Number.isFinite(utcMs) ||
      typeof utcIso !== "string" ||
      !utcIso
    ) {
      return reject("no-clock");
    }
    const timezone = resolveTimezone(now.timezone);
    const local = formatLocalDateTime(utcMs, timezone);
    if (!local) return reject("no-clock");
    const payload = {
      ok: true,
      ...local,
      utcIso,
      timezone,
    };
    const bud = budgetAllow(payload);
    if (!bud.ok) return limitResult("model-chars");
    if (!guardIdentity()) return reject("identity");
    return payload;
  }

  function parseSearchArgs(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { error: "invalid-args" };
    }
    const allowed = new Set(["query", "date_from", "date_to", "limit"]);
    for (const k of Object.keys(args)) {
      if (!allowed.has(k)) return { error: "unknown-args" };
    }
    if (typeof args.query !== "string") return { error: "invalid-query" };
    if (args.query.length === 0 || args.query.length > MAX_QUERY_CHARS) {
      return { error: "query-limit" };
    }
    let date_from = args.date_from;
    let date_to = args.date_to;
    // Date fields must be strings — do not coerce arrays/objects via String().
    if (date_from !== undefined) {
      if (typeof date_from !== "string" || !isValidYmd(date_from)) {
        return { error: "invalid-date" };
      }
    }
    if (date_to !== undefined) {
      if (typeof date_to !== "string" || !isValidYmd(date_to)) {
        return { error: "invalid-date" };
      }
    }
    if (date_from != null && date_to != null && ymdCompare(date_from, date_to) > 0) {
      return { error: "invalid-date-range" };
    }
    let limit = DEFAULT_LIMIT;
    if (args.limit !== undefined) {
      if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_LIMIT) {
        return { error: "invalid-limit" };
      }
      limit = args.limit;
    }
    return { query: args.query, date_from, date_to, limit };
  }

  async function execSearch(args) {
    if (!frozenSnapshot.memoryEnabled) return reject("memory-off");
    if (!guardIdentity()) return reject("identity");
    const parsed = parseSearchArgs(args);
    if (parsed.error) return reject(parsed.error);
    if (ioCalls >= MAX_IO_CALLS) return limitResult("io-calls");
    ioCalls += 1;
    if (typeof search !== "function") return reject("no-search");

    let rows;
    try {
      rows = await search(frozenSnapshot.roleId, parsed.query, {
        date_from: parsed.date_from,
        date_to: parsed.date_to,
        limit: parsed.limit,
        signal,
      });
    } catch (err) {
      if (aborted() || err?.name === "AbortError") return reject("abort");
      return reject("search-failed");
    }

    // Abort after successful host return: no body, no hit authorization.
    if (aborted()) return reject("abort");
    if (!guardIdentity()) return reject("identity");
    if (!Array.isArray(rows)) rows = [];
    const hits = rows.slice(0, parsed.limit).map((r) => pickFields(r, SEARCH_HIT_FIELDS));
    const payload = { ok: true, hits };
    const bud = budgetAllow(payload);
    if (!bud.ok) {
      // Do not authorize entry_ids that were never returned to the model.
      return limitResult("model-chars", { hits: [] });
    }
    if (aborted()) return reject("abort");
    if (!guardIdentity()) return reject("identity");
    for (const h of hits) {
      if (h.entry_id != null) hitEntryIds.add(String(h.entry_id));
    }
    return payload;
  }

  async function execRead(args) {
    if (!frozenSnapshot.memoryEnabled) return reject("memory-off");
    if (!guardIdentity()) return reject("identity");
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return reject("invalid-args");
    }
    const allowed = new Set(["entry_id"]);
    for (const k of Object.keys(args)) {
      if (!allowed.has(k)) return reject("unknown-args");
    }
    if (typeof args.entry_id !== "string" || !args.entry_id) {
      return reject("invalid-entry-id");
    }
    if (!hitEntryIds.has(String(args.entry_id))) {
      return reject("not-in-turn-hits");
    }
    if (ioCalls >= MAX_IO_CALLS) return limitResult("io-calls");
    ioCalls += 1;
    if (typeof readExcerpt !== "function") return reject("no-read");

    let row;
    try {
      row = await readExcerpt(frozenSnapshot.roleId, args.entry_id, { signal });
    } catch (err) {
      if (aborted() || err?.name === "AbortError") return reject("abort");
      return reject("read-failed");
    }

    if (aborted()) return reject("abort");
    if (!guardIdentity()) return reject("identity");
    const excerpt = pickFields(row || {}, READ_FIELDS);
    const payload = { ok: true, excerpt };
    const bud = budgetAllow(payload);
    if (!bud.ok) return limitResult("model-chars");
    if (aborted()) return reject("abort");
    if (!guardIdentity()) return reject("identity");
    return payload;
  }

  async function execOpen(args, authorizeOpen) {
    if (mode !== "user_chat") return reject("mode");
    if (!turn || !turn.turnId) return reject("no-turn");
    if (!guardIdentity()) return reject("identity");
    if (openConsumed) return reject("already-consumed");

    if (args == null) args = {};
    if (typeof args !== "object" || Array.isArray(args)) return reject("invalid-args");
    const allowed = new Set(["date", "entry_id"]);
    for (const k of Object.keys(args)) {
      if (!allowed.has(k)) return reject("unknown-args");
    }
    if (args.date !== undefined && !isValidYmd(args.date)) {
      return reject("invalid-date");
    }
    if (args.entry_id !== undefined) {
      if (typeof args.entry_id !== "string" || !args.entry_id) {
        return reject("invalid-entry-id");
      }
      if (!hitEntryIds.has(String(args.entry_id))) {
        return reject("not-in-turn-hits");
      }
    }

    if (typeof openReader !== "function") return reject("no-open-reader");
    openConsumed = true;
    const ticket = await authorizeOpen?.();
    if (aborted()) return reject("abort");
    if (!guardIdentity()) return reject("identity");
    if (!ticket) return USER_NOT_CONFIRMED;

    let opened;
    try {
      opened = await openReader({
        roleId: frozenSnapshot.roleId,
        turnId: turn.turnId,
        date: args.date,
        entry_id: args.entry_id,
        ticket,
        snapshot: { ...frozenSnapshot },
        signal,
        canOpen: () => !aborted() && guardIdentity() && capAlive(),
      });
    } catch (err) {
      if (aborted() || err?.name === "AbortError") return reject("abort");
      return reject("open-failed");
    }

    // Prefer explicit canOpen denial (includes live abort) before generic abort/identity.
    if (opened && opened.ok === false && opened.reason === "canOpen-false") {
      return reject("canOpen-false");
    }
    if (aborted()) return reject("abort");
    if (!guardIdentity()) return reject("identity");

    // memory off / always: model only sees opened|empty, never body/index
    if (opened && opened.empty) {
      return { ok: true, status: "empty" };
    }
    if (opened && opened.status === "empty") {
      return { ok: true, status: "empty" };
    }
    if (opened && (opened.ok === true || opened.opened === true || opened.status === "opened")) {
      return { ok: true, status: "opened" };
    }
    return reject("open-failed");
  }

  async function execute(name, args = {}, authorizeOpen) {
    if (aborted()) return reject("abort");
    // All entries require user_chat + real turn + live identity — tools() hide is not enough.
    if (mode !== "user_chat") return reject("mode");
    if (!turn || !turn.turnId) return reject("no-turn");
    if (!identityPresent(frozenSnapshot)) return reject("identity");

    switch (name) {
      case "get_local_time":
        return execGetLocalTime(args || {});
      case "search_diary":
        return execSearch(args || {});
      case "read_diary_excerpt":
        return execRead(args || {});
      case "open_diary":
        return execOpen(args || {}, authorizeOpen);
      default:
        return reject("unknown-tool");
    }
  }

  return { tools, execute };
}

module.exports = {
  createChatDiaryTools,
  SNAPSHOT_KEYS,
  CAP_TTL_MS,
  MAX_QUERY_CHARS,
  MAX_LIMIT,
  MAX_IO_CALLS,
  MAX_MODEL_CHARS,
  isValidYmd,
  freezeSnapshot,
};
