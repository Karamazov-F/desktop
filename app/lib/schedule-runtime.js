"use strict";

const { randomUUID } = require("node:crypto");
const { latestOccurrence } = require("./schedule-time");
const diagnostics = require("./reminder-diagnostics");

const CATCH_UP_DELAY_MS = 45_000;
const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CATCH_UP_SPACING_MS = 90_000;
const CATCH_UP_BATCH_SIZE = 3;
const RETRY_INITIAL_MS = 60_000;
const RETRY_MAX_MS = 15 * 60_000;
const MODEL_FAILURE_LIMIT = 2;

function createScheduleRuntime({ clock, store, currentOwner, eligible, generate, deliver,
  onRoleChanged = () => {}, reportFailure = () => {} }) {
  const undoLater = new Map();
  const retries = new Map();
  let observed = new Set();
  let activation, job, stopped = false;
  let forwardJumpEpoch = clock.getForwardJumpEpoch();

  function sameOwner(owner) {
    const live = currentOwner();
    return live?.roleId === owner.roleId && live.version === owner.version;
  }

  function setFired(roleId, changes) {
    return store.update(roleId, events => {
      let changed = false;
      const next = events.map(event => {
        const updates = changes.filter(entry => entry.id === event.id && event.fired[entry.date] === entry.before &&
          (!event.deleted || entry.before !== undefined));
        if (!updates.length) return event;
        changed = true;
        const fired = { ...event.fired };
        for (const { date, value } of updates) {
          if (value === undefined) delete fired[date];
          else fired[date] = value;
        }
        return { ...event, fired };
      });
      return changed ? next : undefined;
    });
  }

  function undoPending(owner, occurrence, marker) {
    const change = { id: occurrence.id, date: occurrence.date, before: marker };
    const result = setFired(owner.roleId, [change]);
    if (result.status !== "ready") undoLater.set(owner.roleId, change);
  }

  function pendingWithdrawal(roleId, eventId) {
    if (job && job.owner.roleId === roleId && job.occurrence.id === eventId && !job.committing) {
      return { date: job.occurrence.date, before: job.marker };
    }
    const retry = undoLater.get(roleId);
    if (retry && retry.id === eventId) return { date: retry.date, before: retry.before };
  }

  function cancel(reason, roleId, eventId) {
    const deleted = reason === "event-deleted";
    if (deleted && undoLater.get(roleId)?.id === eventId) undoLater.delete(roleId);
    if (!job || (roleId !== undefined && job.owner.roleId !== roleId) ||
        (eventId !== undefined && job.occurrence.id !== eventId)) return;
    const pending = job;
    job = null;
    pending.controller.abort(reason);
    pending.unblock(true);
    // A renderer send may be unconfirmed, but a saved chat row already delivered
    // the reminder to one surface. An ambiguous append failure must also remain deduplicated.
    // A successful deletion already withdrew any known undelivered marker in its own write.
    if (!deleted && !pending.committing) undoPending(pending.owner, pending.occurrence, pending.marker);
  }

  function rearm(roleId, time) {
    activation = { roleId, readyAt: time.monoMs + CATCH_UP_DELAY_MS, activatedAt: time.utcMs,
      batch: [], nextCatchUpAt: time.monoMs };
  }

  function rearmAfterForwardJump(time) {
    const epoch = clock.getForwardJumpEpoch();
    if (forwardJumpEpoch === epoch) return false;
    forwardJumpEpoch = epoch;
    cancel("clock-forward");
    rearm(currentOwner()?.roleId, time);
    return true;
  }

  function roleChanged(roleId = currentOwner()?.roleId) {
    if (stopped || activation?.roleId === roleId) return;
    cancel("role-change");
    rearm(roleId, clock.now());
    onRoleChanged(roleId);
  }

  function onResume() {
    if (stopped) return;
    const time = clock.now();
    forwardJumpEpoch = clock.getForwardJumpEpoch();
    cancel("resume");
    rearm(currentOwner()?.roleId, time);
  }

  async function run(pending, time, catchUp) {
    const { owner, occurrence, controller, marker } = pending;
    const key = retryKey(owner.roleId, occurrence);
    const previous = retries.get(key);
    const useLocalFallback = (previous?.modelFailures ?? 0) >= MODEL_FAILURE_LIMIT;
    const isCurrent = () => job === pending && !controller.signal.aborted && sameOwner(owner);
    const retry = (retryTime, modelFailed = false) => {
      const delay = previous ? Math.min(previous.delay * 2, RETRY_MAX_MS) : RETRY_INITIAL_MS;
      retries.set(key, { modelFailures: (previous?.modelFailures ?? 0) + Number(modelFailed), delay,
        nextAt: retryTime.monoMs + delay, expiresAt: occurrence.utcMs + CATCH_UP_WINDOW_MS });
      cancel("undelivered");
    };
    const details = { title: occurrence.event.title, note: occurrence.event.note, at: occurrence.local,
      timezone: occurrence.event.timezone, now: time.utcIso, lateMinutes: Math.floor((time.utcMs - occurrence.utcMs) / 60_000) };
    const context = { owner, event: occurrence.event, details, catchUp, useLocalFallback, signal: controller.signal, isCurrent,
      turnId: randomUUID() };
    try {
      let reply;
      try {
        reply = await generate(context);
      } catch (error) {
        if (job === pending) reportFailure(error);
      }
      if (job !== pending) return true;
      const hasReply = Boolean(reply?.text?.trim());
      if (hasReply && previous && !useLocalFallback) previous.modelFailures = 0;
      const deliveryTime = clock.now();
      if (rearmAfterForwardJump(deliveryTime)) return true;
      const age = deliveryTime.utcMs - occurrence.utcMs;
      if (!isCurrent() || age < 0 || age > CATCH_UP_WINDOW_MS) {
        cancel("undelivered");
        return true;
      }
      if (!hasReply) {
        diagnostics.record(owner.roleId, "generation-failed", occurrence.id);
        retry(deliveryTime, !useLocalFallback);
        return true;
      }
      if (!eligible()) {
        cancel("undelivered");
        return true;
      }
      // The delivery adapter marks the first possible chat write, after preflight.
      if (deliver(reply, context, () => { pending.committing = true; }) !== true) {
        if (pending.committing) cancel("undelivered");
        else retry(clock.now());
        return true;
      }
      pending.committing = true;
      const deliveredAt = clock.now();
      setFired(owner.roleId, [{ id: occurrence.id, date: occurrence.date, before: marker, value: deliveredAt.utcIso }]);
    } catch (error) {
      if (job === pending) {
        if (pending.committing) cancel("reminder-failed");
        else retry(clock.now());
        reportFailure(error);
      }
    } finally {
      if (pending.committing) {
        retries.delete(key);
        if (catchUp) activation.nextCatchUpAt = clock.now().monoMs + CATCH_UP_SPACING_MS;
      }
      if (job === pending) job = null;
    }
    return true;
  }

  function occurrences(events, time) {
    const due = [];
    for (const event of events) {
      if (event.deleted) continue;
      const occurrence = latestOccurrence(event, time.utcMs);
      if (occurrence && !Object.hasOwn(event.fired, occurrence.date)) {
        due.push({ ...occurrence, id: event.id, event });
      }
    }
    return due.sort((a, b) => a.utcMs - b.utcMs || a.id.localeCompare(b.id));
  }

  function occurrenceKey({ id, date }) {
    return id + "/" + date;
  }

  function retryKey(roleId, occurrence) {
    return roleId + "/" + occurrenceKey(occurrence);
  }

  async function tick() {
    if (stopped) return false;
    const time = clock.now(), owner = currentOwner();
    if (activation?.roleId !== owner?.roleId) roleChanged(owner?.roleId);
    if (rearmAfterForwardJump(time)) return false;
    if (job && !sameOwner(job.owner)) cancel("owner-change");
    if (!owner || job || time.monoMs < activation.readyAt) return false;
    for (const [key, retry] of retries) {
      if (time.utcMs > retry.expiresAt) retries.delete(key);
    }
    const undo = undoLater.get(owner.roleId);
    if (undo) {
      if (setFired(owner.roleId, [undo]).status !== "ready") return false;
      undoLater.delete(owner.roleId);
    }
    const record = store.load(owner.roleId);
    if (record.status !== "ready") return false;
    const due = occurrences(record.events, time);
    // One observation per occurrence even if a busy chat defers delivery for many ticks.
    const pendingDue = new Set();
    for (const item of due) {
      const key = retryKey(owner.roleId, item);
      if (!observed.has(key)) diagnostics.record(owner.roleId, "due", item.id);
      pendingDue.add(key);
    }
    observed = pendingDue;
    const inWindow = item => time.utcMs - item.utcMs <= CATCH_UP_WINDOW_MS;
    const missed = due.filter(item => !inWindow(item));
    if (missed.length) setFired(owner.roleId, missed.map(({ id, date }) => ({ id, date, value: "missed" })));
    if (!eligible()) return false;
    const ready = due.filter(item => inWindow(item) &&
      (retries.get(retryKey(owner.roleId, item))?.nextAt ?? 0) <= time.monoMs);
    let occurrence = ready.find(item => item.utcMs > activation.activatedAt);
    const catchUp = !occurrence;
    if (catchUp && time.monoMs >= activation.nextCatchUpAt) {
      const catchUpByKey = new Map(ready.map(item => [occurrenceKey(item), item]));
      activation.batch = activation.batch.filter(key => catchUpByKey.has(key));
      const [earliestReady] = catchUpByKey.keys();
      // An earlier occurrence may have become ready while this batch was waiting.
      if (activation.batch[0] !== earliestReady) {
        activation.batch = [...catchUpByKey.keys()].slice(0, CATCH_UP_BATCH_SIZE);
      }
      occurrence = catchUpByKey.get(activation.batch[0]);
    }
    if (!occurrence) return false;

    const marker = "pending:" + time.utcIso;
    const saved = setFired(owner.roleId, [{ id: occurrence.id, date: occurrence.date, value: marker }]);
    if (saved.status !== "ready" || !saved.changed) return false;
    const controller = new AbortController();
    let unblock;
    const cancelled = new Promise(resolve => { unblock = resolve; });
    const pending = job = { owner, occurrence, marker, controller, unblock, committing: false };
    return Promise.race([run(pending, time, catchUp), cancelled]);
  }

  function stop() {
    stopped = true;
    cancel("stop");
  }

  rearm(currentOwner()?.roleId, clock.now());
  return { tick, cancel, pendingWithdrawal, roleChanged, onResume, stop };
}

module.exports = { createScheduleRuntime, CATCH_UP_DELAY_MS, CATCH_UP_WINDOW_MS, CATCH_UP_SPACING_MS, CATCH_UP_BATCH_SIZE };
