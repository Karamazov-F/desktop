/**
 * Particles that rise from the pet's head while it does something: zzz while
 * asleep, hearts while happy, notes while it makes a sound. Drawn by code for
 * now and replaceable by images later (Haku 2026-10-28); this module only
 * decides where each particle is, how big and how visible, from the time.
 *
 * Deterministic: every particle's look comes from a fixed seed and its
 * index, so the same times give the same picture. Pure: the caller passes
 * times in ms. Renderer loads this as a script; Node tests require() it.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PetParticles = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  /**
   * Per kind: ms between births, lifetime, rise in pet widths per second, side
   * sway in pet widths, size in pet widths. Sizes and speeds follow the pet,
   * so a bigger pet has bigger, faster particles.
   */
  const KINDS = Object.freeze({
    zzz: Object.freeze({ every: 900, life: 2600, rise: 0.12, sway: 0.08, size: 0.13 }),
    hearts: Object.freeze({ every: 420, life: 1600, rise: 0.3, sway: 0.1, size: 0.12 }),
    notes: Object.freeze({ every: 560, life: 1800, rise: 0.22, sway: 0.14, size: 0.12 }),
    // Dust kicked up by a landing: never given off by a state, only in a burst.
    dust: Object.freeze({ every: Infinity, life: 500, rise: 0, sway: 0, size: 0.035 }),
  });
  const MAX_ALIVE = 24;
  const FADE_IN_MS = 180;

  /**
   * Which particles a state gives off, by the usual names of pack actions as
   * whole words: sleeping gives zzz, happy gives hearts, a sound (meow, bark,
   * sing) gives notes. Other states give none, and so does a clip on the way
   * in or out of one (sleep_enter, wake_exit…): the pet is not there yet.
   */
  function kindFor(state) {
    const name = String(state || "").toLowerCase();
    if (/_(enter|exit|start|stop|in|out)$/.test(name)) return null;
    const word = list => new RegExp(`(^|_)(${list})($|_)`).test(name);
    if (word("sleep|sleeping|nap|doze")) return "zzz";
    if (word("happy|joy|love|petted")) return "hearts";
    if (word("meow|bark|sing|hum|purr")) return "notes";
    return null;
  }

  /** A number in [0, 1) from a seed and an index (mulberry32). */
  function random(seed, index, salt) {
    let t = (seed + Math.imul(index + 1, 0x9e3779b1) + Math.imul(salt + 1, 0x85ebca6b)) >>> 0;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function createParticles({ seed = 7 } = {}) {
    let alive = [];
    let count = 0;          // particles born so far: the next one's index
    let nextAt = null;      // when the next one is due while an emitter is on

    /**
     * Gives off particles of `kind` from `origin` (head point, CSS px) up to
     * time `at`; `width` is the pet's drawn width and `facing` its direction.
     * kind null stops giving off new ones; those alive drift on and fade.
     */
    function update(at, { kind, origin, width, facing }) {
      alive = alive.filter(p => at - p.born < KINDS[p.kind].life);
      if (!kind || !KINDS[kind] || !origin) { nextAt = null; return; }
      const spec = KINDS[kind];
      // After a long gap (hidden page) start afresh rather than in a burst.
      if (nextAt == null || at - nextAt > spec.every * 3) nextAt = at;
      while (nextAt <= at) {
        if (alive.length >= MAX_ALIVE) alive.shift();
        const index = count++;
        alive.push({ kind, index, born: nextAt, x: origin.x, y: origin.y, width, side: facing === "left" ? -1 : 1 });
        nextAt += spec.every * (0.8 + 0.4 * random(seed, index, 0));
      }
    }

    /**
     * `n` particles of `kind` at once from `origin` (CSS px), such as dust
     * thrown up on both sides of the feet when the pet lands. They count
     * towards MAX_ALIVE like any others.
     */
    function burst(kind, at, origin, n, width) {
      if (!KINDS[kind] || !origin) return;
      for (let i = 0; i < n; i++) {
        if (alive.length >= MAX_ALIVE) alive.shift();
        const index = count++;
        alive.push({ kind, index, born: at, x: origin.x, y: origin.y, width, side: i % 2 ? -1 : 1 });
      }
    }

    /** Particles to draw at `at`, oldest first: { kind, x, y, size, alpha, tilt, index }. */
    function sample(at) {
      return alive.filter(p => at >= p.born && at - p.born < KINDS[p.kind].life).map(p => {
        const spec = KINDS[p.kind], age = at - p.born, k = age / spec.life;
        const r = n => random(seed, p.index, n);
        if (p.kind === "dust") {
          // Out to its side, low and slowing down, with a small hop; gone in half a second.
          const out = (1 - (1 - k) * (1 - k)) * (0.25 + 0.35 * r(1)) * p.width;
          return {
            kind: p.kind, index: p.index,
            x: p.x + p.side * (0.05 * p.width + out),
            y: p.y - Math.sin(Math.PI * k) * (0.02 + 0.04 * r(2)) * p.width,
            size: spec.size * p.width * (0.7 + 0.6 * r(3)) * (1 + 0.5 * k),
            alpha: Math.max(0, 1 - k) * 0.8,
            tilt: 0,
          };
        }
        const sway = Math.sin(age / 1000 * (2 + 2 * r(1)) + r(2) * Math.PI * 2) * spec.sway * p.width;
        // zzz drift forward and up from the head; hearts and notes wobble straight up.
        const drift = p.kind === "zzz" ? p.side * k * 0.35 * p.width : (r(3) - 0.5) * 0.3 * p.width * k;
        const fadeIn = Math.min(1, age / FADE_IN_MS);
        const fadeOut = k < 0.6 ? 1 : 1 - (k - 0.6) / 0.4;
        return {
          kind: p.kind, index: p.index,
          x: p.x + drift + sway,
          y: p.y - spec.rise * p.width * age / 1000,
          size: spec.size * p.width * (p.kind === "zzz" ? 0.7 + 0.6 * k : 0.85 + 0.3 * r(4)),
          alpha: Math.max(0, fadeIn * fadeOut),
          tilt: (r(5) - 0.5) * 0.5,
        };
      });
    }

    return {
      update, sample, burst,
      translate(dx, dy) {
        for (const p of alive) { p.x += dx; p.y += dy; }
      },
      clear() { alive = []; nextAt = null; },
      get alive() { return alive.length; },
    };
  }

  return { KINDS, MAX_ALIVE, kindFor, createParticles };
});
