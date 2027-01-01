/**
 * Program motion for the pet's body: the squash spring, the mirrored turn,
 * and constant-speed travel along the ground. Clips are never sped up or
 * slowed down; travel moves at one fixed speed per moving clip (Haku
 * 2026-10-27: no speed changes for now; 2026-10-28: one default speed for
 * every pack).
 *
 * Pure and time-driven: the caller passes times in ms. Renderer loads this
 * as a script after pet-geometry.js; Node tests require() it.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("../pet-geometry"));
  } else {
    root.PetMotion = factory(root.PetGeometry);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Geometry) {
  const SQUASH = -0.06;
  const TURN_MS = 180;
  /** Travel speed in drawn pet widths per second; any other moving clip walks. */
  const SPEEDS = Object.freeze({ walk: 0.8, run: 1.6, trot: 1.6 });
  const MIN_TRAVEL = 8;

  /** Damped spring impulse response; 0 before the impulse. */
  function spring(dt, amp, freq = 14, damp = 8) {
    if (dt < 0) return 0;
    return amp * Math.exp(-damp * dt) * Math.cos(freq * dt);
  }

  /** Squash of a body that was hit at the given impulse times (seconds): { sx, sy }. */
  function squash(impulses, atSeconds) {
    let sy = 1;
    for (const t of impulses) sy += spring(atSeconds - t, SQUASH);
    return { sx: 1 + (1 - sy) * 0.6, sy };
  }

  /** Selected squashhop; 219 is the reference canvas height in logical pixels. */
  function hop(p, height = 219, lift = 24 / 219, strength = 1) {
    p = Math.max(0, Math.min(1, p));
    if (p === 1) return { sx: 1, sy: 1, dy: 0 };
    if (p < .2) { const q = p/.2 * strength; return { sx: 1+.10*q, sy: 1-.16*q, dy: 0 }; }
    if (p < .72) { const o = Math.sin((p-.2)/.52*Math.PI); return { sx: 1-.06*o*strength, sy: 1+.06*o*strength, dy: -lift*o*height }; }
    const o = Math.sin((p-.72)/.28*Math.PI);
    return { sx: 1+.10*o*strength, sy: 1-.14*o*strength, dy: 0 };
  }

  // Use the food hop's compression and extension around the physical arc.
  // CSS y grows downward. Bound the rise above the target by the ceiling.
  const PERCH_TIMING = Object.freeze({ compress: 90, jump: 360, fade: 160, settle: 200 });
  function perchJump(from, to, minY, elapsed) {
    const { compress, jump } = PERCH_TIMING;
    if (elapsed < compress) return { ...from, squash: hop(.2 * elapsed / compress, 219, 0) };
    const p = Math.min(1, (elapsed - compress) / jump);
    // y = to.y at p=1. Equal end heights of the extra arc preserve both anchors.
    const rise = Math.min(28, Math.max(0, to.y - minY));
    const arc = (from.y - to.y + 4 * rise) * p * (1 - p);
    return { x: from.x + (to.x - from.x) * p,
      y: from.y + (to.y - from.y) * p - arc,
      squash: hop(.2 + .52 * p, 219, 0), done: p === 1 };
  }

  const sign = facing => (facing === "left" ? -1 : 1);

  /**
   * Horizontal scale for a pet drawn facing right: -1 when it faces left,
   * passing through zero during a turn so the flip reads as turning round.
   */
  function facingScale(turn, at) {
    if (!turn) return 1;
    const t = (at - turn.at) / TURN_MS;
    if (t >= 1) return sign(turn.to);
    return Geometry.turnScale(sign(turn.from), sign(turn.to), Math.max(0, t));
  }

  /** Held-pet tuning, independent of sprite size and of throw/landing physics. */
  const SWING = Object.freeze({
    limit: 16 * Math.PI / 180, // radians: gentle enough for a whole frame-animation sprite
    fullSpeed: 900,           // pointer CSS px/s at the maximum target angle
    smoothSeconds: 0.035,     // bounded pointer-speed exponential filter time constant
    frequency: 40,            // rad/s; critical damping is always 2 * frequency
    stepSeconds: 1 / 240,     // maximum target/filter sampling step
    maxSeconds: 0.5,          // bound work after a stall; includes 5fps frames in full
  });

  /**
   * A bounded, smoothed pointer speed sets the held body's target angle. Positive
   * rotates clockwise, so the body leans left as the hand moves right. Bound the
   * speed BEFORE filtering: a single huge sample must not prolong the return.
   * A critically damped spring follows the target without repeated oscillation.
   * Each small filter step uses the spring's analytic solution, so even coarse
   * frames cannot make it unstable. State speed is separate from throw samples.
   */
  function swing({ angle, vel, speed = 0 }, pointerSpeed, elapsed) {
    let left = Math.min(Math.max(0, elapsed), SWING.maxSeconds);
    const safeSpeed = Number.isFinite(pointerSpeed) ? pointerSpeed : 0;
    const input = Math.max(-SWING.fullSpeed, Math.min(SWING.fullSpeed, safeSpeed));
    const omega = SWING.frequency;
    while (left > 1e-9) {
      const dt = Math.min(left, SWING.stepSeconds);
      left -= dt;
      speed += (input - speed) * (1 - Math.exp(-dt / SWING.smoothSeconds));
      const target = speed / SWING.fullSpeed * SWING.limit;
      const error = angle - target, transient = vel + omega * error;
      const decay = Math.exp(-omega * dt);
      angle = target + (error + transient * dt) * decay;
      vel = (vel - omega * transient * dt) * decay;
      if (Math.abs(angle) > SWING.limit) { angle = Math.sign(angle) * SWING.limit; vel = 0; }
    }
    return { angle, vel, speed };
  }

  /**
   * 2-D affine maps in canvas setTransform order [a, b, c, d, e, f]:
   * x' = a·x + c·y + e, y' = b·x + d·y + f.
   */
  const Affine = Object.freeze({
    /** `outer` after `inner`. */
    compose(outer, inner) {
      const [a, b, c, d, e, f] = outer, [A, B, C, D, E, F] = inner;
      return [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
    },
    /** A turn by `angle` (radians, clockwise on screen) around (x, y). */
    rotateAbout(angle, x, y) {
      const cos = Math.cos(angle), sin = Math.sin(angle);
      return [cos, sin, -sin, cos, x - cos * x + sin * y, y - sin * x - cos * y];
    },
    apply([a, b, c, d, e, f], x, y) {
      return { x: a * x + c * y + e, y: b * x + d * y + f };
    },
    invert([a, b, c, d, e, f]) {
      const det = a * d - b * c;
      return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
    },
  });

  /** True for the clips that travel: walk, run and trot. */
  function isMoving(state) {
    return typeof state === "string" && Object.prototype.hasOwnProperty.call(SPEEDS, state);
  }

  /** Pixels per second for a moving clip drawn `width` CSS pixels wide. */
  function speedOf(state, width) {
    return (Object.prototype.hasOwnProperty.call(SPEEDS, state) ? SPEEDS[state] : SPEEDS.walk) * width;
  }

  /**
   * Plans one walk along the ground from foot x `from`. `direction` is left,
   * right or current (keep facing); the walk stops at `minX` / `maxX`.
   * Returns { facing, distance } with distance 0 when there is no room.
   */
  function planTravel({ from, facing, direction, distance, minX, maxX, minTravel = MIN_TRAVEL }) {
    const to = direction === "left" || direction === "right" ? direction : facing;
    const room = to === "left" ? from - minX : maxX - from;
    const wanted = Math.max(0, Number.isFinite(Number(distance)) ? Number(distance) : 0);
    const go = Math.min(wanted, Math.max(0, room));
    return { facing: to, distance: go >= minTravel ? go : 0 };
  }

  function doorEntryX(side, { minX, maxX, entryInset }) {
    return side === "left" ? Math.min(maxX, minX + entryInset) : Math.max(minX, maxX - entryInset);
  }
  return { SQUASH, TURN_MS, SPEEDS, MIN_TRAVEL, SWING, spring, squash, hop, PERCH_TIMING, perchJump,
    facingScale, isMoving, speedOf, planTravel, doorEntryX, swing, Affine };
});
