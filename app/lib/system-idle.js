"use strict";

// The travel host samples once a second. Give a busy user time to finish
// the current interaction, but never replay an old return.
const RETURN_WINDOW_MS = 125_000;
const SAMPLE_GAP_MS = 5_000;

function createSystemIdle(now) {
  let last, pending, inputBoundary = now(), returnBoundary = -Infinity;
  function reset({ discardPriorIdle = false } = {}) {
    last = pending = null;
    inputBoundary = now();
    if (discardPriorIdle) returnBoundary = inputBoundary;
  }
  function sample(seconds) {
    if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > Number.MAX_SAFE_INTEGER / 1000) return reset();
    const at = now();
    if (at < inputBoundary || (last && at < last.at)) reset();
    if (last && at - last.at > SAMPLE_GAP_MS) last = pending = null;
    // Whole seconds put the last input in (lower, upper]. Require the whole
    // interval to follow a protected boundary, including for a later return.
    const upper = at - seconds * 1000, lower = upper - 1000;
    if (seconds >= 60) pending = null;
    else if (last?.seconds >= 60 && last.lower >= returnBoundary) {
      pending = { previousIdleMs: last.seconds * 1000, expires: at + RETURN_WINDOW_MS };
    }
    last = { seconds, at, lower };
    if (lower >= inputBoundary) {
      inputBoundary = upper;
      return (seconds + 1) * 1000;
    }
  }
  function currentMs() {
    return last && now() - last.at <= SAMPLE_GAP_MS ? last.seconds * 1000 : null;
  }
  function hasReturn() {
    return Boolean(pending && now() < pending.expires && currentMs() !== null);
  }
  function takeReturn() {
    const event = pending;
    pending = null;
    if (currentMs() === null) return { returned: null, previousIdleMs: null };
    return event && now() < event.expires
      ? { returned: true, previousIdleMs: event.previousIdleMs }
      : { returned: false, previousIdleMs: null };
  }
  return { sample, currentMs, hasReturn, takeReturn, reset };
}

module.exports = { createSystemIdle };
