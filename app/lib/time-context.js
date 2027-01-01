"use strict";

const { t } = require("./i18n");
const { validTimezone, resolveSystemTimezone } = require("./timezone");
const formatters = new Map();

function resolveTimezone(...timezones) {
  const zone = timezones.find((timezone) => timezone != null && timezone !== "");
  return validTimezone(zone) ?? resolveSystemTimezone();
}

function formatMinute(value, timezone) {
  const snapshot = value && !(value instanceof Date) && typeof value === "object" ? value : null;
  const source = snapshot ? snapshot.utcMs ?? snapshot.utcIso : value;
  // Old date-only records carry no known hour or minute.
  if (typeof source === "string" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(source)) return null;
  if (source == null) return null;
  const date = new Date(source);
  if (!Number.isFinite(date.getTime())) return null;
  const zone = resolveTimezone(timezone, snapshot?.timezone);
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en", { timeZone: zone, year: "numeric", month: "2-digit",
      day: "2-digit", weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    if (formatters.size >= 16) formatters.delete(formatters.keys().next().value);
    formatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day} (${parts.weekday}) ${parts.hour}:${parts.minute}`;
}

function historyMinute(row, timezone) {
  return formatMinute(row.contextMeta?.at ?? row.at ?? row.ts ?? row.time,
    row.contextMeta?.timezone || row.timezone || timezone);
}

function currentTimeMessage(now) {
  const minute = formatMinute(now);
  return { role: "system", content: `Local time: ${minute || formatMinute(new Date())}` };
}

const stateText = (key, params) => t(key, params, "en");

function petSelfContext(state, now) {
  if (!state) return "";
  const { inNest, held, lastMeal } = state;
  const nest = inNest == null ? stateText("pet.context.unknown") : inNest ? stateText("pet.context.in_nest") : stateText("pet.context.outside_nest");
  const grip = held == null ? stateText("pet.context.unknown") : held ? stateText("pet.context.held") : stateText("pet.context.not_held");
  let meal = stateText("pet.context.no_meal");
  const utcMs = now?.utcMs ?? Number(now);
  if (lastMeal?.name && Number.isFinite(lastMeal.at) && Number.isFinite(utcMs)) {
    const minutes = Math.max(0, Math.floor((utcMs - lastMeal.at) / 60_000));
    const age = minutes >= 1440 ? stateText("pet.context.days_ago", { count: Math.floor(minutes / 1440) })
      : minutes >= 60 ? stateText("pet.context.hours_ago", { count: Math.floor(minutes / 60) })
      : minutes >= 1 ? stateText("pet.context.minutes_ago", { count: minutes }) : stateText("pet.context.just_now");
    meal = stateText("pet.context.meal", { food: lastMeal.name, age });
  }
  return stateText("pet.context.self", { nest, grip, meal });
}

function withCurrentTime(messages, now, petState) {
  const time = currentTimeMessage(now);
  const self = petSelfContext(petState, now);
  if (self) time.content += `\n${self}`;
  const [first, ...rest] = messages;
  if (first?.role !== "system" || typeof first.content !== "string") return [time, ...messages];
  return [{ ...first, content: `${first.content}\n${time.content}` }, ...rest];
}

module.exports = { resolveTimezone, formatMinute, historyMinute, currentTimeMessage, withCurrentTime };
