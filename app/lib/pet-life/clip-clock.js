/**
 * Frame index of a clip from the time spent in it. Playback always runs at the
 * clip's own rate; nothing here speeds a clip up or slows it down.
 * Renderer loads this as a script after animation-transitions.js; Node tests
 * require() it. The cycle length comes from animation-transitions, so the
 * clock and clipTiming never disagree.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("../animation-transitions"));
  } else {
    root.PetClipClock = factory(root.PetAnimationTransitions);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Transitions) {
  const { cycleSteps } = Transitions;

  /**
   * @param {{count:number, intervalMs:number, loop?:boolean, pingpong?:boolean}} clip
   * @param {number} elapsedMs time since the clip started
   * @returns {number} index into the clip's frames
   */
  function frameIndex(clip, elapsedMs) {
    const count = Math.floor(Number(clip?.count) || 0);
    const interval = Number(clip?.intervalMs) || 0;
    if (count <= 0 || !(interval > 0)) return 0;
    const step = Math.floor(Math.max(0, Number(elapsedMs) || 0) / interval);
    if (!clip.loop) return Math.min(step, count - 1);
    const cycle = cycleSteps(count, Boolean(clip.pingpong));
    const at = step % cycle;
    return at < count ? at : cycle - at;
  }

  /** True once a one-shot clip has shown its last frame for a full interval. */
  function finished(clip, elapsedMs) {
    if (clip?.loop) return false;
    const count = Math.floor(Number(clip?.count) || 0);
    const interval = Number(clip?.intervalMs) || 0;
    if (count <= 0 || !(interval > 0)) return true;
    return Math.max(0, Number(elapsedMs) || 0) >= count * interval;
  }

  return { frameIndex, finished, cycleSteps };
});
