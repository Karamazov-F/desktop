"use strict";

const { randomBytes } = require("node:crypto");
const { formatLocalTimestamp, parseYmd } = require("./clock-service");
const { isSafePackId } = require("./safe-path");
const { isLocalMinute, latestOccurrence, localMinuteToUtc, minuteAtOrAfter } = require("./schedule-time");

const SCHEDULE_TOOL = {
  type: "function",
  function: {
    name: "schedule_event",
    description: "You MUST call this for an explicit timed reminder, including relative times like “remind me to sleep in two minutes”. Never confirm without a successful receipt. Do not schedule quotes, memories, negated or uncertain requests.",
    parameters: {
      type: "object", additionalProperties: false, required: ["title", "at"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 40 },
        at: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$",
          description: "Local date and time as YYYY-MM-DDTHH:mm, without a time zone suffix." },
        note: { type: "string", maxLength: 200 },
        yearly: { type: "boolean" },
      },
    },
  },
};

const EVENT_ID = /^ev_[a-zA-Z0-9]{16}$/;
const creationKeys = new Set(Object.keys(SCHEDULE_TOOL.function.parameters.properties));
const ERROR_KEYS = {
  duplicate: "schedule.error.duplicate",
  expired: "schedule.error.expired",
  invalid_request: "schedule.error.invalid_request",
  invalid_time: "schedule.error.invalid_time",
  limit: "schedule.error.limit",
  not_found: "schedule.error.not_found",
  out_of_range: "schedule.error.out_of_range",
  past: "schedule.error.past",
  read_only: "schedule.error.read_only",
  role_changed: "schedule.error.role_changed",
  storage: "schedule.error.storage",
};

function failure(reason, extra) {
  return { ok: false, errorKey: ERROR_KEYS[reason], ...extra };
}

function storeFailure(status) {
  switch (status) {
    case "stale-role": return failure("role_changed");
    case "read-only": return failure("read_only");
    case "capacity": return failure("limit");
    default: return failure("storage");
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMutationRequest(request) {
  return isObject(request) && Object.keys(request).length === 2 &&
    isSafePackId(request.roleId) &&
    typeof request.id === "string" && EVENT_ID.test(request.id);
}

function fiveYearsFrom(time) {
  const wall = formatLocalTimestamp(time).slice(0, 16).replace(" ", "T");
  let date = String(Number(wall.slice(0, 4)) + 5) + wall.slice(4, 10);
  if (date.endsWith("-02-29") && !parseYmd(date)) date = date.slice(0, -2) + "28";
  return localMinuteToUtc(date + wall.slice(10), time.timezone);
}

function entryFor(event, now) {
  const { id, title, note, at, timezone, yearly, deletedAt } = event;
  const occurrence = latestOccurrence(event, now);
  const marker = occurrence && event.fired[occurrence.date];
  const status = marker === "missed" ? "missed" : marker?.startsWith("pending:") ? "pending" : marker ? "fired" : "upcoming";
  return { id, title, note, at, timezone, yearly, status, deletedAt };
}

function createScheduleControls({ store, currentRoleId, clock }) {
  function create(roleId, args, isTurnCurrent, relativeDue) {
    if (roleId !== currentRoleId() || isTurnCurrent() !== true) return failure("role_changed");
    if (!isObject(args) || Object.keys(args).some(key => !creationKeys.has(key)) ||
        typeof args.title !== "string" || !args.title.trim() || [...args.title].length > 40 ||
        (Object.hasOwn(args, "note") && (typeof args.note !== "string" || [...args.note].length > 200)) ||
        (Object.hasOwn(args, "yearly") && typeof args.yearly !== "boolean")) return failure("invalid_request");
    if (!isLocalMinute(args.at)) return failure("invalid_time");
    const time = clock.now();
    const { timezone } = time;
    const max = fiveYearsFrom(time);
    if (relativeDue !== undefined && (!Number.isFinite(relativeDue) || relativeDue > max)) return failure("out_of_range");
    const at = relativeDue === undefined ? args.at : minuteAtOrAfter(Math.max(relativeDue, time.utcMs), timezone);
    const atMs = localMinuteToUtc(at, timezone);
    if (atMs < time.utcMs) return failure("past");
    if (atMs > max) return failure("out_of_range");

    let duplicate;
    const event = { id: "ev_" + randomBytes(8).toString("hex"), title: args.title.trim(),
      note: args.note?.trim() ?? "", at, timezone, yearly: args.yearly ?? false,
      source: "model", createdAt: time.utcIso, fired: {}, deleted: false, deletedAt: null };
    if (isTurnCurrent() !== true) return failure("role_changed");
    const updated = store.update(roleId, events => {
      duplicate = events.find(item => !item.deleted && item.title === event.title && item.at === event.at);
      return duplicate ? undefined : [...events, event];
    });
    if (updated.status !== "ready") return storeFailure(updated.status);
    if (duplicate) return failure("duplicate", { id: duplicate.id });
    return { ok: true, id: event.id, title: event.title, at: event.at, timezone, yearly: event.yearly };
  }

  function list() {
    const roleId = currentRoleId();
    if (!roleId) return { ok: true, roleId: null, readOnly: true, events: [], recentlyDeleted: [] };
    const record = store.load(roleId);
    if (!["ready", "read-only"].includes(record.status)) return storeFailure(record.status);
    const now = clock.now().utcMs;
    const events = [], recentlyDeleted = [];
    for (const item of record.events) {
      const entry = entryFor(item, now);
      (item.deleted ? recentlyDeleted : events).push(entry);
    }
    events.sort((a, b) => a.at.localeCompare(b.at));
    recentlyDeleted.sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
    return { ok: true, roleId, events, recentlyDeleted, readOnly: record.status === "read-only",
      ...(record.recoveredBackup && { warningKey: "schedule.warning.recovered", warningParams: { path: record.recoveredBackup } }) };
  }

  function mutate(request, deleted, withdrawal) {
    if (!isMutationRequest(request)) return failure("invalid_request");
    const { roleId, id } = request;
    if (roleId !== currentRoleId()) return failure("role_changed");
    let outcome = failure(deleted ? "not_found" : "expired");
    const updated = store.update(roleId, events => {
      const index = events.findIndex(item => item.id === id && item.deleted !== deleted);
      if (index < 0) return undefined;
      const event = events[index];
      if (!deleted) {
        const duplicate = events.find(item => !item.deleted && item.title === event.title && item.at === event.at);
        if (duplicate) {
          outcome = failure("duplicate", { id: duplicate.id });
          return undefined;
        }
      }
      outcome = { ok: true, roleId };
      const changed = { ...event, deleted, deletedAt: deleted ? clock.now().utcIso : null };
      if (withdrawal && event.fired[withdrawal.date] === withdrawal.before) {
        changed.fired = { ...event.fired };
        delete changed.fired[withdrawal.date];
      }
      return events.map((item, i) => i === index ? changed : item);
    });
    return updated.status === "ready" ? outcome : storeFailure(updated.status);
  }

  return { create, list, delete: (request, withdrawal) => mutate(request, true, withdrawal), restore: request => mutate(request, false) };
}

module.exports = { SCHEDULE_TOOL, createScheduleControls, failure, isMutationRequest };
