"use strict";
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const durable = require("./durable-json");
const { isSafeRoleId, escapeRoleIdCase } = require("./safe-path");

const kinds = ["ball", "wand"], variants = [1, 2, 3, 4];
const bloomAt = i => i === 0 ? 4 : 9;
function stage(step, i) {
  if (step === null || !i || step <= 1) return step;
  return step < 6 ? 2 : step < 9 ? 3 : 4;
}
const rules = Object.freeze({ minutes: 30, hits: 24, gap: 4,
  days: Object.freeze(["1-1", "2-14", "5-5", "10-31", "12-25"]) });
const atMost = (n, max) => Number.isInteger(n) && n >= 0 && n <= max;
const fraction = n => Number.isFinite(n) && n >= 0 && n <= 1;
function initial() {
  return { version: 2, days: Array(6).fill(null), pin: null, arrival: null, ball: [0], wand: [0], selected: { ball: 0, wand: 0 }, holiday: "",
    companion: 0, contacts: 0, pot: null, flower: 0, growth: [0, null, null, null, null, null] };
}
function shape(s, limit) {
  return !!s && kinds.every(k => Array.isArray(s[k]) && s[k][0] === 0 &&
    s[k].every(i => atMost(i, 4)) && new Set(s[k]).size === s[k].length && s[k].includes(s.selected?.[k])) &&
    typeof s.holiday === "string" && /^(?:\d{4}-\d{1,2}-\d{1,2})?$/.test(s.holiday) &&
    atMost(s.companion, rules.minutes * 60) && atMost(s.contacts, rules.hits) && atMost(s.flower, 5) &&
    (s.pot === null || (fraction(s.pot?.x) && fraction(s.pot?.y))) &&
    Array.isArray(s.growth) && s.growth.length === 6 && s.growth.every((n, i) => n === null || atMost(n, limit(i))) &&
    s.growth[0] !== null && s.growth[s.flower] !== null;
}
function valid(s) {
  return s?.version === 2 && shape(s, bloomAt) &&
    Array.isArray(s.days) && s.days.length === 6 &&
    s.days.every((day, i) => day === null || (s.growth[i] > 0 && Number.isInteger(day) && Math.abs(day) <= 1e8)) &&
    (s.pin === null || (atMost(s.pin, 5) && s.growth[s.pin] === bloomAt(s.pin))) &&
    (s.arrival === null || (atMost(s.arrival, 5) && s.growth[s.arrival] === 0 && s.growth[s.flower] === bloomAt(s.flower)));
}
function migrate(old) {
  // 300 seconds per old stage. Distribute progress inside the same named
  // stage, including the last bud step immediately before flowering.
  const growth = old.growth.map((seconds, i) => {
    if (seconds === null) return null;
    const bucket = Math.floor(seconds / 300);
    if (!i || bucket < 2) return bucket;
    if (bucket === 4) return 9;
    const [start, length] = bucket === 2 ? [2, 4] : [6, 3];
    return start + Math.floor((seconds % 300) * length / 300);
  });
  return { ...old, version: 2, days: Array(6).fill(null), pin: null, arrival: null, growth };
}
// Local calendar labels, not elapsed 24-hour periods (DST, midnight).
function visit(s, date) {
  const i = s.flower, from = s.growth[i], limit = bloomAt(i);
  if (!s.pot || from == null || from >= limit) return null;
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
  const previous = s.days[i];
  if (!Number.isInteger(day) || (previous !== null && day <= previous)) return null;
  s.days[i] = day;
  const to = Math.min(limit, from + (previous === null ? 1 : Math.min(2, day - previous)));
  s.growth[i] = to;
  if (to === limit) {
    const seed = s.growth.indexOf(null);
    if (seed !== -1) {
      s.growth[seed] = 0;
      s.arrival = seed;
    }
  }
  return { index: i, from, to, seed: s.arrival };
}
function hasAllToys(s) {
  return kinds.every(kind => variants.every(i => s[kind].includes(i)));
}
function unlock(s, random) {
  const pool = kinds.flatMap(kind => variants.filter(i => !s[kind].includes(i)).map(index => ({ kind, index })));
  if (!pool.length) return;
  const gift = pool[Math.floor(random() * pool.length)];
  s[gift.kind].push(gift.index);
  return gift;
}
// Only count observed time. Sleeping the PC or changing the clock never creates a debt.
function advance(s, event, { random = Math.random, date = new Date(), seconds = 0 } = {}) {
  const gifts = [];
  if (event === "tick" && atMost(seconds, 30)) {
    const day = (date.getMonth() + 1) + "-" + date.getDate();
    const key = date.getFullYear() + "-" + day;
    if (rules.days.includes(day) && s.holiday !== key) {
      s.holiday = key;
      gifts.push(unlock(s, random));
    }
    s.companion += seconds;
    if (s.companion >= rules.minutes * 60) { s.companion -= rules.minutes * 60; gifts.push(unlock(s, random)); }
  } else if (event === "contact" && ++s.contacts >= rules.hits) {
    s.contacts = 0;
    gifts.push(unlock(s, random));
  }
  return gifts.filter(Boolean);
}
function openCollection({ directory, role, current, notify, io = durable }) {
  if (!isSafeRoleId(role)) throw new Error("Invalid play owner");
  const id = escapeRoleIdCase(role);
  const legacy = path.join(directory, "play-" + id + ".json");
  const file = path.join(directory, "garden-" + id + ".json");
  let data = initial(), writable = true, dirty = false, reported = false;
  function load(source) {
    let raw;
    try { raw = io.readDecoded(source, 8192); }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
    let saved;
    try { if (raw.ok) saved = JSON.parse(raw.text); } catch { /* preserve original */ }
    if (source === file && valid(saved)) data = saved;
    else if (source === legacy && saved?.version === 1 && shape(saved, () => 1200)) {
      if (current() !== role) throw new Error("Stale collection");
      // The old executable keeps its own file. A separate byte-for-byte
      // backup also survives playing in that executable after a downgrade.
      fs.copyFileSync(legacy, legacy + ".before-garden-" + randomUUID(), fs.constants.COPYFILE_EXCL);
      data = migrate(saved);
      io.writeAtomic(file, JSON.stringify(data), { sync: true });
    } else if (saved?.version > (source === legacy ? 1 : 2)) {
      writable = false;
      notify("readonly", source);
    } else notify("backup", io.quarantine(source));
    return true;
  }
  let reading = file;
  try {
    if (!load(file)) { reading = legacy; load(legacy); }
  } catch {
    writable = false;
    notify("readonly", reading);
  }
  function commit(next) {
    if (!writable || current() !== role) return false;
    try {
      io.writeAtomic(file, JSON.stringify(next), { sync: next !== data });
      if (next !== data) Object.assign(data, next);
      dirty = reported = false;
      return true;
    } catch {
      if (!reported) notify("write", file);
      reported = true;
      return false;
    }
  }
  return { data, writable, commit, flush: () => dirty && commit(data), mark() { dirty = true; } };
}
module.exports = { initial, valid, hasAllToys, advance, openCollection, visit, stage, bloomAt, rules };
