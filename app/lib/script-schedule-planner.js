"use strict";

const { createFreshness, sameOwner, validOwner } = require("./freshness");
const { formatLocalTimestamp } = require("./clock-service");
const { capabilityTable, factsFor } = require("./capability-table");
const { buildSchema, validateSchedule } = require("./script-library");
const { SPEECH_GAP_MS, ACTIVITY_INTERVAL_MS } = require("./script-picker");
const { controls, primitives } = require("./script-steps");

const MINUTE = 60_000;
const WINDOW_MINUTES = 120;
const WINDOW_MS = WINDOW_MINUTES * MINUTE;
const START_TOLERANCE_MS = MINUTE;
const RESCHEDULE_GAP_MS = 3 * MINUTE;
const FAILURE_COOLDOWN_MS = 10 * MINUTE;
const GREET_WINDOW_MS = 5 * MINUTE;
const VALIDATION_RETRIES = 2;
const SUMMARY_LIMIT = 2_000;
const FACT_KEYS = [...Object.keys(factsFor(capabilityTable, "schedule")), "event", "localDate"];

const cleanText = value => typeof value === "string" ? value.trim() : "";
const records = value => Array.isArray(value) ? value : [];
const noop = () => {};

function activityLevel(settings) {
  const level = settings?.petIdleActivity;
  return typeof level === "string" && Object.hasOwn(SPEECH_GAP_MS, level) ? level : "balanced";
}

function scheduleRhythm(settings) {
  const level = activityLevel(settings);
  const speechMinutes = SPEECH_GAP_MS[level] / MINUTE;
  const activitySeconds = ACTIVITY_INTERVAL_MS[level].map(ms => ms / 1_000);
  const [min, max] = activitySeconds;
  return { speechMinutes, activitySeconds,
    prompt: `Current settings suggest saying a line about every ${speechMinutes} minutes, with a little activity every ${min}–${max} seconds. Adapt to the situation.` };
}

function hasScheduleKey(settings) {
  return settings?.deepseekEnabled === true && cleanText(settings.deepseekApiKey) !== "";
}

function canRequestSchedule(settings) {
  return settings?.autonomyEnabled !== false && hasScheduleKey(settings);
}

function normalizeRescheduleReason(value, onLog = noop) {
  const chars = Array.from(cleanText(value));
  if (chars.length > 80) onLog({ kind: "script_reschedule_reason_truncated", originalLength: chars.length });
  return chars.slice(0, 80).join("");
}

// Both inputs are oldest-first. When timestamps are missing, alternate the two feeds.
function recentSummaries(events, dialogue) {
  const select = (values, limit) => records(values).slice(-limit).map(row => ({
    text: cleanText(typeof row === "string" ? row : row?.text),
    at: Number.isFinite(row?.at) ? row.at : null,
  })).filter(row => row.text);
  const eventRows = select(events, 20), dialogueRows = select(dialogue, 6);
  const recentEvents = [], recentDialogue = [];
  let left = SUMMARY_LIMIT, preferEvent = true;
  while (left && (eventRows.length || dialogueRows.length)) {
    const event = eventRows.at(-1), turn = dialogueRows.at(-1);
    const useEvent = !turn || Boolean(event && (event.at !== null && turn.at !== null ? event.at >= turn.at : preferEvent));
    const row = (useEvent ? eventRows : dialogueRows).pop();
    const chars = Array.from(row.text).slice(0, left);
    (useEvent ? recentEvents : recentDialogue).push(chars.join(""));
    left -= chars.length;
    preferEvent = !useEvent;
  }
  return { recentEvents: recentEvents.reverse(), recentDialogue: recentDialogue.reverse() };
}

function scheduleFacts(facts) {
  const result = {};
  for (const key of FACT_KEYS) {
    const value = facts?.[key];
    if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) {
      result[key] = value;
    } else if (key === "playedToday" && Array.isArray(value)) {
      result[key] = value.filter(tag => typeof tag === "string");
    }
  }
  return result;
}

/** clock is a clock-service.now() snapshot. Keep kind and validation options as client metadata. */
function buildScheduleRequest({ kind = "renewal", roleCard, persona, library, oldSchedule, clock, facts,
  events, dialogue, reason, reasons, settings, vocabulary = library?.vocabulary, space = facts?.space,
  locale = "zh", reachable, durations, flavor, delayMinutes } = {}, { onLog = noop } = {}) {
  if (kind !== "initial" && kind !== "renewal") throw new TypeError("Expected initial or renewal");
  const examples = new Set();
  for (const line of records(library?.lines)) {
    const text = cleanText(line?.[locale]) || cleanText(line?.zh) || cleanText(line?.en);
    if (text) examples.add(text);
    if (examples.size === 6) break;
  }
  const normalizedReasons = [...new Set([reason, ...records(reasons)]
    .map(value => normalizeRescheduleReason(value, onLog)).filter(Boolean))];
  const validation = { space, locale, reachable, durations };
  const schema = vocabulary ? buildSchema(vocabulary, { ...validation, target: "schedule", controls, flavor }) : null;
  if (schema && delayMinutes !== undefined) {
    const entries = schema.properties.entries;
    entries.maxItems = 1;
    delete entries.items.properties.kind;
    entries.items.properties.startMinute = { type: "integer", enum: [delayMinutes] };
  }
  return {
    kind, vocabulary: vocabulary ?? null, schema, validation,
    input: {
      roleCard: structuredClone(roleCard ?? null), persona: cleanText(persona), toneExamples: [...examples],
      oldSchedule: structuredClone(oldSchedule ?? { played: [], playing: null, unplayed: [] }),
      currentTime: clock ? formatLocalTimestamp(clock) : null, facts: scheduleFacts(facts),
      ...recentSummaries(events, dialogue), ...(delayMinutes !== undefined && { delayMinutes }), rhythm: scheduleRhythm(settings).prompt,
      ...(normalizedReasons.length ? { reason: normalizedReasons.join("\n") } : {}),
    },
  };
}

// There is one optional reservation for the active role. Neither a future
// reservation nor a model call owns the player's idle time.
function createSchedulePlanner({ onLog = noop, freshness = createFreshness({ onStaleDrop: onLog }), openingGreeting } = {}) {
  let roleId, visibleAt, greet, queued, inFlight, reserved, playing, played, availableAt;
  let playId = 0;

  function cancelRequest() {
    if (inFlight) freshness.bump("schedule", inFlight.ticket.owner.roleId);
    queued = inFlight = null;
  }

  function resetRole(nextRole, opening) {
    cancelRequest();
    roleId = nextRole;
    visibleAt = opening?.visibleAt ?? null;
    greet = !opening?.spoken;
    reserved = playing = null;
    played = [];
    availableAt = -Infinity;
  }
  resetRole(openingGreeting?.roleId ?? null, openingGreeting);

  function observe({ nowMs, owner, visible, settings, quiet }) {
    if (!Number.isFinite(nowMs)) throw new TypeError("Expected nowMs in milliseconds");
    if (validOwner(owner) && owner.roleId !== roleId) resetRole(owner.roleId);
    if ((inFlight && !sameOwner(inFlight.ticket.owner, owner)) || (queued && !sameOwner(queued.owner, owner))) cancelRequest();
    if (!canRequestSchedule(settings) || quiet) {
      cancelRequest();
      reserved = playing = null;
      played = [];
      availableAt = -Infinity;
    }
    if (validOwner(owner) && visible && visibleAt === null) visibleAt = nowMs;
    if (quiet || (visibleAt !== null && nowMs >= visibleAt + GREET_WINDOW_MS)) greet = false;
    if (reserved && nowMs >= reserved.startAt + START_TOLERANCE_MS) reserved = null;
    if (queued && nowMs >= queued.startAt) queued = null;
  }

  function requestReschedule({ reason, delayMinutes }, context, validated) {
    observe(context);
    const { nowMs, owner, visible, settings, quiet } = context;
    const normalized = normalizeRescheduleReason(reason, onLog);
    if (!normalized || !Number.isInteger(delayMinutes) || delayMinutes < 1 || delayMinutes > WINDOW_MINUTES ||
        !visible || quiet || !validOwner(owner) || !canRequestSchedule(settings) ||
        queued || inFlight || reserved || playing || nowMs < availableAt) return false;
    availableAt = nowMs + RESCHEDULE_GAP_MS;
    played = played.filter(entry => entry.startAt >= nowMs - WINDOW_MS);
    if (validated) {
      reserved = { ...validated.entry, startAt: nowMs + delayMinutes * MINUTE,
        reportPlayback: validated.report(normalized) };
      return true;
    }
    queued = { owner: { ...owner }, request: { kind: "renewal", startedAt: nowMs, delayMinutes,
      reasons: [normalized], oldSchedule: { played, playing: null, unplayed: [] }, attempt: 1 },
      startAt: nowMs + delayMinutes * MINUTE };
    return true;
  }

  function send(request, owner, actions) {
    const ticket = freshness.issue("schedule", owner);
    inFlight = { request, ticket };
    actions.push({ type: "request", ...structuredClone(request), ticket });
  }

  function advance({ nowMs, owner, visible, canPlay = true, quiet }, actions = []) {
    const ready = visible && !quiet && validOwner(owner);
    if (ready && queued) {
      send(queued.request, owner, actions);
      queued = null;
    }
    const due = reserved && nowMs >= reserved.startAt;
    if (ready && canPlay && !playing) {
      if (greet) {
        actions.push({ type: "local-greet" });
        greet = false;
      } else if (due) {
        const { reportPlayback, ...entry } = reserved;
        reserved = null;
        playing = { ...entry, id: ++playId, stepIndex: 0 };
        actions.push({ type: "play", entry: structuredClone(playing),
          ...(reportPlayback && { reportPlayback: result => reportPlayback(entry.startMinute, result) }) });
      }
    }
    return { actions, idleSource: due || playing ? "schedule" : "local",
      nextWakeAt: reserved ? reserved.startAt + (due ? START_TOLERANCE_MS : 0) : null };
  }

  function settle(ticket, result, context, report = noop) {
    observe(context);
    const actions = [];
    const request = inFlight?.ticket === ticket ? inFlight.request : null;
    const current = freshness.isCurrent(ticket, context.owner);
    if (request) inFlight = null;
    const startAt = request && request.startedAt + request.delayMinutes * MINUTE;
    if (!request || !current || context.nowMs >= startAt) {
      report("rejected", "stale");
      return advance(context);
    }
    const submitted = result?.failed ? null : result?.schedule;
    const checked = result?.failed ? null : validateSchedule(submitted, result?.vocabulary ?? { surfaces: {} },
      { ...result?.validation, kind: request.kind, windowMinutes: WINDOW_MINUTES });
    const entries = checked?.schedule?.entries;
    if (checked?.ok && (submitted.entries.length !== 1 || entries.length !== 1 ||
        entries[0].startMinute !== request.delayMinutes ||
        !Array.from(primitives(entries[0].steps)).some(([step]) => step.op !== "wait"))) {
      checked.ok = false;
      checked.errors.push({ path: "entries", code: "invalid_schedule", message: "Provide one scene at delayMinutes with an action or line, not only waits." });
    }
    if (checked?.ok) {
      const reportPlayback = report("accepted", "validated", entries);
      reserved = { ...structuredClone(entries[0]), startAt, reportPlayback };
    } else {
      if (checked) report("rejected", checked.errors[0]?.code ?? "invalid_schedule");
      else report("failed", result?.failure ?? "transport");
      if (checked && request.attempt <= VALIDATION_RETRIES) {
        send({ ...request, attempt: request.attempt + 1, errors: checked.errors }, context.owner, actions);
        return advance(context, actions);
      }
      availableAt = context.nowMs + FAILURE_COOLDOWN_MS;
    }
    onLog({ kind: "script_schedule_result", entries: checked?.ok ? 1 : 0,
      trigger: "request_reschedule", fallback: !checked?.ok });
    return advance(context, actions);
  }

  function tick(context) {
    observe(context);
    return advance(context);
  }

  function progress(id, stepIndex) {
    if (playing?.id !== id || !Number.isInteger(stepIndex) || stepIndex < 0) return false;
    playing.stepIndex = stepIndex;
    return true;
  }

  function finish(id, context) {
    observe(context);
    if (playing?.id === id) {
      played.push(playing);
      playing = null;
    }
    return advance(context);
  }

  return { tick, settle, progress, finish, requestReschedule,
    reservedStart: () => reserved?.startAt,
    reservationStatus: () => reserved || playing ? "reserved" : queued || inFlight ? "preparing" : "unavailable",
    getOpeningGreeting: () => ({ roleId, visibleAt }),
    hasRequest: ticket => inFlight?.ticket === ticket };
}

module.exports = { buildScheduleRequest, createSchedulePlanner, hasScheduleKey, canRequestSchedule,
  normalizeRescheduleReason, scheduleRhythm };
