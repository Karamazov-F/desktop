/**
 * Topic display lease: PREPARED -> DISPATCHED -> COMMITTED | DROPPED | UNCERTAIN.
 * Only valid DISPLAYED ack advances next_topic_date. Crash after DISPATCHED => UNCERTAIN (no replay).
 *
 * Ack rules:
 * - ackDisplayed: only from DISPATCHED; forces one-shot topic_id + full lease match
 *   (role/session/memory/source/generation/clock/activity + TTL fields present on
 *   the stored lease meta). COMMITTED duplicate is idempotent. After success,
 *   re-pick D randomly (2 or 3) and set next_topic_date from that new D using
 *   todayYmd (main-process current date at ack receipt).
 * - ackNotShown: requires lease; only releases when lease still matches
 *   (identity/epochs/TTL). Stale ack for a superseded topic_id fails.
 * - recoverAfterRestart: PREPARED -> DROPPED (no consume); DISPATCHED -> UNCERTAIN
 *   (consume once, no replay).
 */
"use strict";

const crypto = require("crypto");
const path = require("path");
const { addCivilDays } = require("./clock-service");
const durable = require("./durable-json");
const { escapeRoleIdCase, isSafeRoleId } = require("./safe-path");
const { t } = require("./i18n");

const VERSION = 1;
const MAX_FILE_BYTES = 64 * 1024;

const STATES = Object.freeze({
  PREPARED: "PREPARED",
  DISPATCHED: "DISPATCHED",
  COMMITTED: "COMMITTED",
  DROPPED: "DROPPED",
  UNCERTAIN: "UNCERTAIN",
});

/** Identity / epoch / TTL keys we force-match when present on the stored lease. */
const LEASE_FORCE_KEYS = [
  "roleId",
  "sessionId",
  "memoryEpoch",
  "sourceVersion",
  "roleGeneration",
  "clockEpoch",
  "activityEpoch",
  "sessionEpoch",
  "expiresAtMono",
  "ttlMs",
  "reservedAtMono",
];

function emptyTopicState() {
  return {
    D: null,
    next_topic_date: null,
    last_topic_date: null,
    no_reply_streak: 0,
    aside_last_at: null,
    active: null, // current lease record
  };
}

function topicStatePath(userData, roleId) {
  if (!isSafeRoleId(roleId)) throw new TypeError("Invalid topic state role ID");
  return path.join(userData, "autonomy", "topics", `role-${escapeRoleIdCase(roleId)}.json`);
}

function validState(data) {
  const date = value => value === null || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value));
  const active = data.active;
  return [null, 2, 3].includes(data.D) && date(data.next_topic_date) && date(data.last_topic_date) &&
    Number.isSafeInteger(data.no_reply_streak) && data.no_reply_streak >= 0 &&
    (data.aside_last_at === null || (Number.isSafeInteger(data.aside_last_at) && data.aside_last_at >= 0)) &&
    (active === null || (active && typeof active.topic_id === "string" &&
      Object.hasOwn(STATES, active.state) && active.lease && typeof active.lease === "object" && !Array.isArray(active.lease)));
}

function pickD(random = Math.random) {
  return random() < 0.5 ? 2 : 3;
}

/**
 * Force-match lease meta. Requires provided lease; every key stored on the
 * active lease must equal the provided value. Also re-checks TTL when
 * expiresAtMono is present and monoNow is supplied.
 */
function matchLease(stored, provided, { monoNow } = {}) {
  if (!provided || typeof provided !== "object") {
    return { ok: false, error: "lease-required" };
  }
  if (!stored || typeof stored !== "object") {
    return { ok: false, error: "lease-mismatch" };
  }
  const keys = new Set([
    ...Object.keys(stored),
    ...LEASE_FORCE_KEYS.filter((k) => k in stored || k in provided),
  ]);
  for (const key of keys) {
    if (!(key in stored)) continue;
    if (!(key in provided) || stored[key] !== provided[key]) {
      return { ok: false, error: "lease-mismatch" };
    }
  }
  if (
    stored.expiresAtMono != null &&
    monoNow != null &&
    Number(monoNow) > Number(stored.expiresAtMono)
  ) {
    return { ok: false, error: "lease-expired" };
  }
  return { ok: true };
}

function createTopicService(userData, opts = {}) {
  const file = topicStatePath(userData, opts.roleId);
  const notify = opts.notify || (() => {});
  let held = false;
  function readState() {
    held = durable.isWriteHeld(file);
    if (held) return emptyTopicState();
    try {
      const decoded = durable.readDecoded(file, MAX_FILE_BYTES);
      let data;
      try { data = decoded.ok ? JSON.parse(decoded.text) : null; } catch { data = null; }
      if (data?.version === VERSION && validState(data)) return data;
      if (Number.isSafeInteger(data?.version) && data.version > VERSION) {
        held = true;
        notify(t("autonomy.topic_data.future", { file }));
        return emptyTopicState();
      }
      const backup = durable.quarantine(file);
      notify(t("autonomy.topic_data.recovered", { backup }));
    } catch (error) {
      if (error.code !== "ENOENT" || durable.isWriteHeld(file)) {
        held = true;
        notify(t("autonomy.topic_data.unavailable", { file }));
      }
    }
    return emptyTopicState();
  }
  let state = readState();
  let savedState = structuredClone(state);
  const random = opts.random || Math.random;
  const monoNow =
    typeof opts.monoNow === "function" ? opts.monoNow : () => null;

  function persist() {
    if (held) return;
    try {
      const json = JSON.stringify({ ...state, version: VERSION }, null, 2);
      if (Buffer.byteLength(json) > MAX_FILE_BYTES) throw new Error("Topic state exceeds the write limit");
      durable.writeAtomic(file, json, { sync: true });
      savedState = JSON.parse(json);
    } catch (error) {
      state = structuredClone(savedState);
      held = true;
      notify(t("autonomy.topic_data.unavailable", { file }));
      throw error;
    }
  }

  function ensureSchedule(todayYmd) {
    if (!state.D) {
      state.D = pickD(random);
      state.next_topic_date = addCivilDays(todayYmd, state.D);
      persist();
    }
    return snapshot();
  }

  function topicDue(todayYmd) {
    if (held) return false;
    ensureSchedule(todayYmd);
    return Boolean(state.next_topic_date && todayYmd >= state.next_topic_date);
  }

  function prepare(proposal, leaseMeta) {
    if (!leaseMeta || typeof leaseMeta !== "object") {
      throw new Error("prepare requires lease meta");
    }
    const topicId = `topic_${crypto.randomBytes(8).toString("hex")}`;
    const record = {
      topic_id: topicId,
      state: STATES.PREPARED,
      text: String(proposal?.text || "").slice(0, 500),
      basis_refs: Array.isArray(proposal?.basis_refs) ? proposal.basis_refs : [],
      topic_fingerprint: proposal?.topic_fingerprint || topicId,
      D: state.D || pickD(random),
      prepared_at: new Date().toISOString(),
      lease: { ...leaseMeta },
    };
    state.active = record;
    if (!state.D) state.D = record.D;
    persist(); // fsync PREPARED
    return { ...record };
  }

  function markDispatched(topicId) {
    if (!state.active || state.active.topic_id !== topicId) {
      return { ok: false, error: "unknown-topic" };
    }
    if (state.active.state !== STATES.PREPARED) {
      return { ok: false, error: "bad-state" };
    }
    state.active.state = STATES.DISPATCHED;
    state.active.dispatched_at = new Date().toISOString();
    persist(); // fsync DISPATCHED before renderer
    return { ok: true, record: { ...state.active } };
  }

  function ackDisplayed(topicId, { todayYmd, lease } = {}) {
    const active = state.active;
    if (!active || active.topic_id !== topicId) {
      return { ok: false, error: "unknown-topic" };
    }
    // Idempotent success for already-COMMITTED (duplicate DISPLAYED).
    if (active.state === STATES.COMMITTED) {
      return { ok: true, deduped: true, state: snapshot() };
    }
    // DISPLAYED only accepted from DISPATCHED — never from PREPARED.
    if (active.state !== STATES.DISPATCHED) {
      return { ok: false, error: "bad-state" };
    }
    if (todayYmd == null || todayYmd === "") {
      return { ok: false, error: "today-required" };
    }
    const matched = matchLease(active.lease, lease, { monoNow: monoNow() });
    if (!matched.ok) return matched;

    const accountDay = todayYmd;
    // Re-pick D randomly after each successful display — do not keep initial D forever.
    const newD = pickD(random);
    state.D = newD;
    state.last_topic_date = accountDay;
    state.next_topic_date = addCivilDays(accountDay, newD);
    active.state = STATES.COMMITTED;
    active.committed_at = new Date().toISOString();
    active.account_day = accountDay;
    active.committed_D = newD;
    persist();
    return { ok: true, deduped: false, state: snapshot() };
  }

  function ackNotShown(topicId, { lease } = {}) {
    const active = state.active;
    if (!active || active.topic_id !== topicId) {
      return { ok: false, error: "unknown-topic" };
    }
    if (active.state === STATES.COMMITTED || active.state === STATES.UNCERTAIN) {
      return { ok: false, error: "already-final" };
    }
    if (active.state === STATES.DROPPED) {
      return { ok: false, error: "bad-state" };
    }
    // Require lease and verify identity / epochs / TTL still match.
    const matched = matchLease(active.lease, lease, { monoNow: monoNow() });
    if (!matched.ok) return matched;

    if (active.state === STATES.PREPARED || active.state === STATES.DISPATCHED) {
      active.state = STATES.DROPPED;
      active.dropped_at = new Date().toISOString();
      persist();
      return { ok: true, released: true, state: snapshot() };
    }
    return { ok: false, error: "bad-state" };
  }

  /** Crash / expiry after DISPATCHED with unknown display => consume cycle, no replay. */
  function markUncertain(topicId) {
    const active = state.active;
    if (!active || active.topic_id !== topicId) {
      return { ok: false, error: "unknown-topic" };
    }
    if (active.state !== STATES.DISPATCHED) {
      return { ok: false, error: "bad-state" };
    }
    active.state = STATES.UNCERTAIN;
    const day = active.lease?.todayYmd || state.last_topic_date;
    if (day) {
      const newD = pickD(random);
      state.D = newD;
      state.last_topic_date = day;
      state.next_topic_date = addCivilDays(day, newD);
    }
    persist();
    return { ok: true, state: snapshot() };
  }

  /**
   * Restart recovery:
   * - undispatched PREPARED can be dropped (no schedule consume)
   * - DISPATCHED with unknown outcome -> UNCERTAIN (consume once, no replay)
   */
  function recoverAfterRestart(todayYmd) {
    const active = state.active;
    if (!active) return { ok: true, action: "none", state: snapshot() };
    if (active.state === STATES.PREPARED) {
      active.state = STATES.DROPPED;
      active.dropped_at = new Date().toISOString();
      active.drop_reason = "restart-prepared";
      persist();
      return { ok: true, action: "dropped-prepared", state: snapshot() };
    }
    if (active.state === STATES.DISPATCHED) {
      const day = todayYmd || active.lease?.todayYmd || state.last_topic_date;
      active.state = STATES.UNCERTAIN;
      active.uncertain_at = new Date().toISOString();
      if (day) {
        const newD = pickD(random);
        state.D = newD;
        state.last_topic_date = day;
        state.next_topic_date = addCivilDays(day, newD);
      }
      persist();
      return { ok: true, action: "uncertain-dispatched", state: snapshot() };
    }
    return { ok: true, action: "none", state: snapshot() };
  }

  function noteUserReply() {
    if (state.no_reply_streak === 0) return snapshot();
    state.no_reply_streak = 0;
    persist();
    return snapshot();
  }

  function pauseSpeech() {
    return (state.no_reply_streak || 0) >= 2;
  }

  function snapshot() {
    return {
      D: state.D,
      next_topic_date: state.next_topic_date,
      last_topic_date: state.last_topic_date,
      no_reply_streak: state.no_reply_streak || 0,
      aside_last_at: state.aside_last_at,
      active: state.active
        ? { ...state.active, lease: { ...(state.active.lease || {}) } }
        : null,
    };
  }

  function deferToTomorrow(todayYmd) {
    state.next_topic_date = addCivilDays(todayYmd, 1);
    persist();
    return snapshot();
  }

  return {
    STATES,
    ensureSchedule,
    topicDue,
    prepare,
    markDispatched,
    ackDisplayed,
    ackNotShown,
    markUncertain,
    recoverAfterRestart,
    noteUserReply,
    pauseSpeech,
    deferToTomorrow,
    snapshot,
    reload() {
      state = readState();
      savedState = structuredClone(state);
      return snapshot();
    },
  };
}

module.exports = {
  createTopicService,
  emptyTopicState,
  topicStatePath,
  STATES,
  pickD,
  matchLease,
};
