"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isSafePackId, resolveInside } = require("./safe-path");
const { backupPath, isWriteHeld, quarantine, readDecoded, writeAtomic } = require("./durable-json");
const { parseYmd } = require("./clock-service");
const { ID, LINE, TAG } = require("./capability-table");
const { ALL_BUCKETS, MAX_SCRIPTS, MAX_LINES } = require("./script-library");
const { recentLimit, recentScripts } = require("./script-picker");
const { t } = require("./i18n");

const VERSION = 4, EXPANDED_VERSION = 3, LEGACY_VERSION = 2;
const LEGACY_BYTES = 256 * 1024, LEGACY_SCRIPTS = 2000;
// One full library's script rows, line timestamps and two days of tags.
const MAX_BYTES = 16 * 1024 * 1024;
const idPattern = new RegExp(ID), linePattern = new RegExp(LINE), tagPattern = new RegExp(TAG);
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const pattern = (re, value) => typeof value === "string" && re.test(value);
const date = value => typeof value === "string" && Boolean(parseYmd(value));
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const table = (value, key, row) => record(value) && Object.entries(value).every(([k, v]) => key(k) && row(v));
const list = (value, test) => Array.isArray(value) && value.every(test);
const empty = roleId => ({ schemaVersion: LEGACY_VERSION, roleId, scripts: {}, recent: {}, poolRecent: {}, tagsPlayed: {}, facts: {} });

function valid(state, roleId) {
  return [LEGACY_VERSION, EXPANDED_VERSION, VERSION].includes(state?.schemaVersion) && state.roleId === roleId &&
    table(state.scripts, key => pattern(idPattern, key), row => record(row) && timestamp(row.lastStartedAt) &&
      (row.completedOn === undefined || date(row.completedOn)) &&
      (row.completedForever === undefined || typeof row.completedForever === "boolean")) &&
    table(state.recent, key => ALL_BUCKETS.includes(key), row => list(row, id => pattern(idPattern, id))) &&
    table(state.poolRecent, key => pattern(idPattern, key), row => table(row, id => pattern(linePattern, id), timestamp)) &&
    table(state.tagsPlayed, date, row => list(row, tag => pattern(tagPattern, tag))) && record(state.facts) &&
    (state.schemaVersion === VERSION
      ? record(state.facts.companion) && timestamp(state.facts.companion.days) &&
        state.facts.companion.days > 0 && date(state.facts.companion.lastDate)
      : state.facts.companion === undefined) &&
    (state.facts.lastMeal === undefined || (record(state.facts.lastMeal) &&
      typeof state.facts.lastMeal.name === "string" && timestamp(state.facts.lastMeal.at)));
}

// Older states have no per-line playback times. Keep the original cache in the migration backup.
function migrateScriptState(source, bytes) {
  // Promote only when the first observed day is saved. Older releases
  // leave future versions untouched instead of overwriting the counter.
  if ([LEGACY_VERSION, EXPANDED_VERSION].includes(source?.schemaVersion) && source.facts?.companion) {
    return { ...source, schemaVersion: VERSION };
  }
  // 0.1.3 accepts short v2 files but silently discards all rows beyond
  // 2,000. Its future-version guard makes an expanded state read-only.
  if (source?.schemaVersion === LEGACY_VERSION && record(source.scripts)) {
    // 0.1.3 treats an unknown recent bucket as corrupt. Use its future
    // version guard only after a pickup line was actually displayed.
    if (!Object.hasOwn(source.recent ?? {}, "grabbed") && Object.keys(source.scripts).length <= LEGACY_SCRIPTS &&
        (bytes ?? Buffer.byteLength(JSON.stringify(source))) <= LEGACY_BYTES) return null;
    return { ...source, schemaVersion: EXPANDED_VERSION };
  }
  if (source?.schemaVersion !== 0 && source?.schemaVersion !== 1) return null;
  if (!record(source.scripts) || !record(source.recent)) return null;
  if ((source.schemaVersion === 1 || source.poolRecent !== undefined) &&
    !table(source.poolRecent, key => pattern(idPattern, key), row => list(row, id => pattern(linePattern, id)))) return null;
  const defaults = source.schemaVersion === 0 ? empty(source.roleId) : {};
  return { ...defaults, ...structuredClone(source), schemaVersion: LEGACY_VERSION, poolRecent: {} };
}

function compact(state, library) {
  const oldest = Object.keys(state.scripts);
  const active = oldest.length > MAX_SCRIPTS && library ? new Set(library.scripts.map(script => script.id)) : null;
  const byPriority = (a, b) => {
    const left = state.scripts[a], right = state.scripts[b];
    return Number(active?.has(a) ?? false) - Number(active?.has(b) ?? false) ||
      Number(!!left.completedForever) - Number(!!right.completedForever) || left.lastStartedAt - right.lastStartedAt;
  };
  if (oldest.length > MAX_SCRIPTS) {
    oldest.sort(byPriority);
    for (const id of oldest.splice(0, oldest.length - MAX_SCRIPTS)) delete state.scripts[id];
  }
  const pools = Object.entries(state.poolRecent);
  const excess = pools.reduce((total, [, rows]) => total + Object.keys(rows).length, 0) - MAX_LINES;
  if (excess > 0) {
    const speech = pools.flatMap(([, rows]) => Object.keys(rows).map(id => ({ rows, id, at: rows[id] })));
    speech.sort((a, b) => a.at - b.at);
    for (const { rows, id } of speech.slice(0, excess)) delete rows[id];
    for (const [pool, rows] of pools) if (!Object.keys(rows).length) delete state.poolRecent[pool];
  }
  for (const day of Object.keys(state.tagsPlayed).sort().reverse().slice(2)) delete state.tagsPlayed[day];
  const limit = recentLimit(library);
  for (const [bucket, ids] of Object.entries(state.recent)) state.recent[bucket] = [...new Set(ids)].slice(0, limit);
  const meal = state.facts.lastMeal;
  if (meal) meal.name = Array.from(meal.name).slice(0, 64).join("");
  let json = JSON.stringify(state), size = Buffer.byteLength(json);
  if (size <= MAX_BYTES) return json;
  // A deleted member frees its quoted key, colon, value, and (except for
  // the last member) a comma. Count only the member itself for an upper bound.
  for (const [rows, keys] of [[state.poolRecent, Object.keys(state.poolRecent)],
    [state.tagsPlayed, Object.keys(state.tagsPlayed).sort()], [state.scripts, oldest.sort(byPriority)]]) {
    for (const key of keys) {
      size -= Buffer.byteLength(JSON.stringify(key) + ":" + JSON.stringify(rows[key]));
      delete rows[key];
      if (size <= MAX_BYTES) return JSON.stringify(state);
    }
  }
  json = JSON.stringify(state);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("script-state size limit");
  return json;
}

function requireType(file, method) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && !info[method]()) throw new Error("invalid script-state path type");
}

function openScriptState({ userData, roleId, currentRoleId, currentLibrary, report = () => {}, timers = globalThis }) {
  let state = empty(roleId), file, writable = false, dirty = false, timer;
  const failed = () => report(t("script.state.unavailable"));
  const ready = () => currentRoleId() === roleId && !isWriteHeld(file);
  const checkPath = () => {
    const dir = path.dirname(file);
    requireType(path.dirname(dir), "isDirectory");
    requireType(dir, "isDirectory");
    requireType(file, "isFile");
  };
  function persist(next, previousVersion) {
    let json = compact(next, currentLibrary?.());
    const migrated = migrateScriptState(next, Buffer.byteLength(json));
    const version = migrated?.schemaVersion ?? next.schemaVersion;
    if (migrated) json = JSON.stringify(migrated);
    if (version !== previousVersion && fs.lstatSync(file, { throwIfNoEntry: false })) {
      fs.copyFileSync(file, backupPath(`${file}.v${previousVersion}`), fs.constants.COPYFILE_EXCL);
    }
    writeAtomic(file, json, { sync: true });
    next.schemaVersion = version;
  }
  function flush() {
    timers.clearTimeout(timer);
    if (!writable || !dirty || !ready()) return false;
    try {
      checkPath();
      persist(state, state.schemaVersion);
      dirty = false;
      return true;
    } catch { failed(); return false; }
  }
  function touch() {
    if (!writable) return;
    dirty = true;
    timers.clearTimeout(timer);
    timer = timers.setTimeout(flush, 1000);
  }
  if (userData && isSafePackId(roleId)) {
    try {
      file = resolveInside(userData, `script-state/${roleId}/script-state.json`);
      checkPath();
      if (ready()) {
        let decoded;
        try { decoded = readDecoded(file, MAX_BYTES); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (!decoded) writable = true;
        else {
          let source;
          if (decoded.ok) {
            try { source = JSON.parse(decoded.text); } catch { /* backed up below */ }
          }
          if (!(Number.isInteger(source?.schemaVersion) && source.schemaVersion > VERSION)) {
            const migrated = source?.schemaVersion < LEGACY_VERSION ? migrateScriptState(source) : null;
            const next = migrated ?? source;
            if (valid(next, roleId)) {
              if (migrated) persist(next, source.schemaVersion);
              else compact(next, currentLibrary?.());
              state = next;
            } else {
              const backup = quarantine(file);
              report(t("script.state.recovered", { backup }));
            }
            writable = true;
          }
        }
      }
    } catch { failed(); }
  }
  return {
    state, flush,
    recordCompanionDay(localDate) {
      const previous = state.facts.companion;
      if (!writable || !date(localDate) || (previous && localDate <= previous.lastDate) || !ready() ||
          previous?.days === Number.MAX_SAFE_INTEGER) return false;
      state.facts.companion = { days: (previous?.days ?? 0) + 1, lastDate: localDate };
      touch();
      return true;
    },
    recordMeal(name, at) {
      if (currentRoleId() !== roleId || typeof name !== "string" || !name.trim() || !timestamp(at)) return false;
      state.facts.lastMeal = { name: Array.from(name).slice(0, 64).join(""), at };
      touch();
      return true;
    },
    speechRecent,
    start(script, at) {
      const { id, when: { event } } = script;
      state.scripts[id] = { ...state.scripts[id], lastStartedAt: at };
      state.recent[event] = recentScripts(state.recent[event] ?? [], id, currentLibrary?.());
      touch();
    },
    speech(pool, id, at) {
      if (!pattern(idPattern, pool) || !pattern(linePattern, id) || !timestamp(at)) return;
      if (!Object.hasOwn(state.poolRecent, pool)) state.poolRecent[pool] = {};
      state.poolRecent[pool][id] = at;
      touch();
    },
    finish(script, day, completed) {
      if (completed) {
        const saved = state.scripts[script.id];
        if (saved && script.once === "day") saved.completedOn = day;
        if (saved && script.once === "forever") saved.completedForever = true;
        if (script.tags?.length) state.tagsPlayed[day] = [...new Set([...(state.tagsPlayed[day] ?? []), ...script.tags])];
      }
      touch();
    },
  };

  function speechRecent(pool, id) {
    const history = Object.hasOwn(state.poolRecent, pool) ? state.poolRecent[pool] : undefined;
    return history && Object.hasOwn(history, id) ? history[id] : undefined;
  }
}

module.exports = { MAX_BYTES, migrateScriptState, openScriptState };
