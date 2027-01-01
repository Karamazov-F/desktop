"use strict";

/**
 * A4b diary writer hook for the autonomy scheduler.
 *
 * - Records enableYmd on first memory enable (and per-role start anchors).
 * - Fair multi-role rotation: at most one writer's one day per tryAdvance.
 * - Reuses createDiaryRuntime.composePendingDay / checkpoints (no new composer).
 */

const fs = require("fs");
const path = require("path");
const durable = require("./durable-json");
const { createDiaryRuntime } = require("./diary-runtime");

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOTHING_TO_WRITE = new Set(["already-archived", "no-pending", "empty-day"]);

function statePath(userData) {
  return path.join(userData, "autonomy", "diary-writer.json");
}

function emptyState() {
  return { v: 1, enableYmd: null, roles: {}, lastWriterId: null };
}

function isYmd(s) {
  return typeof s === "string" && YMD_RE.test(s);
}

function loadState(file) {
  if (!fs.existsSync(file)) return emptyState();
  const decoded = durable.readDecoded(file);
  if (!decoded.ok) return emptyState();
  try {
    const raw = JSON.parse(decoded.text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyState();
    const roles = {};
    if (raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles)) {
      for (const [id, row] of Object.entries(raw.roles)) {
        if (row && isYmd(row.startYmd)) roles[id] = { startYmd: row.startYmd };
      }
    }
    return {
      v: 1,
      enableYmd: isYmd(raw.enableYmd) ? raw.enableYmd : null,
      roles,
      lastWriterId: typeof raw.lastWriterId === "string" ? raw.lastWriterId : null,
    };
  } catch {
    return emptyState();
  }
}

function saveState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  durable.writeAtomic(file, JSON.stringify(state, null, 2));
}

function rotateIds(ids, lastId) {
  const sorted = [...ids].map(String).sort();
  if (!sorted.length) return sorted;
  if (!lastId || !sorted.includes(String(lastId))) return sorted;
  const idx = sorted.indexOf(String(lastId));
  return sorted.slice(idx + 1).concat(sorted.slice(0, idx + 1));
}

/**
 * @param {object} deps
 * @param {string} deps.userData
 * @param {object} [deps.clock]
 * @param {object} [deps.gate]
 * @param {object} [deps.budget]
 * @param {() => object} deps.loadSettings
 * @param {() => Array<{id:string,pack?:object}>} deps.listRoles
 * @param {(roleId:string) => object|null} deps.loadWriterPack
 * @param {Function} [deps.transport] - optional diary compose transport override
 * @param {object} [deps.runtime] - inject createDiaryRuntime result (tests)
 */
function createDiaryHook(deps = {}) {
  if (!deps.userData) throw new Error("createDiaryHook requires userData");
  if (typeof deps.loadSettings !== "function") {
    throw new Error("createDiaryHook requires loadSettings()");
  }
  if (typeof deps.listRoles !== "function") {
    throw new Error("createDiaryHook requires listRoles()");
  }
  if (typeof deps.loadWriterPack !== "function") {
    throw new Error("createDiaryHook requires loadWriterPack()");
  }

  const file = statePath(deps.userData);
  let runtime = deps.runtime || null;

  function getRuntime() {
    if (runtime) return runtime;
    runtime = createDiaryRuntime(deps.userData, {
      clock: deps.clock,
      gate: deps.gate,
      budget: deps.budget,
      loadWriterPack: deps.loadWriterPack,
      loadSettings: deps.loadSettings,
      roleExists: (roleId) => {
        try {
          const roles = deps.listRoles() || [];
          return roles.some((r) => r && String(r.id) === String(roleId));
        } catch {
          return false;
        }
      },
      getWriterSnapshot: deps.getWriterSnapshot,
    });
    return runtime;
  }

  function read() {
    return loadState(file);
  }

  function write(state) {
    saveState(file, state);
  }

  /**
   * Stamp enableYmd + role starts when memory first turns on.
   * New roles seen later get startYmd = today (do not backfill whole history).
   */
  function ensureAnchors(todayYmd) {
    const settings = deps.loadSettings() || {};
    const memoryOn = settings.memoryEnabled === true;
    const state = read();
    let dirty = false;

    if (memoryOn && !state.enableYmd && isYmd(todayYmd)) {
      state.enableYmd = todayYmd;
      dirty = true;
      for (const row of deps.listRoles() || []) {
        const id = row && row.id != null ? String(row.id) : "";
        if (!id) continue;
        if (!state.roles[id]) {
          state.roles[id] = { startYmd: todayYmd };
        }
      }
    }

    if (memoryOn && state.enableYmd) {
      for (const row of deps.listRoles() || []) {
        const id = row && row.id != null ? String(row.id) : "";
        if (!id) continue;
        if (!state.roles[id]) {
          state.roles[id] = { startYmd: isYmd(todayYmd) ? todayYmd : state.enableYmd };
          dirty = true;
        }
      }
    }

    if (dirty) write(state);
    return state;
  }

  function firstEnableFrom(roleId, state) {
    const row = state.roles[String(roleId)];
    if (row && isYmd(row.startYmd)) return row.startYmd;
    return state.enableYmd || null;
  }

  /**
   * Advance at most one writer's one pending day (see tryAdvance for the lock).
   * @param {{ clock?: object, gate?: object, budget?: object, signal?: AbortSignal }} ctx
   */
  async function advanceOnce(ctx) {
    const settings = deps.loadSettings() || {};
    if (settings.memoryEnabled !== true) {
      return { didWork: false, reason: "memory-off" };
    }

    const clock = ctx.clock || deps.clock;
    const todayYmd =
      (clock && typeof clock.localDate === "function" && clock.localDate()) ||
      (clock && typeof clock.now === "function" && clock.now().localDate) ||
      null;
    if (!isYmd(todayYmd)) {
      return { didWork: false, reason: "no-clock-day" };
    }

    const state = ensureAnchors(todayYmd);
    if (!state.enableYmd) {
      return { didWork: false, reason: "not-enabled" };
    }

    const roles = (deps.listRoles() || [])
      .map((r) => (r && r.id != null ? String(r.id) : ""))
      .filter(Boolean);
    if (!roles.length) return { didWork: false, reason: "no-roles" };

    const order = rotateIds(roles, state.lastWriterId);
    const rt = getRuntime();

    for (const roleId of order) {
      const enableFrom = firstEnableFrom(roleId, state);
      let pending;
      try {
        pending = await (rt.listPendingUserDaysAsync || rt.listPendingUserDays)(roleId, {
          firstEnableFrom: enableFrom, signal: ctx.signal, excludeArchived: true,
        });
      } catch (err) {
        return {
          didWork: false,
          reason: "list-pending-failed",
          roleId,
          error: String(err && err.message ? err.message : err),
        };
      }
      if (!pending || !Array.isArray(pending.dates) || !pending.dates.length) {
        continue;
      }

      // Commit rotation cursor before the attempt so a hard fail still advances fairness.
      state.lastWriterId = roleId;
      write(state);

      const writerPack = deps.loadWriterPack(roleId);
      if (!writerPack) {
        return { didWork: false, reason: "no-pack", roleId, pending: pending.dates[0] };
      }

      if (ctx.signal && ctx.signal.aborted) {
        return { didWork: false, reason: "aborted", roleId, pending: pending.dates[0] };
      }
      if (typeof ctx.canCommit === "function" && !ctx.canCommit("before-writer")) {
        return { didWork: false, reason: "canCommit-false", roleId, pending: pending.dates[0] };
      }

      const result = await rt.composePendingDay(roleId, writerPack, settings, {
        firstEnableFrom: enableFrom,
        budget: ctx.budget || deps.budget,
        transport: deps.transport,
        signal: ctx.signal,
        canCommit: ctx.canCommit,
        // Writer uses its own card/source/memory snapshot via writerPack — do not setIdentity to B.
        jobSnapshot: ctx.jobSnapshot || null,
      });
      // Cancelled compose must not be treated as a completed empty archive by callers.
      if (result && result.ok === false && (result.error === "aborted" || result.error === "canCommit")) {
        return { didWork: false, reason: result.error, roleId, result };
      }
      // Every scanned day was already written (or had nothing to write): try the next role.
      if (result && result.ok === false && NOTHING_TO_WRITE.has(result.error)) continue;

      return {
        didWork: Boolean(result?.ok && result.write?.ok !== false),
        roleId,
        target_date: result && result.job && result.job.target_date,
        result,
      };
    }

    return { didWork: false, reason: "no-pending" };
  }

  // Autonomy rounds and the startup backfill share this hook. Only one advance
  // runs at a time so the two paths never compose the same day concurrently;
  // a caller that finds it busy just skips (the archive dedupe stays as backup).
  let inFlight = null;
  function tryAdvance(ctx = {}) {
    if (inFlight) return Promise.resolve({ didWork: false, reason: "busy" });
    if (ctx.signal?.aborted) return Promise.resolve({ didWork: false, reason: "aborted" });
    const run = Promise.resolve().then(() => advanceOnce(ctx));
    inFlight = run;
    const release = () => { if (inFlight === run) inFlight = null; };
    run.then(release, release);
    return run;
  }

  return {
    tryAdvance,
    ensureAnchors,
    getState: read,
    /** test seam */
    _statePath: file,
    _getRuntime: getRuntime,
  };
}

module.exports = {
  createDiaryHook,
  rotateIds,
  statePath,
};
