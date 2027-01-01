"use strict";

/**
 * Startup diary check: after launch, quietly write diaries for closed days that
 * still have none. Runs in the background a little after boot, writes at most
 * `maxPerRun` days per launch with `intervalMs` between days, and stops as soon
 * as nothing is left, a day fails, or the app quits.
 *
 * It goes through the same diary hook as the autonomy rounds, so the hook's
 * single-flight lock and the archive dedupe keep the two paths from writing the
 * same day. Writer identity (role id / generation / card / memory epoch) is
 * re-verified by the diary runtime before the entry is committed.
 */

const DEFAULTS = Object.freeze({
  delayMs: 45_000,
  intervalMs: 90_000,
  busyRetryMs: 30_000,
  activityPollMs: 1_000,
  maxPerRun: 3,
  maxRetries: 3,
});

// Results that only mean "not now": the hook was busy, or the user was active
// while the day was read or the request was in flight. Retry later (bounded).
const TRANSIENT_REASONS = new Set(["busy", "aborted", "canCommit", "canCommit-false"]);
const TRANSIENT_ERRORS = new Set(["identity-changed-during-source", "can-commit-false", "canCommit", "aborted"]);

function isTransient(result) {
  if (!result) return false;
  if (TRANSIENT_REASONS.has(result.reason)) return true;
  return Boolean(result.result && TRANSIENT_ERRORS.has(result.result.error));
}

function positive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * @param {object} deps
 * @param {{ tryAdvance: Function }} deps.hook - shared diary hook
 * @param {() => { memoryEnabled?: boolean, lifeStream?: boolean, modelAutonomy?: boolean, hasModelKey?: boolean }} deps.readSettings
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 * @param {(entry: object) => void} [deps.log]
 * @param {object} [deps.advanceContext] - extra ctx for tryAdvance (clock/gate/budget);
 *   its `gate` is used to wait while the pet is busy and to cancel a request as
 *   soon as the user becomes active (the result would be discarded anyway).
 */
function createDiaryStartupBackfill(deps = {}) {
  if (!deps.hook || typeof deps.hook.tryAdvance !== "function") {
    throw new Error("createDiaryStartupBackfill requires hook.tryAdvance()");
  }
  if (typeof deps.readSettings !== "function") {
    throw new Error("createDiaryStartupBackfill requires readSettings()");
  }
  const setTimeoutFn = deps.setTimeout || setTimeout;
  const clearTimeoutFn = deps.clearTimeout || clearTimeout;
  const delayMs = positive(deps.delayMs, DEFAULTS.delayMs);
  const intervalMs = positive(deps.intervalMs, DEFAULTS.intervalMs);
  const busyRetryMs = positive(deps.busyRetryMs, DEFAULTS.busyRetryMs);
  const activityPollMs = positive(deps.activityPollMs, DEFAULTS.activityPollMs);
  const maxPerRun = positive(deps.maxPerRun, DEFAULTS.maxPerRun);
  const maxRetries = Number.isInteger(deps.maxRetries) && deps.maxRetries >= 0 ? deps.maxRetries : DEFAULTS.maxRetries;
  const gate = (deps.advanceContext && deps.advanceContext.gate) || null;
  const log = typeof deps.log === "function" ? deps.log : () => {};

  let timer = null;
  let watch = null;
  let abort = null;
  let state = "idle"; // idle | waiting | running | done | stopped
  let written = 0;
  let retries = 0;
  let lastReason = null;

  function finish(reason) {
    if (state === "stopped") return;
    state = "done";
    lastReason = reason;
    log({ type: "diary-startup-done", reason, written });
  }

  function schedule(ms) {
    state = "waiting";
    timer = setTimeoutFn(() => {
      timer = null;
      tick().catch((err) => finish("error:" + String(err && err.message ? err.message : err)));
    }, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  function retryLater(reason) {
    if (retries >= maxRetries) return finish(reason);
    retries += 1;
    lastReason = reason;
    return schedule(busyRetryMs);
  }

  function activityEpoch() {
    if (!gate || typeof gate.captureSnapshot !== "function") return null;
    const snap = gate.captureSnapshot();
    return snap && snap.activityEpoch != null ? snap.activityEpoch : null;
  }

  function clearWatch() {
    if (watch != null) {
      clearTimeoutFn(watch);
      watch = null;
    }
  }

  // Any user activity bumps the gate's activity epoch, which makes the diary job
  // stale before commit. Cancel the request right away instead of paying for it.
  function watchActivity(startEpoch, controller) {
    if (startEpoch == null || !controller) return;
    watch = setTimeoutFn(() => {
      watch = null;
      if (state !== "running" || controller.signal.aborted) return;
      if (activityEpoch() !== startEpoch) {
        try { controller.abort(); } catch { /* ignore */ }
        return;
      }
      watchActivity(startEpoch, controller);
    }, activityPollMs);
    if (watch && typeof watch.unref === "function") watch.unref();
  }

  async function tick() {
    if (state === "stopped") return;
    const settings = deps.readSettings() || {};
    // Memory off / model features off / no key: skip silently (rule 33). Diary
    // composing already requires life stream + model autonomy (diary-compose
    // permissionsOk); checking here avoids a pointless source scan.
    if (settings.memoryEnabled !== true) return finish("memory-off");
    if (settings.lifeStream !== true || settings.modelAutonomy !== true) return finish("model-off");
    if (settings.hasModelKey !== true) return finish("no-key");
    if (deps.isUpdating?.()) return retryLater("updating");
    // The pet is busy (chat, voice, an autonomy round holding the lease, locked,
    // fullscreen...): try again later. Startup does not wait for the long quiet window.
    if (gate && typeof gate.canReserve === "function") {
      const check = gate.canReserve({ requiresBudget: false, requiresQuiet: false }) || {};
      if (check.ok === false) {
        return check.reason === "disabled" ? finish("gate-disabled") : retryLater("gate-" + check.reason);
      }
    }

    const model = deps.captureModel?.();
    state = "running";
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    abort = controller;
    const signal = controller ? controller.signal : undefined;
    const startEpoch = activityEpoch();
    watchActivity(startEpoch, controller);
    let result;
    let failure = null;
    try {
      result = await deps.hook.tryAdvance({
        ...(deps.advanceContext || {}),
        signal,
        canCommit: () => {
          if (state !== "running" || signal?.aborted || activityEpoch() !== startEpoch || deps.isUpdating?.()) return false;
          const live = deps.readSettings() || {};
          return live.memoryEnabled === true && live.lifeStream === true && live.modelAutonomy === true &&
            live.hasModelKey === true && (deps.isModelCurrent?.(model) ?? true);
        },
      });
    } catch (err) {
      failure = err;
    } finally {
      clearWatch();
      if (abort === controller) abort = null;
    }
    if (state === "stopped") return;
    if (result && result.didWork) {
      written += 1;
      log({ type: "diary-startup-wrote", roleId: result.roleId, target_date: result.target_date });
      if (written >= maxPerRun) return finish("batch-cap");
      return schedule(intervalMs);
    }
    // Cancelled because the user became active (stop() is handled above): however
    // the hook reported it, nothing was written, so try again later.
    if (controller && controller.signal.aborted) return retryLater("activity");
    if (failure) throw failure;
    const reason = (result && (result.reason || (result.result && result.result.error))) || "no-progress";
    // Hook busy, or the user was active while the day was read / requested:
    // nothing was written and the day keeps no cooldown, so try again later.
    if (isTransient(result)) return retryLater(reason);
    // Nothing left, or this attempt failed: stop for this launch. A failed day
    // keeps its retry cooldown; the autonomy rounds and the next launch retry it.
    return finish(reason);
  }

  function start() {
    if (state !== "idle") return getStatus();
    schedule(delayMs);
    return getStatus();
  }

  function stop() {
    if (timer != null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    clearWatch();
    if (abort) {
      try { abort.abort(); } catch { /* ignore */ }
      abort = null;
    }
    state = "stopped";
    return getStatus();
  }

  function getStatus() {
    return { state, written, lastReason };
  }

  return { start, stop, getStatus, cancel: () => abort?.abort() };
}

module.exports = { createDiaryStartupBackfill, DEFAULTS };
