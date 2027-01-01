/**
 * One directed step: window delta plus a clock that reaches "done".
 * Renderer loads this as a script; Node tests require() it.
 * Frame playback stays on setTimeout with this clock. requestAnimationFrame
 * is a different clock and can stall while the walk interval keeps cycling.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PetLocomotion = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const LOCOMOTION_IDS = ["walk", "run"];
  const MOVE_DIRS = ["left", "right", "up", "down", "current"];

  /**
   * Resolve a requested gait against the states available on one surface.
   * @param {string} name Requested action id.
   * @param {(name: string) => boolean} has Whether the surface has that state.
   * @returns {string} Walk only when run is absent and walk is available.
   */
  function gaitFor(name, has) {
    return name === "run" && !has("run") && has("walk") ? "walk" : name;
  }

  function isLocomotion(id) {
    return LOCOMOTION_IDS.includes(id);
  }

  function directionFromText(text) {
    const raw = String(text || "");
    const lower = raw.toLowerCase();
    const left = /左|向左|\bleft\b/.test(lower); // i18n-keep: 识别中文方向指令
    const right = /右|向右|\bright\b/.test(lower); // i18n-keep: 识别中文方向指令
    const up = /向上|往上|上边|\bup\b/.test(lower); // i18n-keep: 识别中文方向指令
    const down = /向下|往下|下边|\bdown\b/.test(lower); // i18n-keep: 识别中文方向指令
    if (left && !right) return "left";
    if (right && !left) return "right";
    if (up && !down) return "up";
    if (down && !up) return "down";
    return null;
  }

  /**
   * Walk/run always travel. An explicit move travels even with another action.
   * @returns {{ direction: string, distance: number, action: string } | null}
   */
  function travelRequest({ action, move, line } = {}) {
    const dir = move && MOVE_DIRS.includes(String(move.direction)) ? String(move.direction) : null;
    if (!dir && !isLocomotion(action)) return null;
    let distance = Number(move && move.distance);
    if (!Number.isFinite(distance)) distance = 220;
    return {
      direction: dir || directionFromText(line) || "current",
      distance,
      action: action || "walk",
    };
  }

  function createSession({ dx = 0, dy = 0, reduceMotion = false, startedAt = 0, cycleMs = 0 } = {}) {
    const x0 = Number(dx) || 0;
    const y0 = Number(dy) || 0;
    const dist = Math.hypot(x0, y0);
    const instant = dist === 0 || Boolean(reduceMotion);
    const baseDuration = instant
      ? (reduceMotion ? 200 : 700)
      : Math.max(700, Math.min(2800, Math.round(dist * 8)));
    const cycle = Number(cycleMs);
    const durationMs = !instant && Number.isFinite(cycle) && cycle > 0
      ? Math.ceil(baseDuration / cycle) * cycle : baseDuration;
    let accX = 0;
    let accY = 0;
    let finished = false;
    return {
      dx: x0,
      dy: y0,
      durationMs,
      startedAt,
      step(now) {
        if (finished) return { nudge: { dx: 0, dy: 0 }, done: true };
        const elapsed = Math.max(0, Number(now) - startedAt);
        const done = elapsed >= durationMs;
        let targetX = x0;
        let targetY = y0;
        if (!instant && !done) {
          const t = durationMs > 0 ? elapsed / durationMs : 1;
          const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
          targetX = x0 * ease;
          targetY = y0 * ease;
        }
        const nudge = { dx: targetX - accX, dy: targetY - accY };
        accX = targetX;
        accY = targetY;
        if (done) finished = true;
        return { nudge, done };
      },
    };
  }

  function nextWindowBounds({ x, y, dx, dy, work, width, height }) {
    const nextX = Number(x) + (Number(dx) || 0);
    const nextY = Number(y) + (Number(dy) || 0);
    const maxX = work.x + work.width - width;
    const maxY = work.y + work.height - height;
    return {
      x: Math.max(work.x, Math.min(maxX, nextX)),
      y: Math.max(work.y, Math.min(maxY, nextY)),
    };
  }

  return {
    LOCOMOTION_IDS,
    MOVE_DIRS,
    gaitFor,
    isLocomotion,
    directionFromText,
    travelRequest,
    createSession,
    nextWindowBounds,
  };
});
