"use strict";

/** Compatibility interface for autonomy/diary request hooks.
 * No daily quota. Counts are process-local diagnostics, never authorization.
 * Legacy dailyLimit options, ledgers and blocked markers are ignored.
 * No user files are read, rewritten or deleted.
 */
function createAutonomyBudget(_userData) {
  const attempts = new Map();
  function snapshot(day) {
    return { day, used: attempts.get(day) || 0, limit: Infinity, remaining: Infinity };
  }
  return {
    remaining: () => Infinity,
    snapshot,
    tryConsume(day, n = 1) {
      if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        return { ok: false, error: "illegal-ymd" };
      }
      if (!Number.isSafeInteger(n) || n < 1) return { ok: false, error: "illegal-n" };
      attempts.set(day, (attempts.get(day) || 0) + n);
      return { ok: true, ...snapshot(day) };
    },
  };
}
module.exports = { createAutonomyBudget };
