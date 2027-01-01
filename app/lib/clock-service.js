"use strict";

/**
 * ClockService — injectable wall / monotonic clock for autonomy gating.
 *
 * Provides civil calendar helpers and a strict 20-minute quiet window measured
 * on the monotonic clock. Does not call the model.
 *
 * Quiet rule: idle is satisfied only when elapsed monotonic ms > 1200000
 * (exactly 1200000 is NOT enough).
 *
 * Quiet reset call style (default):
 *   clock.onStartup() / clock.onResume() / clock.onUnlock() / clock.markActivity(kind)
 *   or clock.resetQuietTime(reason) — all restart the quiet window from the
 *   current monotonic reading. Gate callers should treat valid() as false until
 *   quiet is satisfied again after any of these.
 */

const { performance } = require("node:perf_hooks");
const { validTimezone, resolveSystemTimezone } = require("./timezone");

const QUIET_THRESHOLD_MS = 1_200_000;
const DEFAULT_JUMP_THRESHOLD_MS = 60_000;

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Parse a civil YYYY-MM-DD strictly. Returns { y, m, d } or null.
 * Rejects month 13, Feb 30, non-leap Feb 29, wrong zero-padding length, etc.
 * Does NOT use Date.UTC rollover for invalid civil dates.
 */
function parseYmd(ymd) {
  const s = String(ymd || "");
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(d)) {
    return null;
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  // Construct at noon UTC, then verify the civil components did not roll over.
  const utc = Date.UTC(y, mo - 1, d, 12, 0, 0);
  const dt = new Date(utc);
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return { y, m: mo, d };
}

/**
 * Civil YYYY-MM-DD addDays (month/year/leap-safe).
 * Rejects invalid input dates (throws). Valid dates cross month/year/leap correctly.
 */
function addDays(localDate, days) {
  const parsed = parseYmd(localDate);
  if (!parsed) {
    throw new Error("addDays expects a valid YYYY-MM-DD civil date");
  }
  const delta = Number(days);
  if (!Number.isFinite(delta)) {
    throw new Error("addDays days must be a number");
  }
  // Noon UTC avoids DST edge cases when treating the civil date as a calendar.
  const utc = Date.UTC(parsed.y, parsed.m - 1, parsed.d + delta, 12, 0, 0);
  const dt = new Date(utc);
  return (
    dt.getUTCFullYear() +
    "-" +
    pad2(dt.getUTCMonth() + 1) +
    "-" +
    pad2(dt.getUTCDate())
  );
}

/** Alias used by topic-lease and calendar-focused callers. */
const addCivilDays = addDays;

const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function formatLocalTimestamp(time) {
  const utcMs = time.utcMs ?? Date.parse(time.utcIso);
  if (!Number.isFinite(utcMs)) return time.localDate || "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: time.timezone,
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(utcMs));
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} (${time.timezone})`;
}

function createClockService(options = {}) {
  const wallNow =
    typeof options.wallNow === "function" ? options.wallNow : () => Date.now();
  const monotonicNow =
    typeof options.monotonicNow === "function"
      ? options.monotonicNow
      : () => performance.now();
  let explicitTimezone = validTimezone(options.timezone);
  const resolveTimezone = () => explicitTimezone ?? resolveSystemTimezone(options.timezoneNow);
  let timezone = resolveTimezone();
  const jumpThresholdMs =
    Number(options.jumpThresholdMs) > 0
      ? Number(options.jumpThresholdMs)
      : DEFAULT_JUMP_THRESHOLD_MS;

  let clockEpoch = 1;
  let forwardJumpEpoch = 0;
  let quietStartedMono = monotonicNow();
  let lastWall = wallNow();
  let lastMono = quietStartedMono;

  function bumpEpoch(reason) {
    clockEpoch += 1;
    return reason || null;
  }

  function observe(wall, mono) {
    const wallDelta = wall - lastWall;
    const monoDelta = mono - lastMono;
    const skew = Math.abs(wallDelta - monoDelta);
    // A normal midnight rollover advances wall and mono together (small skew).
    // Large wall-vs-mono disagreement is an abnormal correction: bump epoch and
    // restart quiet so cross-process / sleep offline time is not counted.
    if (skew > jumpThresholdMs) {
      bumpEpoch("clock-jump");
      if (wallDelta > monoDelta) forwardJumpEpoch = clockEpoch;
      quietStartedMono = mono;
    }
    lastWall = wall;
    lastMono = mono;
    return { jumped: skew > jumpThresholdMs, skew, clockEpoch };
  }

  function syncObserve() {
    const wall = wallNow();
    const mono = monotonicNow();
    const currentTimezone = resolveTimezone();
    if (currentTimezone !== timezone) {
      timezone = currentTimezone;
      bumpEpoch("timezone");
      quietStartedMono = mono;
    }
    const jump = observe(wall, mono);
    return { wall, mono, ...jump };
  }

  let civilFormat, civilTimezone;
  function now() {
    const { wall, mono } = syncObserve();
    if (civilTimezone !== timezone) {
      civilFormat = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit",
        day: "2-digit", weekday: "short", hour: "numeric", hourCycle: "h23" });
      civilTimezone = timezone;
    }
    const date = Object.fromEntries(civilFormat.formatToParts(wall).map(({ type, value }) => [type, value]));
    return {
      utcMs: wall,
      utcIso: new Date(wall).toISOString(),
      timezone,
      localDate: `${date.year}-${date.month}-${date.day}`,
      weekday: WEEKDAY[date.weekday] ?? null,
      localHour: Number(date.hour),
      monoMs: mono,
      clockEpoch,
    };
  }

  function resetQuietTime(reason) {
    const { wall, mono } = syncObserve();
    quietStartedMono = mono;
    lastWall = wall;
    lastMono = mono;
    return { quietStartedMono: mono, reason: reason || null, clockEpoch };
  }

  function onStartup() {
    return resetQuietTime("startup");
  }

  function onResume() {
    return resetQuietTime("resume");
  }

  function onUnlock() {
    return resetQuietTime("unlock");
  }

  function markActivity(kind) {
    return resetQuietTime(kind ? "activity:" + kind : "activity");
  }

  function quietElapsedMs() {
    const { mono } = syncObserve();
    return mono - quietStartedMono;
  }

  function isQuietSatisfied() {
    return quietElapsedMs() > QUIET_THRESHOLD_MS;
  }

  function setTimezone(next) {
    const tz = String(next || "");
    if (!tz) return timezone;
    explicitTimezone = validTimezone(tz);
    syncObserve();
    return timezone;
  }

  function getClockEpoch() {
    return clockEpoch;
  }

  function getTimezone() {
    return timezone;
  }

  function getQuietStartedMono() {
    return quietStartedMono;
  }

  return {
    QUIET_THRESHOLD_MS,
    now,
    resetQuietTime,
    onStartup,
    onResume,
    onUnlock,
    markActivity,
    isQuietSatisfied,
    quietElapsedMs,
    addDays,
    addCivilDays,
    setTimezone,
    getClockEpoch,
    getForwardJumpEpoch: () => forwardJumpEpoch,
    getTimezone,
    getQuietStartedMono,
    localDate() {
      return now().localDate;
    },
    weekday() {
      return now().weekday;
    },
    observeClock() {
      return syncObserve();
    },
  };
}

module.exports = {
  createClockService,
  addDays,
  addCivilDays,
  parseYmd,
  QUIET_THRESHOLD_MS,
  DEFAULT_JUMP_THRESHOLD_MS,
  formatLocalTimestamp,
};
