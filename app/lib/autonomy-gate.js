"use strict";
const { createFreshness, validOwner } = require("./freshness");
const { WORKSPACE_PAGES } = require("./workspace-pages");
const workspaceFocus = new Set(Object.keys(WORKSPACE_PAGES).map(page => "focus:workspace:" + page));

/**
 * AutonomyGate — unique lease + busy/quiet/identity checks for autonomous turns.
 *
 * User-explicit requests (chat send, commanded wave/move, open_diary, tarot, etc.)
 * do NOT go through this gate. Callers simply skip reserve() for those paths and
 * run them on the normal user-priority channel. There is no bypass API beyond
 * not requiring the gate.
 *
 * Pure injectable; depends on an injected ClockService. Does not call the model.
 *
 * valid() design:
 *   Always re-checks live eligibility (enabled / busy / lock / fullscreen /
 *   quietBlocked / quietSatisfied / TTL) AND compares the lease snapshot against
 *   the CURRENT captureSnapshot(). An optional second snapshot argument is an
 *   ADDITIONAL constraint (both must match the lease) — never a substitute for
 *   the live identity. Consequently clock.onUnlock()/onResume()/onStartup()
 *   alone (which reset quiet without aborting the lease) make valid() false
 *   until quiet is re-satisfied, so a stale reply cannot execute while waiting
 *   another 20 minutes.
 */

function createAutonomyGate(options = {}) {
  const clock = options.clock;
  if (!clock || typeof clock.isQuietSatisfied !== "function") {
    throw new Error("AutonomyGate requires an injected ClockService");
  }

  let enabled = options.enabled !== false;
  let budgetRemaining =
    options.budgetRemaining == null ? Infinity : Number(options.budgetRemaining);
  const busy = Object.create(null); // idempotent state flags (compose/focus/game/lock)
  const userTasks = new Map(); // tokenKey -> { name, id }
  let taskSeq = 0;
  let locked = false;
  let fullscreen = false;
  let quietBlocked = false;

  const localListeners = new Set();
  function localStatus() {
    const flags = Object.keys(busy);
    const unavailable = locked || fullscreen || quietBlocked;
    const blocked = unavailable || flags.some(name => ["suspend", "update"].includes(name) || name.startsWith("focus:"));
    // Focusing an editor still closes the gate. Only the pending invitation
    // may survive while the user types, never its running script.
    const inputOnly = !unavailable && !userTasks.size && flags.length > 0 &&
      flags.every(name => name === "compose" || name === "focus:workspace:chat" || name === "chat-draft");
    // Browsing the workspace still blocks model turns. The local pet can keep performing.
    const browsing = !unavailable && !userTasks.size && flags.length > 0 && flags.every(name => workspaceFocus.has(name));
    return { busy: isBusy(), blocked, ...(inputOnly ? { inputOnly: true } : {}), ...(browsing ? { browsing: true } : {}) };
  }
  function localChanged() { for (const cb of localListeners) { try { cb(localStatus()); } catch { /* observer only */ } } }
  function onLocalChanged(cb) { localListeners.add(cb); cb(localStatus()); return () => localListeners.delete(cb); }
  let activityEpoch = 1;
  const freshness = options.freshness ?? createFreshness();
  const eventFreshness = createFreshness();
  let identity = {
    roleId: options.roleId ?? null,
    sessionId: options.sessionId ?? null,
    memoryEpoch: options.memoryEpoch == null ? 1 : Number(options.memoryEpoch),
    sourceVersion:
      options.sourceVersion == null ? 1 : Number(options.sourceVersion),
    roleGeneration:
      options.roleGeneration == null ? 1 : Number(options.roleGeneration),
  };

  let lease = null;
  let leaseSeq = 0;
  const defaultTtlMs =
    Number(options.ttlMs) > 0 ? Number(options.ttlMs) : 60_000;

  function abortCurrentLease(reason) {
    if (!lease) return null;
    const id = lease.id;
    lease = null;
    return { id, reason: reason || null };
  }

  function markActivity(kind) {
    if (typeof clock.markActivity === "function") {
      clock.markActivity(kind);
    } else if (typeof clock.resetQuietTime === "function") {
      clock.resetQuietTime(kind ? "activity:" + kind : "activity");
    }
    activityEpoch += 1;
    // Pointer gestures still preempt scheduled autonomy, but keep a poke reply alive.
    if (!["click", "drag", "poke"].includes(kind)) {
      freshness.bump("schedule");
      eventFreshness.bump("event");
    }
    abortCurrentLease("activity:" + (kind || ""));
    return { activityEpoch, kind: kind || null };
  }

  function setBusy(name, on) {
    const key = String(name || "");
    if (!key) return getBusyNames();
    if (on) {
      busy[key] = true;
      abortCurrentLease("busy:" + key);
    } else {
      delete busy[key];
    }
    localChanged();
    return getBusyNames();
  }

  function taskKey(name, id) {
    return String(name || "") + "\0" + String(id || "");
  }

  /**
   * Begin a counted user task (chat/voice turn). Multiple same-name tasks may
   * overlap; ending removes only this token. Marks activity + preempts lease.
   * @returns {{ name: string, id: string, key: string }}
   */
  function beginUserTask(name, uniqueId) {
    const n = String(name || "").trim() || "task";
    const id =
      uniqueId != null && String(uniqueId) !== ""
        ? String(uniqueId)
        : "t" + (++taskSeq);
    const key = taskKey(n, id);
    const token = { name: n, id, key };
    userTasks.set(key, token);
    markActivity(n);
    localChanged();
    return { name: n, id, key };
  }

  /**
   * End a user task by token. Duplicate/unknown end is a no-op.
   * When the last chat/voice task ends, quiet is reset so the 20-minute
   * window starts from conversation end (not from send).
   */
  function endUserTask(token) {
    if (!token || typeof token !== "object") {
      return { ok: false, released: false, reason: "bad-token" };
    }
    const key = token.key || taskKey(token.name, token.id);
    if (!userTasks.has(key)) {
      return { ok: true, released: false, duplicate: true, stillBusy: isBusy() };
    }
    const ended = userTasks.get(key);
    userTasks.delete(key);
    localChanged();
    // When the last chat/voice task completes, restart the 20-minute quiet window
    // from conversation end (not from the original user send).
    if (ended.name === "chat" || ended.name === "voice") {
      const stillChatVoice = [...userTasks.values()].some(
        (t) => t.name === "chat" || t.name === "voice"
      );
      if (!stillChatVoice) {
        if (typeof clock.resetQuietTime === "function") {
          clock.resetQuietTime("task-end:" + ended.name);
        } else if (typeof clock.markActivity === "function") {
          // markActivity also aborts lease / bumps epoch — acceptable at conversation end.
          clock.markActivity("task-end:" + ended.name);
        }
      }
    }
    return {
      ok: true,
      released: true,
      stillBusy: isBusy(),
      remainingTasks: userTasks.size,
    };
  }

  function getUserTasks() {
    return [...userTasks.values()].map((t) => ({ name: t.name, id: t.id, key: t.key }));
  }

  function getBusyNames() {
    const names = Object.keys(busy);
    for (const t of userTasks.values()) {
      if (!names.includes(t.name)) names.push(t.name);
    }
    return names;
  }

  function isBusy() {
    return Object.keys(busy).length > 0 || userTasks.size > 0;
  }

  function setEnabled(value) {
    enabled = Boolean(value);
    localChanged();
    if (!enabled) abortCurrentLease("disabled");
    return enabled;
  }

  function isEnabled() {
    return enabled;
  }

  function setBudgetRemaining(n) {
    budgetRemaining = Number(n);
    return budgetRemaining;
  }

  function getBudgetRemaining() {
    return budgetRemaining;
  }

  function setLocked(value) {
    locked = Boolean(value);
    localChanged();
    if (locked) abortCurrentLease("lock");
    return locked;
  }

  function setFullscreen(value) {
    fullscreen = Boolean(value);
    localChanged();
    if (fullscreen) abortCurrentLease("fullscreen");
    return fullscreen;
  }

  function setQuietBlocked(value) {
    quietBlocked = Boolean(value);
    localChanged();
    if (quietBlocked) abortCurrentLease("quiet-blocked");
    return quietBlocked;
  }

  function setIdentity(patch) {
    identity = { ...identity, ...patch };
    activityEpoch += 1;
    abortCurrentLease("identity");
    return captureSnapshot();
  }

  function bumpMemoryEpoch() {
    identity.memoryEpoch = Number(identity.memoryEpoch) + 1;
    activityEpoch += 1;
    abortCurrentLease("memory");
    return identity.memoryEpoch;
  }

  function bumpSourceVersion() {
    identity.sourceVersion = Number(identity.sourceVersion) + 1;
    activityEpoch += 1;
    abortCurrentLease("source");
    return identity.sourceVersion;
  }

  function captureSnapshot() {
    const now = clock.now();
    return {
      roleId: identity.roleId,
      sessionId: identity.sessionId,
      memoryEpoch: identity.memoryEpoch,
      sourceVersion: identity.sourceVersion,
      roleGeneration: identity.roleGeneration,
      clockEpoch: now.clockEpoch,
      activityEpoch,
    };
  }

  /**
   * @param {{ requiresBudget?: boolean }} [opts]
   * When requiresBudget is true (default), budgetRemaining must be > 0.
   * Free local ticks pass requiresBudget:false; paid model path keeps default.
   */
  function canReserve({ requiresBudget = true, requiresQuiet = true } = {}) {
    if (!enabled) return { ok: false, reason: "disabled" };
    if (requiresBudget && !(budgetRemaining > 0)) return { ok: false, reason: "budget" };
    if (isBusy()) return { ok: false, reason: "busy" };
    if (locked) return { ok: false, reason: "lock" };
    if (fullscreen) return { ok: false, reason: "fullscreen" };
    if (quietBlocked) return { ok: false, reason: "quiet-blocked" };
    // A user poke is reactive: keep busy/quiet-blocked gates, skip idle duration.
    if (requiresQuiet && !clock.isQuietSatisfied()) return { ok: false, reason: "quiet" };
    if (lease) return { ok: false, reason: "lease-held" };
    return { ok: true };
  }

  function reserve(extra = {}) {
    const requiresBudget =
      extra && Object.prototype.hasOwnProperty.call(extra, "requiresBudget")
        ? Boolean(extra.requiresBudget)
        : true;
    const check = canReserve({ requiresBudget });
    if (!check.ok) {
      return { ok: false, reason: check.reason, lease: null };
    }
    const now = clock.now();
    const ttlMs = Number(extra.ttlMs) > 0 ? Number(extra.ttlMs) : defaultTtlMs;
    leaseSeq += 1;
    const snapshot = captureSnapshot();
    if ("roleId" in extra) snapshot.roleId = extra.roleId;
    if ("sessionId" in extra) snapshot.sessionId = extra.sessionId;
    if ("memoryEpoch" in extra) snapshot.memoryEpoch = extra.memoryEpoch;
    if ("sourceVersion" in extra) snapshot.sourceVersion = extra.sourceVersion;
    if ("roleGeneration" in extra) {
      snapshot.roleGeneration = extra.roleGeneration;
    }
    snapshot.clockEpoch = now.clockEpoch;
    snapshot.activityEpoch = activityEpoch;
    const owner = { roleId: snapshot.roleId, surface: "schedule", generation: snapshot.roleGeneration, epoch: snapshot.clockEpoch };

    lease = {
      id: "lease-" + leaseSeq,
      reservedAtMono: now.monoMs,
      expiresAtMono: now.monoMs + ttlMs,
      ttlMs,
      snapshot: { ...snapshot },
      ticket: validOwner(owner) ? freshness.issue("schedule", owner) : null,
    };
    return {
      ok: true,
      reason: null,
      lease: {
        id: lease.id,
        reservedAtMono: lease.reservedAtMono,
        expiresAtMono: lease.expiresAtMono,
        ttlMs: lease.ttlMs,
        snapshot: { ...lease.snapshot },
      },
    };
  }

  function epochsMatch(a, b) {
    return (
      a &&
      b &&
      a.roleId === b.roleId &&
      a.sessionId === b.sessionId &&
      a.memoryEpoch === b.memoryEpoch &&
      a.sourceVersion === b.sourceVersion &&
      a.roleGeneration === b.roleGeneration &&
      a.clockEpoch === b.clockEpoch &&
      a.activityEpoch === b.activityEpoch
    );
  }

  function liveEligible() {
    if (!enabled || isBusy() || locked || fullscreen || quietBlocked) {
      return false;
    }
    if (!clock.isQuietSatisfied()) return false;
    return true;
  }

  /**
   * @param {object} candidateLease - lease returned by reserve()
   * @param {object} [extraSnapshot] - optional ADDITIONAL identity constraint;
   *   never replaces the live captureSnapshot() comparison.
   */
  function valid(candidateLease, extraSnapshot) {
    if (!candidateLease || !lease) return false;
    if (candidateLease.id !== lease.id) return false;
    if (lease.ticket && !freshness.isCurrent(lease.ticket)) return false;
    if (!liveEligible()) return false;

    const now = clock.now();
    if (now.monoMs > lease.expiresAtMono) return false;

    // Always compare against the live identity — never let a caller-supplied
    // snapshot stand in for current captureSnapshot().
    const current = captureSnapshot();
    if (!epochsMatch(candidateLease.snapshot, current)) return false;
    if (candidateLease.snapshot.clockEpoch !== now.clockEpoch) return false;

    // Optional extra snapshot is an additional constraint (both must match).
    if (extraSnapshot && !epochsMatch(candidateLease.snapshot, extraSnapshot)) {
      return false;
    }
    return true;
  }

  function finish(candidateLease) {
    if (!candidateLease || !lease || candidateLease.id !== lease.id) {
      return false;
    }
    lease = null;
    return true;
  }

  function cancel(candidateLease) {
    if (!candidateLease || !lease || candidateLease.id !== lease.id) {
      return false;
    }
    lease = null;
    return true;
  }

  function getLease() {
    if (!lease) return null;
    return {
      id: lease.id,
      reservedAtMono: lease.reservedAtMono,
      expiresAtMono: lease.expiresAtMono,
      ttlMs: lease.ttlMs,
      snapshot: { ...lease.snapshot },
    };
  }

  function getActivityEpoch() {
    return activityEpoch;
  }

  return {
    localStatus, onLocalChanged,
    markActivity,
    setBusy,
    beginUserTask,
    endUserTask,
    getUserTasks,
    getBusyNames,
    isBusy,
    setEnabled,
    isEnabled,
    setBudgetRemaining,
    getBudgetRemaining,
    setLocked,
    setFullscreen,
    setQuietBlocked,
    setIdentity,
    bumpMemoryEpoch,
    bumpSourceVersion,
    captureSnapshot,
    canReserve,
    reserve,
    valid,
    finish,
    cancel,
    getLease,
    getActivityEpoch,
    freshness,
    eventFreshness,
  };
}

module.exports = { createAutonomyGate };
