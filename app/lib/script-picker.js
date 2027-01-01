"use strict";

const { canRunScript, hasSay, isFallback, usesExpandedHistory, WINDOW_BUCKETS } = require("./script-library");

const MINUTE = 60_000;
const RECENT_LIMIT = 64;
const preflights = new WeakMap();
const SPEECH_GAP_MS = Object.freeze({ active: 5 * MINUTE, balanced: 10 * MINUTE, calm: 20 * MINUTE });
const ACTIVITY_INTERVAL_MS = Object.freeze({
  active: Object.freeze([15_000, 40_000]),
  balanced: Object.freeze([25_000, 60_000]),
  calm: Object.freeze([45_000, 120_000]),
});
const rangeFacts = { idleMinutes: "idleForMs", mealAgoMinutes: "mealAgoMs",
  systemIdleMinutes: "systemIdleMs", previousIdleMinutes: "previousIdleMs" };
const listFacts = { space: "space", weekdays: "weekday", activity: "activityLevel" };

function matches(when, facts, tags) {
  for (const [condition, fact] of Object.entries(listFacts)) {
    if (when[condition] && !when[condition].includes(facts[fact])) return false;
  }
  if (when.dates && !when.dates.some(date => date === facts.localDate || date === facts.localDate?.slice(5))) return false;
  if (when.asleep !== undefined && when.asleep !== facts.asleep) return false;
  if (when.returned !== undefined && when.returned !== facts.returned) return false;
  if (when.hourFrom !== undefined) {
    const hour = facts.localHour;
    if (!Number.isFinite(hour)) return false;
    const afterStart = hour >= when.hourFrom, beforeEnd = hour < when.hourTo;
    if (!(when.hourFrom < when.hourTo ? afterStart && beforeEnd : afterStart || beforeEnd)) return false;
  }
  for (const [condition, fact] of Object.entries(rangeFacts)) {
    const min = when[`${condition}Min`], max = when[`${condition}Max`];
    if (min === undefined && max === undefined) continue;
    if (!Number.isFinite(facts[fact]) || facts[fact] < (min ?? -Infinity) * MINUTE ||
        facts[fact] >= (max ?? Infinity) * MINUTE) return false;
  }
  return !(when.playedToday?.some(tag => !tags.has(tag)) || when.notPlayedToday?.some(tag => tags.has(tag)));
}

function specificity(when) {
  const keys = Object.keys(when).filter(key => key !== "event" && key !== "companionDaysMin");
  if (when.hourFrom !== undefined && when.hourTo !== undefined) keys.splice(keys.indexOf("hourTo"), 1);
  for (const fact of Object.keys(rangeFacts)) {
    if (when[`${fact}Min`] !== undefined && when[`${fact}Max`] !== undefined) keys.splice(keys.indexOf(`${fact}Max`), 1);
  }
  return keys.length;
}

function weighted(candidates, random) {
  if (candidates.length <= 1) return candidates[0] ?? null;
  let remaining = random() * candidates.reduce((sum, candidate) => sum + candidate.weight, 0);
  for (const candidate of candidates) {
    remaining -= candidate.weight;
    if (remaining < 0) return candidate;
  }
  return candidates.at(-1);
}

function recentLimit(library) {
  return usesExpandedHistory(library) ? RECENT_LIMIT : 3;
}

function recentScripts(ids, id, library) {
  return [id, ...ids.filter(value => value !== id)].slice(0, recentLimit(library));
}

// The compiled pack is replaced on reload. Only cache static checks within
// that snapshot. Time, interaction, tags, speech and cooldowns remain live.
function preflight(source, bucket, facts, table) {
  const vocabulary = source.liveVocabulary ?? source.vocabulary;
  const reachable = facts.desktopAvailable === false || facts.wallpaperAvailable === false
    ? Object.keys(vocabulary.surfaces).filter(space => facts[`${space}Available`] !== false) : undefined;
  const key = [bucket, facts.space, Boolean(facts.onWindow), reachable?.join(",") ?? "*"].join("/");
  let cached = preflights.get(source);
  if (!cached || cached.vocabulary !== vocabulary || cached.table !== table || cached.scripts !== source.scripts) {
    cached = { vocabulary, table, scripts: source.scripts, ids: new Set(source.scripts.map(script => script.id)), eligible: new Map() };
    if (source.liveVocabulary) preflights.set(source, cached);
  }
  if (!cached.eligible.has(key)) {
    const legacy = new Set(source.v1ScriptIds);
    const rows = [];
    for (const script of source.scripts) {
      if (script.when.event !== bucket || !canRunScript(script, vocabulary, facts.space,
        { version: legacy.has(script.id) ? 1 : source.schemaVersion, onWindow: facts.onWindow, reachable, table })) continue;
      rows.push({ script, rank: specificity(script.when), speaks: hasSay(script) });
    }
    cached.eligible.set(key, { rows, ids: cached.ids });
  }
  return cached.eligible.get(key);
}

// An authored scene that merely ends at idle still has a story to tell.
function isIdleRest(script) {
  return script.when.event === "idle" && isFallback(script) && script.steps.some(step => step.op === "pose") &&
    script.steps.every(step => step.op === "wait" || (step.op === "pose" && step.posture === "idle"));
}

function pickScript({ library, fallbackLibrary, missingFallbacks = [], bucket, facts, accept, state = {}, now, random, canRun, table, lastSpokeAt, onSelection,
  speechGapMs = SPEECH_GAP_MS[facts.activityLevel] ?? SPEECH_GAP_MS.balanced }) {
  const tags = new Set(state.tagsPlayed?.[facts.localDate] ?? []);
  const recent = state.recent?.[bucket] ?? [];
  const blockSay = bucket === "idle" && Number.isFinite(lastSpokeAt) && now - lastSpokeAt < speechGapMs;
  const resident = facts.windowResident === true && WINDOW_BUCKETS.includes(bucket);

  function pick(source) {
    if (!source) return null;
    const { rows, ids } = canRun ? {
      rows: source.scripts.filter(script => script.when.event === bucket)
        .map(script => ({ script, rank: specificity(script.when), speaks: hasSay(script) })),
      ids: new Set(source.scripts.map(script => script.id)),
    } : preflight(source, bucket, facts, table);
    const candidates = rows.filter(({ script, rank, speaks }) => {
      if (resident && script.when.onWindow !== true) return false;
      if (script.when.onWindow !== undefined && script.when.onWindow !== Boolean(facts.onWindow)) return false;
      if (blockSay && speaks) return false;
      if (accept && !accept(script)) return false;
      // Unlocking adds peers, never priority. Check even when rank is zero.
      const min = script.when.companionDaysMin;
      if (min !== undefined && (!Number.isSafeInteger(facts.companionDays) || facts.companionDays < min)) return false;
      const saved = state.scripts?.[script.id];
      if (Number.isFinite(saved?.lastStartedAt) && now - saved.lastStartedAt < script.cooldownMinutes * MINUTE) return false;
      if (script.once === "day" && saved?.completedOn && saved.completedOn === facts.localDate) return false;
      if (script.once === "forever" && saved?.completedForever) return false;
      if (script.expiresAt && Date.parse(script.expiresAt) <= now) return false;
      return (!rank || matches(script.when, facts, tags)) && (!canRun || canRun(script, source));
    });
    onSelection?.({ candidates: candidates.length, speechGap: blockSay, reason: !candidates.length ? "empty"
      : candidates.length > 1 ? "ranked" : isIdleRest(candidates[0].script) ? "only-rest" : "single" });
    if (candidates.length <= 1) return candidates[0]?.script ?? null;
    // Preserve the original short exclusion across ranks. The longer window
    // only competes within the best remaining scene, never with a generic one.
    const expanded = usesExpandedHistory(source);
    const history = [...new Set(recent)].filter(id => ids.has(id));
    const available = id => candidates.some(row => row.script.id === id);
    const short = expanded ? history.slice(0, 3).filter(available) : history.filter(available).slice(0, 3);
    const excluded = new Set(short.slice(0, candidates.length - 1));
    const eligible = candidates.filter(({ script }) => !excluded.has(script.id));
    const max = eligible.reduce((best, row) => Math.max(best, row.rank), 0);
    const peers = eligible.filter(row => row.rank === max).map(row => row.script);
    if (!expanded) return weighted(peers, random);
    const window = Math.min(RECENT_LIMIT, Math.floor(peers.length / 2));
    if (window <= 3) return weighted(peers, random);
    const blocked = new Set(history.slice(0, window));
    return weighted(peers.filter(script => !blocked.has(script.id)), random);
  }

  const useFallback = !resident && missingFallbacks.some(entry => entry.bucket === bucket && entry.space === facts.space);
  return (useFallback ? null : pick(library)) ?? pick(fallbackLibrary);
}

module.exports = { RECENT_LIMIT, recentLimit, recentScripts, isIdleRest, pickScript, SPEECH_GAP_MS, ACTIVITY_INTERVAL_MS, weighted };
