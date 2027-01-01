"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { schedulesDir } = require("./paths");
const { isSafePackId, resolveInside } = require("./safe-path");
const { parseYmd } = require("./clock-service");
const { isLocalMinute, isTimezone } = require("./schedule-time");
const durable = require("./durable-json");

const VERSION = 1;
const MAX_ACTIVE_EVENTS = 200;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const RETENTION_MS = 30 * 86_400_000;
const EVENT_ID = /^ev_[a-zA-Z0-9]{16}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isInstant(value) {
  return typeof value === "string" && ISO_INSTANT.test(value) &&
    parseYmd(value.slice(0, 10)) !== null && Number.isFinite(Date.parse(value));
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isScheduleEvent(event) {
  return isObject(event) && typeof event.id === "string" && EVENT_ID.test(event.id) &&
    typeof event.title === "string" && Boolean(event.title.trim()) && [...event.title].length <= 40 &&
    typeof event.note === "string" && [...event.note].length <= 200 &&
    isLocalMinute(event.at) && isTimezone(event.timezone) && typeof event.yearly === "boolean" &&
    event.source === "model" && isInstant(event.createdAt) && typeof event.deleted === "boolean" &&
    (event.deleted ? isInstant(event.deletedAt) : event.deletedAt === null) && isObject(event.fired) &&
    Object.entries(event.fired).every(([date, value]) => parseYmd(date) !== null &&
      typeof value === "string" && (value === "missed" || isInstant(value.replace(/^pending:/, ""))));
}

function validEvents(events) {
  return Array.isArray(events) && events.every(isScheduleEvent) &&
    new Set(events.map(event => event.id)).size === events.length;
}

function expired(event, now) {
  return event.deleted && now - Date.parse(event.deletedAt) >= RETENTION_MS;
}

function scheduleBackupFiles(userData, roleId) {
  if (!isSafePackId(roleId)) return [];
  const dir = schedulesDir(userData);
  const prefix = roleId + ".json.corrupt-";
  try {
    if (!fs.lstatSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter(entry =>
      entry.isFile() && entry.name.startsWith(prefix) && /^\d{8}T\d{9}(?:-\d+)?$/.test(entry.name.slice(prefix.length)))
      .map(entry => path.join(dir, entry.name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function createScheduleStore({ userData, currentRoleId, now = Date.now, report = () => {}, onChange = () => {} }) {
  const dir = schedulesDir(userData);
  const recovered = new Map();
  const empty = (status, recoveredBackup) => ({ status, version: VERSION, events: [], ...(recoveredBackup && { recoveredBackup }) });
  const isCurrent = roleId => isSafePackId(roleId) && roleId === currentRoleId();
  const filename = roleId => resolveInside(dir, roleId + ".json");

  function read(roleId) {
    if (!isCurrent(roleId)) return empty("stale-role");
    let file;
    try {
      file = filename(roleId);
      if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("Schedule directory is a link");
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) throw new Error("Schedule path is not a regular file");
      if (stat.size > MAX_FILE_BYTES) {
        report("too-large", { file });
        return empty("too-large");
      }
      if (durable.isWriteHeld(file)) return empty("io-error");
      const decoded = durable.readDecoded(file);
      let value;
      if (decoded.ok) {
        try { value = JSON.parse(decoded.text); } catch { /* quarantine below */ }
      }
      if (isObject(value) && value.roleId === roleId && Number.isSafeInteger(value.version)) {
        if (value.version > VERSION) {
          const events = Array.isArray(value.events) ? value.events.filter(isScheduleEvent) : [];
          return { status: "read-only", version: value.version, events };
        }
        if (value.version === VERSION && validEvents(value.events)) {
          return { ...value, status: "ready", recoveredBackup: recovered.get(roleId) };
        }
      }
      if (!isCurrent(roleId)) return empty("stale-role");
      const backup = durable.quarantine(file);
      recovered.set(roleId, backup);
      report("corrupt", { file, backup });
      onChange(roleId);
      return empty("ready", backup);
    } catch (error) {
      if (error.code === "ENOENT") return empty("ready", recovered.get(roleId));
      report("read-failed", { file, error });
      return empty("io-error");
    }
  }

  function save(roleId, record, events) {
    if (!isCurrent(roleId)) return empty("stale-role");
    const { status, recoveredBackup, ...data } = record;
    const text = JSON.stringify({ ...data, roleId, events });
    const file = filename(roleId);
    if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
      report("write-too-large", { file });
      return { ...record, status: "too-large" };
    }
    try {
      durable.writeAtomic(file, text);
    } catch (error) {
      report("write-failed", { file, error });
      return { ...record, status: "io-error" };
    }
    onChange(roleId);
    return { ...record, events, changed: true };
  }

  function load(roleId) {
    const record = read(roleId);
    if (!["ready", "read-only"].includes(record.status)) return record;
    const time = now();
    const events = record.events.filter(event => !expired(event, time));
    if (events.length === record.events.length) return record;
    return record.status === "ready" ? save(roleId, record, events) : { ...record, events };
  }

  // Use one synchronous read/modify/replace for both retention and the requested change.
  function update(roleId, change) {
    const record = read(roleId);
    if (record.status !== "ready") return record;
    const time = now();
    const current = record.events.filter(event => !expired(event, time));
    const events = change(current);
    if (events === undefined) {
      const retained = current.length === record.events.length ? record : save(roleId, record, current);
      return { ...retained, changed: false };
    }
    if (!validEvents(events)) return { ...record, status: "invalid-events" };
    const active = events.filter(event => !event.deleted).length;
    const prevActive = current.filter(event => !event.deleted).length;
    if (active > MAX_ACTIVE_EVENTS && active > prevActive) return { ...record, status: "capacity" };
    return save(roleId, record, events);
  }

  function clear(roleId) {
    if (!isCurrent(roleId)) return empty("stale-role");
    let file;
    try {
      file = filename(roleId);
      if (!fs.lstatSync(dir).isDirectory()) throw new Error("Schedule directory is not a directory");
      if (!fs.lstatSync(file).isFile()) throw new Error("Schedule path is not a regular file");
      if (!isCurrent(roleId)) return empty("stale-role");
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") {
        report("write-failed", { file, error });
        return empty("io-error");
      }
    }
    durable.releaseWriteHold(file);
    recovered.delete(roleId);
    onChange(roleId);
    return empty("ready");
  }

  return { load, update, clear };
}

module.exports = { createScheduleStore, scheduleBackupFiles, VERSION, MAX_ACTIVE_EVENTS, MAX_FILE_BYTES };
