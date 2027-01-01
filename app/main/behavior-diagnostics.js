"use strict";

const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createJournal, SCHEDULE_FILE, SCHEDULE_LIMIT } = require("../lib/diagnostic-journal");
const { KINDS } = require("../lib/behavior-log");
const { capabilityTable } = require("../lib/capability-table");
const { libraryIssues } = require("../lib/script-library");
const { controls, stepIssues, stepWordIssues } = require("../lib/script-steps");

const allow = (value, values) => values.includes(value) ? value : null;
const timestamp = value => Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? value : null;
const identifier = value => typeof value === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(value) &&
  !/^(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|(?:key|token):)/i.test(value) ? value : undefined;
const version = value => typeof value === "string" && /^\d+(?:\.\d+){0,4}(?:-[a-z0-9.-]{1,30})?$/i.test(value) ? value : "unknown";
const number = value => Number.isFinite(value) ? value : undefined;
const stepsOf = (steps, project) => Array.isArray(steps) ? steps.map(project).filter(Boolean) : [];
const speechLength = text => typeof text === "string" ? Array.from(text).length : 0;
const playbackResults = ["playing", "completed", "failed", "canceled", "timeout"];
const sources = ["model", "local", "generic"];
const outcomes = ["accepted", "rejected", "failed"];
const requestTriggers = ["initial", "renewal", "settings_changed", "request_reschedule"];
const reasons = ["validated", "selected", "stale", "request_setup", "budget", "transport", "timeout", "incomplete_response"];
const rejectionCodes = new Set(["invalid_schedule", "locale", "schedule-kind", "schedule-order", "initial-greet", "unexpected-greet",
  ...Object.keys(libraryIssues), ...Object.keys(stepIssues), ...Object.keys(stepWordIssues(capabilityTable))]);
let schedules, behavior, counts;
let lastBehavior;

function projectSteps(steps, shared, lines, depth = 0) {
  return stepsOf(steps, step => {
    const op = step?.op;
    const primitive = Object.hasOwn(capabilityTable.capabilities, op) && capabilityTable.capabilities[op];
    if (!primitive?.callers?.includes("script") && !controls.includes(op)) return null;
    const row = { op };
    if (op === "say") {
      const text = step.text ?? lines?.get(step.line);
      if (shared) row.textChars = speechLength(text);
      else if (typeof text === "string") row.text = text;
      else if (identifier(step.pool)) row.pool = step.pool;
    } else {
      for (const [key, field] of Object.entries(primitive?.fields ?? {})) {
        const value = step[key];
        if (value === undefined || field.conditionList) continue;
        if (field.type === "boolean" && typeof value === "boolean") row[key] = value;
        else if (field.type === "number" || field.type === "integer") row[key] = number(value);
        else if (field.type === "string" && typeof value === "string" && (!field.enum || field.enum.includes(value))) {
          row[key] = shared ? identifier(value) : value;
        }
      }
    }
    if (controls.includes(op) && depth === 0) {
      const nested = list => projectSteps(list, shared, lines, depth + 1);
      if (op === "branch") { row.then = nested(step.then); row.else = nested(step.else); }
      else if (op === "choose") row.options = stepsOf(step.options, option => ({ steps: nested(option?.steps) }));
      else row.steps = nested(step.steps);
      if (op === "repeat") { row.times = number(step.times); row.timesMax = number(step.timesMax); }
    }
    return row;
  });
}

function configure(userData) {
  const dir = userData && path.join(userData, "diagnostics");
  behavior = dir ? createJournal(path.join(dir, "behavior.jsonl"), { maxRows: 200 }) : null;
  schedules = dir ? createJournal(path.join(dir, SCHEDULE_FILE), { maxRows: SCHEDULE_LIMIT }) : null;
  counts = { success: 0, failed: 0, rejected: 0 };
  lastBehavior = undefined;
}

function behaviorRow(entry, space = entry.space) {
  return { kind: Object.hasOwn(KINDS, entry.kind) ? entry.kind : null,
    at: timestamp(entry.lastAt ?? entry.at), space: allow(space, ["desktop", "wallpaper"]) };
}

function recordBehavior(entry, getSpace) {
  if (!behavior) return;
  const row = behaviorRow(entry, entry.space ?? getSpace?.());
  const id = entry.count > 1 && lastBehavior?.space === row.space ? lastBehavior.id : randomUUID();
  lastBehavior = { schemaVersion: 1, id, ...row };
  behavior.put(lastBehavior);
}

function scriptSelection(row) {
  const info = row.selection;
  if (!info || !["local", "generic"].includes(row.source)) return {};
  const reason = allow(info.reason, ["only-rest", "single", "ranked", "rest-variety"]);
  if (!reason || !Number.isSafeInteger(info.candidates) || info.candidates < 1 || typeof info.speechGap !== "boolean") return {};
  const selection = { reason, candidates: info.candidates, speechGap: info.speechGap };
  if (Number.isSafeInteger(info.alternatives) && info.alternatives >= 0) selection.alternatives = info.alternatives;
  return { selection };
}

function recordSchedule(pack, event, lines) {
  if (!schedules || !pack?.id) return;
  const journal = schedules;
  if (event.source === "model") counts[event.status === "accepted" ? "success" : event.status]++;
  const row = { schemaVersion: 1, id: randomUUID(), at: event.at, startsAt: event.startsAt,
    roleId: pack.id, packVersion: pack.version ?? null, source: event.source, status: event.status,
    trigger: event.trigger, reasons: event.reasons, reason: event.reason, ...scriptSelection(event),
    entries: event.entries.map(entry => ({ startMinute: entry.startMinute, kind: entry.kind ?? "idle",
      steps: projectSteps(entry.steps, false, lines) })), playback: {} };
  journal.put(row);
  return (startMinute, result, spoken) => {
    row.playback[startMinute] = { result, at: Date.now(), ...(spoken?.length && { spoken }) };
    journal.put(row);
  };
}

function sharedSchedule(row, roleNumber) {
  const rejection = row.status === "rejected" && (rejectionCodes.has(row.reason) ? row.reason : "invalid_schedule");
  return { at: timestamp(row.at), startsAt: timestamp(row.startsAt), packVersion: version(row.packVersion),
    roleNumber, source: allow(row.source, sources), status: allow(row.status, outcomes),
    trigger: row.source === "model" ? allow(row.trigger, requestTriggers) : identifier(row.trigger),
    reason: allow(row.reason, reasons) ?? (rejection || null), ...scriptSelection(row),
    entries: stepsOf(row.entries, entry => entry && ({ startMinute: number(entry.startMinute),
      kind: identifier(entry.kind), steps: projectSteps(entry.steps, true) })),
    playback: Object.entries(row.playback ?? {}).flatMap(([minute, play]) => {
      const result = allow(play?.result, playbackResults);
      if (!result || !/^\d+(?:\.\d+)?$/.test(minute)) return [];
      return [{ startMinute: Number(minute), result, at: timestamp(play.at),
        spokenChars: stepsOf(play.spoken, speechLength) }];
    }),
  };
}

async function snapshot(tree, activeRoleId) {
  if (!schedules || !behavior) return { events: [], schedules: [], tree: tree ?? null, requests: null };
  const [events, recent] = await Promise.all([behavior.recent(), schedules.recent()]);
  const roleNumbers = new Map(activeRoleId ? [[activeRoleId, 1]] : []);
  const latestPlans = recent.filter(row => row.status === "accepted").slice(-10);
  // Keep the latest outcomes as well, even if none of them produced a plan.
  const retained = new Set([...latestPlans, ...recent.slice(-10)]);
  const planRows = recent.filter(row => retained.has(row)).map(row => {
    if (!roleNumbers.has(row.roleId)) roleNumbers.set(row.roleId, roleNumbers.size + 1);
    return sharedSchedule(row, roleNumbers.get(row.roleId));
  });
  return { events: events.map(entry => behaviorRow(entry)), schedules: planRows,
    tree: tree ?? null, requests: { ...counts } };
}

async function flush() {
  while (schedules?.busy() || behavior?.busy()) {
    const saved = await Promise.all([schedules?.flush(), behavior?.flush()]);
    if (saved.includes(false)) break;
  }
}

module.exports = { configure, recordBehavior, recordSchedule, snapshot, flush,
  busy: () => Boolean(schedules?.busy() || behavior?.busy()) };
