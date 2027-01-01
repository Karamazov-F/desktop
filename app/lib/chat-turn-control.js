"use strict";

const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

/** Main-process ownership of the single active user conversation turn.
 * The caller validates the IPC sender and actual role before calling begin().
 * A model/renderer turn ID alone never proves ownership.
 */
const DEFAULT_TTL_MS = 60_000;
function createChatTurnControl({ nowMono = () => performance.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  if (typeof nowMono !== "function" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new TypeError("Invalid chat turn clock or lifetime");
  }
  let active = null;
  let latest = null;
  let pendingReaction = null;
  const records = new WeakMap();

  function cancel(reason = "cancelled") {
    const previous = active;
    const reaction = pendingReaction;
    active = null;
    pendingReaction = null;
    if (reason !== "expired") latest = null;
    if (previous) {
      previous.done = true;
      previous.controller.abort(reason);
    }
    reaction?.controller.abort(reason);
    return Boolean(previous || reaction);
  }

  function begin(roleId, sessionVersion) {
    if (typeof roleId !== "string" || !roleId || roleId.length > 256 ||
        /[\u0000-\u001f\u007f]/u.test(roleId) ||
        !Number.isSafeInteger(sessionVersion) || sessionVersion < 0) {
      throw new TypeError("Invalid chat turn identity");
    }
    const started = nowMono();
    if (!Number.isFinite(started)) throw new TypeError("Invalid chat turn time");
    cancel("superseded");
    const controller = new AbortController();
    const token = Object.freeze({ roleId, sessionVersion, turnId: randomUUID(), signal: controller.signal });
    const record = { token, controller, started, waitingSince: null, done: false };
    records.set(token, record);
    active = record;
    latest = record;
    return token;
  }

  function isCurrent(token) {
    const record = token && typeof token === "object" ? records.get(token) : null;
    if (!record || record !== active || record.done || record.controller.signal.aborted) return false;
    const elapsed = activeTime(token);
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= ttlMs) {
      cancel("expired");
      return false;
    }
    return true;
  }

  function activeTime(token) {
    const record = records.get(token);
    return record ? (record.waitingSince ?? nowMono()) - record.started : NaN;
  }

  async function duringUserWait(token, wait) {
    if (!isCurrent(token)) return false;
    const record = records.get(token);
    record.waitingSince = nowMono();
    try {
      return await wait();
    } finally {
      record.started += nowMono() - record.waitingSince;
      record.waitingSince = null;
    }
  }

  // A queued react_now can outlive a successful reply, within the same
  // turn's expiry and cancellation boundary.
  async function runReaction(token, play) {
    if (!isCurrent(token) || pendingReaction) return;
    const controller = new AbortController();
    const reaction = pendingReaction = { token, controller };
    const isCurrentReaction = () => {
      if (pendingReaction !== reaction || controller.signal.aborted) return false;
      const elapsed = activeTime(token);
      if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < ttlMs) return true;
      cancel("expired");
      return false;
    };
    try {
      return await play({ signal: controller.signal, isCurrent: isCurrentReaction });
    } finally {
      if (pendingReaction === reaction) pendingReaction = null;
    }
  }

  function finish(token, { preserveReaction = false } = {}) {
    const record = token && typeof token === "object" ? records.get(token) : null;
    if (record && record === latest && record.controller.signal.reason === "expired") {
      latest = null;
      return true;
    }
    if (!record || record !== active || record.done) return false;
    if (!preserveReaction || pendingReaction?.token !== token) return cancel("finished");
    active = latest = null;
    record.done = true;
    record.controller.abort("finished");
    return true;
  }

  // Only for releasing UI feedback / explaining an expired latest request.
  // This does not authorize model actions or writes after expiry.
  function isLatest(token) {
    return Boolean(token && typeof token === "object" && records.get(token) === latest && latest);
  }

  function cancelRole(roleId, reason = "role-invalidated") {
    return (latest?.token.roleId === roleId || pendingReaction?.token.roleId === roleId) ? cancel(reason) : false;
  }

  return { begin, isCurrent, isLatest, finish, cancelRole, cancelAll: cancel, activeTime, duringUserWait, runReaction };
}

module.exports = { createChatTurnControl, DEFAULT_TTL_MS };
