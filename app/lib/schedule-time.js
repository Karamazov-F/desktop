"use strict";

const { parseYmd } = require("./clock-service");
const HOUR_MS = 3_600_000;
const formatters = new Map();

function isLocalMinute(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) &&
    parseYmd(value.slice(0, 10)) !== null;
}

function isTimezone(value) {
  if (typeof value !== "string" || !value || value.length > 80) return false;
  try { formatter(value); return true; }
  catch { return false; }
}

function formatter(timeZone) {
  if (formatters.has(timeZone)) return formatters.get(timeZone);
  const format = new Intl.DateTimeFormat("en", {
    timeZone, calendar: "iso8601", numberingSystem: "latn", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  if (formatters.size >= 64) formatters.delete(formatters.keys().next().value);
  formatters.set(timeZone, format);
  return format;
}

function localParts(utcMs, timeZone) {
  return Object.fromEntries(formatter(timeZone).formatToParts(utcMs).map(({ type, value }) => [type, value]));
}

function zoneOffset(utcMs, timeZone) {
  const { year, month, day, hour, minute, second } = localParts(utcMs, timeZone);
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)) - utcMs;
}

function localMinuteToUtc(local, timeZone) {
  const wall = Date.parse(local + ":00Z");
  const before = zoneOffset(wall - 36 * HOUR_MS, timeZone);
  const after = zoneOffset(wall + 36 * HOUR_MS, timeZone);
  if (before === after) return wall - before;
  // Use the earlier instant in a repeated hour. In a skipped hour, advance
  // by the gap, preserving the minute (Temporal's compatible rule).
  const early = wall - Math.max(before, after);
  return zoneOffset(early, timeZone) === wall - early ? early : wall - Math.min(before, after);
}

// Stored dates have minute precision and a repeated local minute maps to its
// earlier occurrence. Skip any such minutes that would fire before the deadline.
function minuteAtOrAfter(utcMs, timeZone) {
  for (let cursor = Math.ceil(utcMs / 60000) * 60000; ; cursor += 60000) {
    const { year, month, day, hour, minute } = localParts(cursor, timeZone);
    const local = year + "-" + month + "-" + day + "T" + hour + ":" + minute;
    if (localMinuteToUtc(local, timeZone) >= utcMs) return local;
  }
}

function latestOccurrence(event, utcMs) {
  const baseYear = Number(event.at.slice(0, 4));
  const inYear = year => {
    let date = String(year).padStart(4, "0") + event.at.slice(4, 10);
    if (date.endsWith("-02-29") && !parseYmd(date)) date = date.slice(0, -2) + "28";
    const local = date + event.at.slice(10);
    return { date, local, utcMs: localMinuteToUtc(local, event.timezone) };
  };
  const year = event.yearly ? Number(localParts(utcMs, event.timezone).year) : baseYear;
  if (year < baseYear) return null;
  let occurrence = inYear(year);
  if (event.yearly && occurrence.utcMs > utcMs && year > baseYear) occurrence = inYear(year - 1);
  return occurrence.utcMs <= utcMs && occurrence.utcMs >= Date.parse(event.createdAt) ? occurrence : null;
}

module.exports = { isLocalMinute, isTimezone, localMinuteToUtc, minuteAtOrAfter, latestOccurrence };
