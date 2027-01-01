"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { isSafePackId, resolveInside } = require("./safe-path");
const { quarantine, readDecoded, writeAtomic } = require("./durable-json");
const { parseYmd, createClockService } = require("./clock-service");
const { t } = require("./i18n");

const MAX_BYTES = 8 * 1024 * 1024;
const id = /^[a-zA-Z0-9_-]{1,128}$/;
const key = /^[a-f0-9]{64}$/;
const names = ["performance", "posture", "expression", "direction", "dir", "to", "toPerch", "toSpace", "toNest", "interaction"];
const languages = ["zh", "en", "ja"];
const record = value => value && typeof value === "object" && !Array.isArray(value);
const date = value => typeof value === "string" && parseYmd(value);
const token = value => typeof value === "string" && id.test(value);
const validDates = rows => record(rows) && Object.entries(rows).every(([k, v]) => id.test(k) && date(v));
const allowed = new Set(["op", "space", "onWindow", "batch", "durationMs", "text", ...names, "toRatio", "distance", "run"]);

function validStep(step) {
  return record(step) && Object.keys(step).every(field => allowed.has(field)) && token(step.op) &&
    typeof step.onWindow === "boolean" && ["desktop", "wallpaper"].includes(step.space) && Number.isSafeInteger(step.batch) && step.batch >= 0 &&
    Number.isSafeInteger(step.durationMs) && step.durationMs >= 0 &&
    names.every(field => !Object.hasOwn(step, field) || token(step[field])) &&
    (!Object.hasOwn(step, "run") || typeof step.run === "boolean") &&
    ["toRatio", "distance"].every(field => !Object.hasOwn(step, field) || Number.isFinite(step[field])) &&
    (!Object.hasOwn(step, "text") || (record(step.text) && Object.entries(step.text).every(([lang, text]) =>
      languages.includes(lang) && typeof text === "string" && text.length <= 1024)));
}

function validEntry(entry) {
  return record(entry) && date(entry.date) && token(entry.event) && typeof entry.favorite === "boolean" &&
    Array.isArray(entry.steps) && entry.steps.length > 0 && entry.steps.length <= 96 && entry.steps.every(validStep);
}

function regular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error("Unsafe handbook path");
}

const textFor = (text, lang) => text?.[lang] ?? text?.zh ?? text?.en ?? text?.ja ?? "";

// A new product can still be rolled back. Leave the old action/moment file
// intact and store both new discoveries together in a separate atomic write.
function openHandbook({ userData, index, currentRoleId, report, changed = () => {},
    today = () => createClockService().now().localDate }) {
  const { roleId } = index;
  if (!isSafePackId(roleId)) throw new Error("Invalid handbook owner");
  const moments = new Set(index.moments.map(row => row.scriptId));
  const file = resolveInside(userData, "journal-" + roleId + ".json");
  let state = { schemaVersion: 1, roleId, entries: {}, moments: {} };
  let old = {}, available = true;
  const active = () => available && currentRoleId() === roleId;
  function failed() {
    available = false;
    report(t("independent.book.unavailable"));
  }
  function load(target, limit, valid) {
    regular(target);
    let decoded, data;
    try { decoded = readDecoded(target, limit); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    try { if (decoded.ok) data = JSON.parse(decoded.text); } catch { /* quarantine below */ }
    if (data?.schemaVersion > 1 || (data?.roleId && data.roleId !== roleId)) throw new Error("Incompatible handbook");
    if (data?.schemaVersion === 1 && data.roleId === roleId && validDates(data.moments) && valid(data)) return data;
    report(t("independent.book.recovered", { backup: quarantine(target) }));
  }
  try {
    old = load(resolveInside(userData, "handbook-" + roleId + ".json"), 256 * 1024,
      data => validDates(data.actions))?.moments ?? {};
    state = load(file, MAX_BYTES, data => record(data.entries) && Object.entries(data.entries)
      .every(([k, entry]) => key.test(k) && validEntry(entry))) ?? state;
  } catch { failed(); }

  function save(next) {
    if (!active()) return false;
    try {
      const json = JSON.stringify(next);
      if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Handbook size limit");
      regular(file);
      writeAtomic(file, json);
      state = next;
    } catch { failed(); return false; }
    changed();
    return true;
  }

  function beginScene(owner, script) {
    if (owner !== roleId || !active() || script?.author !== "pack" || !token(script.id)) return null;
    const path = [script.id], steps = [], expressions = [];
    let missed = false, observed = 0, closed = false, borrowed;
    function commit(stillCurrent) {
      const k = createHash("sha256").update(JSON.stringify(path)).digest("hex");
      if (Object.hasOwn(state.entries, k) || !active() || !stillCurrent()) return false;
      const entry = { date: today(), favorite: false, event: script.when.event, steps };
      if (!validEntry(entry)) { failed(); return false; }
      const next = { ...state, entries: { ...state.entries, [k]: entry } };
      if (moments.has(script.id) && steps.some(s => s.op === "act") &&
          !Object.hasOwn(old, script.id) && !Object.hasOwn(state.moments, script.id)) {
        next.moments = { ...state.moments, [script.id]: entry.date };
      }
      return save(next);
    }
    return {
      miss() { missed = true; },
      action(painted) { if (painted) observed++; else missed = true; },
      pickup(line) { borrowed = line; },
      expression(receipt) { expressions.push(receipt); },
      choice(kind, selected) { path.push([kind, selected]); },
      // Copy only the played primitives. Never store conditions, alternative
      // outcomes, the entire line pool, model replies or interaction payloads.
      batch(entries) {
        if (closed) return;
        const batch = steps.length;
        for (const { step, line, narration, interaction, durationMs, space, onWindow, motion } of entries) {
          const row = { op: step.op, batch, durationMs, space, onWindow };
          for (const field of [...names, "toRatio", "distance", "run"]) {
            if (Object.hasOwn(step, field)) row[field] = step[field];
          }
          if (motion?.dir) row.dir = motion.dir;
          if (Number.isFinite(motion?.toRatio)) row.toRatio = motion.toRatio;
          if (interaction) {
            row.interaction = interaction;
            path.push(["interaction", interaction]);
          }
          if (line && step.pool) path.push(["pool", line.id]);
          const words = line ?? (interaction === "grab" ? borrowed : narration && step.narration);
          if (interaction) borrowed = undefined;
          if (words) row.text = Object.fromEntries(languages.filter(lang => typeof words[lang] === "string")
            .map(lang => [lang, words[lang]]));
          steps.push(row);
        }
      },
      finish(completed, stillCurrent = () => true) {
        if (closed) return false;
        closed = true;
        if (!completed || missed || !active() ||
            observed !== steps.filter(s => s.op === "act" || s.op === "pose").length ||
            expressions.length !== steps.filter(s => s.op === "emote").length ||
            !steps.some(s => !["wait", "waitInteraction"].includes(s.op))) return false;
        if (!expressions.length) return commit(stillCurrent);
        // Never hold the live player open waiting for a presentation receipt.
        return Promise.all(expressions).then(results => !missed && results.every(Boolean) && commit(stillCurrent), () => false);
      },
    };
  }

  function view(language) {
    if (!active()) return null;
    const recent = (a, b) => b.date.localeCompare(a.date);
    const entries = Object.entries(state.entries).reverse().map(([id, { date, favorite, event, steps }]) => {
      const title = textFor((steps.findLast(s => s.op === "say") ?? steps.findLast(s => s.text))?.text, language);
      const row = { id, date, favorite, event, title };
      for (const field of ["expression", "performance", "posture"]) {
        const first = steps.find(s => s[field]);
        if (first) row[field] = first[field];
      }
      return row;
    }).sort(recent);
    const cards = index.moments.flatMap(({ scriptId, title }) => {
      const date = [old, state.moments].filter(rows => Object.hasOwn(rows, scriptId)).map(rows => rows[scriptId]).sort()[0];
      return date ? [{ id: scriptId, title: textFor(title, language), date }] : [];
    }).sort(recent);
    return { roleId, entries, moments: cards };
  }

  function lookup(k) {
    return active() && typeof k === "string" && key.test(k) && Object.hasOwn(state.entries, k) && state.entries[k];
  }
  function replay(id, language) {
    const row = lookup(id);
    if (!row) return null;
    return { id, event: row.event, steps: row.steps.map(step => step.text
      ? { ...step, text: textFor(step.text, language) } : { ...step }) };
  }
  function setFavorite(id, favorite) {
    const row = lookup(id);
    if (!row || typeof favorite !== "boolean") return false;
    return row.favorite === favorite || save({ ...state, entries: { ...state.entries, [id]: { ...row, favorite } } });
  }

  return { beginScene, view, replay, setFavorite };
}

module.exports = { openHandbook };
