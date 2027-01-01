"use strict";

const CATEGORIES = Object.freeze({ user: "User interaction", local: "Local activity", env: "Environment and state", command: "Model command result" });
const groups = {
  user: ["poke", "pet_head", "drop", "throw", "call_out", "hover"],
  local: ["return_wallpaper", "leave_wallpaper", "fall_asleep", "wake_up", "walk", "look_around", "emote", "short_action", "ate_food"],
  env: ["fullscreen_enter", "fullscreen_exit", "long_idle", "space_moved", "focus_change", "script_stale_dropped",
    "script_schedule_result", "script_reschedule_requested", "script_reschedule_reason_truncated", "script_schedule_playback_failed"],
  command: ["action_done", "move_done", "interrupted_by_pickup", "interrupted_other", "space_move_result"],
};
const quiet = new Set(["hover", "walk", "look_around", "emote", "short_action", "focus_change"]);
const merging = new Set(["poke", "pet_head", ...quiet]);
const KINDS = Object.freeze(Object.fromEntries(Object.entries(groups).flatMap(([category, kinds]) =>
  kinds.map(kind => [kind, Object.freeze({ category, model: !quiet.has(kind) && !kind.startsWith("script_"),
    page: category !== "env" && kind !== "ate_food", merge: merging.has(kind) })]))));
const PAGE_KINDS = Object.freeze(Object.keys(KINDS).filter(kind => KINDS[kind].page));

function normalizeEvent(raw) {
  if (!raw || typeof raw.kind !== "string" || !Object.hasOwn(KINDS, raw.kind)) return { ok: false, reason: "kind" };
  const event = { kind: raw.kind };
  if (raw.kind === "script_stale_dropped") {
    const ticketSeq = raw.ticketSeq ?? raw.seq;
    if (!["chat", "event", "schedule"].includes(raw.channel) || !Number.isSafeInteger(ticketSeq) || ticketSeq < 1) {
      return { ok: false, reason: "ticket" };
    }
    return { ok: true, event: { ...event, channel: raw.channel, ticketSeq } };
  }
  if (raw.kind === "script_schedule_result") {
    const { entries, trigger, fallback } = raw;
    if (!Number.isInteger(entries) || entries < 0 || entries > 40 || typeof fallback !== "boolean" ||
        !["initial", "renewal", "settings_changed", "request_reschedule"].includes(trigger)) return { ok: false, reason: "schedule" };
    return { ok: true, event: { ...event, entries, trigger, fallback } };
  }
  if (raw.kind === "script_reschedule_reason_truncated") {
    if (!Number.isSafeInteger(raw.originalLength) || raw.originalLength <= 80) return { ok: false, reason: "length" };
    return { ok: true, event: { ...event, originalLength: raw.originalLength } };
  }
  for (const key of ["reflex", "detail"]) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string") return { ok: false, reason: "type" };
    if (/[\u0000-\u001f\u007f]/.test(raw[key])) return { ok: false, reason: "text" };
    const value = raw[key].trim();
    if (value.length > 80) return { ok: false, reason: "length" };
    if (value && key === "detail" && KINDS[raw.kind].category !== "command") return { ok: false, reason: "detail" };
    if (value) event[key] = value;
  }
  if (raw.asleep !== undefined) {
    if (typeof raw.asleep !== "boolean") return { ok: false, reason: "type" };
    event.asleep = raw.asleep;
  }
  if (raw.space !== undefined) {
    if (!["desktop", "wallpaper"].includes(raw.space)) return { ok: false, reason: "type" };
    event.space = raw.space;
  }
  if (raw.position !== undefined) {
    if (!Number.isFinite(raw.position) || raw.position < 0 || raw.position > 1) return { ok: false, reason: "position" };
    event.position = raw.position;
  }
  return { ok: true, event };
}

const descriptions = {
  drop: "The user picked you up and put you down", throw: "The user picked you up and threw you", call_out: "The user double-clicked the desktop to call you out",
  hover: "The user hovered over you", return_wallpaper: "You returned to the wallpaper", leave_wallpaper: "You came out of the wallpaper",
  fall_asleep: "You fell asleep", wake_up: "You woke up", walk: "You took a couple of steps", look_around: "You looked around",
  emote: "You made an expression", short_action: "You made a small gesture", fullscreen_enter: "An app entered full screen",
  fullscreen_exit: "Full screen ended", long_idle: "No one interacted with you for a long time", space_moved: "A settings change moved you to another space",
  focus_change: "Window focus changed", action_done: "You finished the action", move_done: "You reached your destination",
  interrupted_by_pickup: "The user picked you up mid-walk", interrupted_other: "Something interrupted your action",
  space_move_result: "Your move between spaces produced a result",
};
function describe(entry) {
  const { kind, count, asleep, reflex, detail, category } = entry;
  let text = descriptions[kind];
  if (kind === "poke") text = asleep
    ? (count > 1 ? `The user poked you ${count} times while you slept` : "The user poked you awake")
    : (count > 1 ? `The user poked you ${count} times` : "The user poked you once");
  if (kind === "pet_head") text = count > 1 ? `The user patted your head ${count} times` : "The user patted your head";
  if (kind === "fall_asleep" && reflex) return `You ${reflex}`;
  if (kind === "ate_food") return require("./i18n").t("food.context.ate", { food: reflex }, "en");
  if (category === "command" && detail) text += ` (${detail})`;
  if (reflex) text += `, and you ${reflex}`;
  if (entry.position !== undefined) text += `, horizontal position ${entry.position.toFixed(2)}`;
  return text;
}
const pad = value => String(value).padStart(2, "0");
const dayOf = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function createBehaviorLog({ now = Date.now, capacity = 200, mergeWindowMs = 2500, mergeSpanMs = 60000, maxForModel = 20 } = {}) {
  if (!Number.isInteger(capacity) || capacity < 1 || !Number.isInteger(maxForModel) || maxForModel < 1 ||
      !Number.isFinite(mergeWindowMs) || mergeWindowMs < 0 || !Number.isFinite(mergeSpanMs) || mergeSpanMs < 0 ||
      typeof now !== "function") throw new TypeError("Invalid behavior log options");
  let packId, entries, seq, sentSeq, stampedDay, lastScriptPoke;
  let epoch = 0;
  function reset() { epoch++; packId = null; entries = []; seq = 0; sentSeq = 0; stampedDay = null; lastScriptPoke = false; }
  reset();
  function record(id, raw, extra = {}) {
    if (typeof id !== "string" || !id.trim()) return { ok: false, reason: "pack" };
    const normalized = normalizeEvent(raw);
    if (!normalized.ok) return normalized;
    const contextual = normalizeEvent({ asleep: extra.asleep, space: extra.space, ...normalized.event });
    if (!contextual.ok) return contextual;
    if (packId !== id) { reset(); packId = id; }
    const event = contextual.event, at = now(), info = KINDS[event.kind];
    const last = entries.at(-1);
    // Only the host can mark a consumed poke. Keep that distinction out of
    // the entry but start a fresh count when the next click can wake the model.
    const scriptPoke = event.kind === "poke" && extra.scriptPoke === true;
    if (info.merge && scriptPoke === lastScriptPoke && !last?.frozen && last?.kind === event.kind &&
        last.space === event.space && last.seq > sentSeq && at >= last.lastAt &&
        at - last.lastAt <= mergeWindowMs && at - last.at <= mergeSpanMs && Boolean(last.asleep) === Boolean(event.asleep)) {
      last.count++; last.lastAt = at;
      if (event.reflex) last.reflex = event.reflex;
      if (event.position !== undefined) last.position = event.position;
      last.text = describe(last);
      return { ok: true, stored: true, entry: { ...last } };
    }
    if (entries.length === capacity) {
      const quietIndex = entries.findIndex(item => !item.model);
      if (quietIndex === -1 && !info.model) return { ok: true, stored: false };
      entries.splice(quietIndex === -1 ? 0 : quietIndex, 1);
    }
    const entry = { ...event, seq: ++seq, at, lastAt: at, category: info.category, count: 1, model: info.model };
    entry.text = describe(entry);
    entries.push(entry);
    lastScriptPoke = scriptPoke;
    return { ok: true, stored: true, entry: { ...entry } };
  }
  function peekForModel() {
    const eligible = entries.filter(entry => entry.seq > sentSeq && entry.model).sort((a, b) => a.at - b.at || a.seq - b.seq);
    const selected = eligible.slice(-maxForModel), lines = [];
    let lastDay = stampedDay;
    for (const entry of selected) {
      entry.frozen = true;
      const date = new Date(entry.at), day = dayOf(date);
      const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
      const prefix = lastDay !== day ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()]} ` : "";
      lines.push(`[${prefix}${time}] ${entry.text}`);
      lastDay = day;
    }
    return { packId, epoch, seq: selected.reduce((max, entry) => Math.max(max, entry.seq), sentSeq), lines,
      dropped: eligible.length - selected.length, lastDay };
  }
  function commitForModel(arg) {
    if (!arg || typeof arg !== "object" || arg.packId !== packId || arg.epoch !== epoch ||
        !Number.isSafeInteger(arg.seq) || arg.seq < sentSeq || arg.seq > seq) return { ok: false };
    sentSeq = Math.max(sentSeq, arg.seq);
    if (typeof arg.lastDay === "string") stampedDay = arg.lastDay;
    return { ok: true };
  }
  function recentForSchedule() {
    return entries.filter(entry => entry.model).slice(-20)
      .map(entry => ({ text: entry.text, at: entry.lastAt }));
  }
  return { record, reset, peekForModel, commitForModel, recentForSchedule, get packId() { return packId; } };
}

module.exports = { createBehaviorLog, KINDS, PAGE_KINDS, CATEGORIES, normalizeEvent };
