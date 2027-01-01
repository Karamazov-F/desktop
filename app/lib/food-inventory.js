"use strict";

const fs = require("node:fs");
const path = require("node:path");
const durable = require("./durable-json");
const { parseYmd } = require("./clock-service");
const { getFood, drawFood, dropRules } = require("./food-catalog");
const { isSafeRoleId } = require("./safe-path");

const VERSION = 2;
const CHECKPOINT_MS = 30_000;
const MAX_FILE_BYTES = 1024 * 1024;
const STOCK_FILE = "food-inventory-v2.json";
const LEGACY_FILE = "food-inventory.json";
const GIFT_FILE = "food-birthday-gift.json";
const birthdayMarker = { version: 1, handled: true };
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const threshold = draws => draws === 0 ? dropRules.firstAfterMs : dropRules.nextAfterMs;

function dateKey(epochMs) {
  const local = new Date(epochMs);
  return [local.getFullYear(), local.getMonth() + 1, local.getDate()].map(part => String(part).padStart(2, "0")).join("-");
}

function emptyDay(date) { return { date, draws: 0, elapsedMs: 0, earned: {}, eaten: {}, eatenByRole: {} }; }
function profile(date, gift) {
  return { version: VERSION, stock: gift ? { [dropRules.birthdayGift]: 1 } : {}, misses: 0, day: emptyDay(date) };
}

function validCounts(counts, allowed) {
  return isObject(counts) && Object.entries(counts).every(([id, count]) => allowed(getFood(id)) && isCount(count));
}

function validInventory(data) {
  const day = data?.day;
  return validCounts(data?.stock, item => item && item.acquisition !== "unlimited") &&
    isCount(data.misses) &&
    isObject(day) && parseYmd(day.date) !== null &&
    isCount(day.draws) && isCount(day.elapsedMs) &&
    validCounts(day.earned, item => item?.acquisition === "drop") && validCounts(day.eaten, Boolean);
}

function validRoleCounts(counts) {
  return isObject(counts) && Object.entries(counts).every(([id, eaten]) => isSafeRoleId(id) && validCounts(eaten, Boolean));
}

function read(file, io, version, valid) {
  let decoded;
  try { decoded = io.readDecoded(file, MAX_FILE_BYTES); }
  catch (error) {
    return { status: error.code === "ENOENT" ? "missing" : error.code === "FILE_TOO_LARGE" ? "too-large" : "inaccessible" };
  }
  let value;
  try { if (decoded.ok) value = JSON.parse(decoded.text); } catch { /* keep the original for recovery */ }
  if (isObject(value) && Number.isSafeInteger(value.version) && value.version > version) return { status: "newer" };
  return isObject(value) && value.version === version && valid(value) ? { status: "ok", value } : { status: "corrupt" };
}

function increment(counts, id) {
  counts[id] = Math.min(Number.MAX_SAFE_INTEGER, (counts[id] || 0) + 1);
}

function createFoodInventory({ directory, notify = () => {}, io = durable, listFiles = fs.readdirSync,
    copyFile = fs.copyFileSync, wallNow = Date.now, monoNow = () => performance.now(), random = Math.random, onDrop = () => {} }) {
  const inventoryFile = path.join(directory, STOCK_FILE), markerFile = path.join(directory, GIFT_FILE);
  const legacyFile = path.join(directory, LEGACY_FILE);
  let lastWall = wallNow(), lastMono = Math.floor(monoNow()), lastSaved = lastMono;
  const stockRead = read(inventoryFile, io, VERSION, value => validInventory(value) && validRoleCounts(value.day.eatenByRole));
  const giftRead = read(markerFile, io, birthdayMarker.version, value => value.handled === true);
  let blocked = false, writeReported = false, dirty = false, paused = false;

  let names = [], directoryReadable = true;
  if (stockRead.status === "missing") {
    try { names = listFiles(directory); }
    catch (error) { directoryReadable = error.code === "ENOENT"; }
  }
  const wasRecovered = filename => names.some(name => name.startsWith(filename + ".corrupt-"));
  const legacyRead = stockRead.status === "missing" && directoryReadable && !wasRecovered(STOCK_FILE)
    ? read(legacyFile, io, 1, validInventory) : { status: "missing" };
  const trulyNew = stockRead.status === "missing" && giftRead.status === "missing" && legacyRead.status === "missing" &&
    directoryReadable && ![STOCK_FILE, LEGACY_FILE, GIFT_FILE].some(wasRecovered);
  const legacy = legacyRead.value;
  let data = stockRead.value || (legacy
    ? { ...legacy, version: VERSION, day: { ...legacy.day, eatenByRole: {} } }
    : profile(dateKey(lastWall), trulyNew));

  function backupLegacy() {
    if (legacyRead.status === "missing") return true;
    if (legacyRead.status !== "ok" && legacyRead.status !== "corrupt") return recover(legacyFile, legacyRead);
    const backup = `${legacyFile}.pre-role-state-v2.bak`;
    try {
      try { copyFile(legacyFile, backup, fs.constants.COPYFILE_EXCL); }
      catch (error) {
        if (error.code !== "EEXIST" || fs.statSync(backup).size > MAX_FILE_BYTES ||
            !fs.readFileSync(backup).equals(fs.readFileSync(legacyFile))) throw error;
      }
    } catch {
      notify("inaccessible", legacyFile);
      return false;
    }
    if (legacyRead.status === "corrupt") notify("backup", backup);
    return true;
  }

  function recover(file, entry) {
    if (entry.status === "newer" || entry.status === "inaccessible" || entry.status === "too-large") {
      notify(entry.status, file);
      return false;
    }
    if (entry.status !== "corrupt") return true;
    try { notify("backup", io.quarantine(file)); return true; }
    catch { notify("inaccessible", file); return false; }
  }

  function save(file, next) {
    try {
      const serialized = JSON.stringify(next);
      if (Buffer.byteLength(serialized) > MAX_FILE_BYTES) {
        if (!writeReported) notify("too-large", file);
        writeReported = true;
        return false;
      }
      io.writeAtomic(file, serialized);
      writeReported = false;
      return true;
    } catch {
      if (!writeReported) notify("write-failed", file);
      writeReported = true;
      return false;
    }
  }

  if (!directoryReadable) notify("inaccessible", directory);
  const stockWritable = directoryReadable && recover(inventoryFile, stockRead) && backupLegacy();
  const giftWritable = stockWritable && recover(markerFile, giftRead);
  let markerPending = giftWritable && giftRead.status !== "ok";
  blocked = !stockWritable;
  function saveMarker() {
    if (markerPending) markerPending = !save(markerFile, birthdayMarker);
  }
  function commit(next, mono) {
    if (!save(inventoryFile, next)) return false;
    data = next;
    dirty = false;
    lastSaved = mono;
    // A committed profile also suppresses another gift if the marker write fails.
    saveMarker();
    return true;
  }
  if (!blocked) {
    if (stockRead.status === "ok") saveMarker();
    else if (!commit(data, lastMono)) {
      blocked = legacyRead.status !== "missing";
      dirty = !blocked;
    }
  }

  function accrue(next, elapsedMs, drops) {
    const day = next.day;
    if (day.draws >= dropRules.dailyLimit) return;
    day.elapsedMs += elapsedMs;
    while (day.draws < dropRules.dailyLimit && day.elapsedMs >= threshold(day.draws)) {
      day.elapsedMs -= threshold(day.draws);
      day.draws++;
      const item = drawFood(next.misses, random);
      next.misses = ["purple", "orange"].includes(item.rarity) ? 0 : next.misses + 1;
      increment(next.stock, item.id);
      increment(day.earned, item.id);
      drops.push({ id: item.id, count: next.stock[item.id] });
    }
    if (day.draws === dropRules.dailyLimit) day.elapsedMs = 0;
  }

  function reportDrops(drops) {
    if (drops.length > 0) onDrop(drops);
  }

  function update(flush = false) {
    if (blocked || paused) return null;
    const wall = wallNow(), mono = Math.floor(monoNow()), today = dateKey(wall);
    const elapsed = Math.max(0, mono - lastMono);
    const newDay = today !== data.day.date;
    const next = structuredClone(data);
    const drops = [];
    if (newDay) {
      const midnight = new Date(wall);
      midnight.setHours(0, 0, 0, 0);
      const continuous = data.day.date === dateKey(lastWall) && Math.abs(wall - lastWall - elapsed) < 1000;
      const afterMidnight = continuous ? Math.min(elapsed, wall - midnight.getTime()) : elapsed;
      accrue(next, elapsed - afterMidnight, drops);
      next.day = emptyDay(today);
      accrue(next, afterMidnight, drops);
    } else {
      accrue(next, elapsed, drops);
    }
    const modified = dirty || newDay || next.day.elapsedMs !== data.day.elapsedMs || drops.length > 0;
    if (modified && (flush || newDay || drops.length > 0 || mono - lastSaved >= CHECKPOINT_MS)) {
      if (!commit(next, mono)) return null;
    } else {
      dirty = modified;
    }
    data = next;
    lastWall = wall;
    lastMono = mono;
    reportDrops(drops);
    return drops;
  }

  function consume(id, roleId) {
    const item = getFood(id);
    if (!item || !isSafeRoleId(roleId) || blocked) return false;
    if (update() === null) return false;
    if (item.acquisition !== "unlimited" && !(data.stock[id] > 0)) return false;
    const next = structuredClone(data);
    if (item.acquisition !== "unlimited" && --next.stock[id] === 0) delete next.stock[id];
    increment(next.day.eaten, id);
    const byRole = next.day.eatenByRole;
    const eaten = Object.hasOwn(byRole, roleId) ? byRole[roleId] : {};
    increment(eaten, id);
    next.day.eatenByRole = { ...byRole, [roleId]: eaten };
    return commit(next, lastMono);
  }

  return {
    tick(flush) { return update(flush) ?? []; },
    consume,
    snapshot() { return { ...structuredClone(data), writable: !blocked }; },
    suspend() { if (!paused) update(true); paused = true; },
    resume() { if (paused) { lastWall = wallNow(); lastMono = Math.floor(monoNow()); paused = false; } },
  };
}

module.exports = { createFoodInventory };
