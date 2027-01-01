/**
 * Petting: the pointer rubbing back and forth over the pet's head. A rub
 * counts once the pointer has turned round REVERSALS times within WINDOW_MS,
 * each stroke at least MIN_STROKE px long (Haku 2026-10-28: three strokes);
 * it lasts while the pointer keeps stroking and ends HOLD_MS after it stops.
 *
 * Pure and time-driven: the caller passes pointer x and the time in ms.
 * Renderer loads this as a script; Node tests require() it.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PetPetting = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const REVERSALS = 3;
  const WINDOW_MS = 1500;
  const MIN_STROKE = 6;
  const HOLD_MS = 900;

  function createPetting() {
    let anchor = null;      // x where the current stroke turned last
    let direction = 0;      // -1 left, 1 right, 0 unknown
    let turns = [];         // times of recent turns
    let active = false;
    let lastStrokeAt = -Infinity;

    function reset() {
      anchor = null;
      direction = 0;
      turns = [];
    }

    /**
     * The pointer is over the head at x. Returns "start" the moment a rub is
     * recognised, "rub" while it goes on, null otherwise.
     */
    function over(x, at) {
      if (!Number.isFinite(x) || !Number.isFinite(at)) return null;
      if (anchor == null) { anchor = x; return active ? "rub" : null; }
      const moved = x - anchor;
      const towards = Math.sign(moved);
      if (towards === 0) return active ? "rub" : null;
      if (active) lastStrokeAt = at;                  // any stroke keeps a rub going
      if (direction === 0) {
        if (Math.abs(moved) >= MIN_STROKE) { direction = towards; anchor = x; }
      } else if (towards === direction) {
        anchor = x;                                   // the stroke goes on
      } else if (Math.abs(moved) >= MIN_STROKE) {
        direction = towards;                          // turned round after a full stroke
        anchor = x;
        turns = turns.filter(t => at - t < WINDOW_MS);
        turns.push(at);
        lastStrokeAt = at;
        if (!active && turns.length >= REVERSALS) { active = true; return "start"; }
      }
      return active ? "rub" : null;
    }

    /** The pointer left the head. Strokes so far are forgotten. */
    function away() {
      reset();
    }

    /** Whether a rub is going on at `at`; it ends HOLD_MS after the last stroke. */
    function rubbing(at) {
      if (active && at - lastStrokeAt > HOLD_MS) { active = false; reset(); }
      return active;
    }

    return { over, away, rubbing };
  }

  return { REVERSALS, WINDOW_MS, MIN_STROKE, HOLD_MS, createPetting };
});
