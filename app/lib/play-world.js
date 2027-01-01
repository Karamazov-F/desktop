(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./play-motion"), require("./pet-motion"));
  else root.PlayWorld = factory(root.PlayMotion, root.PetPhysics);
})(globalThis, function (motion, physics) {
  "use strict";
  const { clamp, inside, touches, roll, kick, pounce } = motion;
  const REFILL_BELOW = 3, RELEASE_MS = 1600;
  function create({ random = Math.random, reward, effect }) {
    let mode, ball, bubbles, aim, phase, jump, since, wait, caught, lastBlow = -Infinity, lastAim, potTouch;
    let binding;
    function reset(kind, launch, w, h, roleRevision = binding) {
      mode = kind;
      // Stopping or hiding isn't a new wand. Only a new card or visual
      // starts a fresh clock, so one pet never inherits another's wait.
      if (binding !== roleRevision) lastBlow = -Infinity;
      binding = roleRevision;
      phase = "seek";
      caught = potTouch = false;
      lastAim = aim = jump = null;
      bubbles = [];
      ball = kind === "ball" && launch ? { ...launch, r: 21, x: clamp(launch.x * w, 21, w - 21),
        y: clamp(launch.y * h, 21, h - 21) } : null;
    }
    reset();
    function bubble(x, y, now, r, vx) {
      bubbles.push({ x, y, r, vx, vy: -20 - random() * 14, born: now, rainbow: random() < 0.09 });
    }
    function blow(point, now, w, h) {
      if (mode !== "wand" || !inside(point, w, h) ||
          now - lastBlow < RELEASE_MS || bubbles.length >= REFILL_BELOW) return false;
      // A held ring emits at most once per frame, with no catch-up after a pause.
      lastBlow = now;
      const r = random() < 0.27 ? 28 : 13 + random() * 6;
      bubble(clamp(point.x, r, w - r), clamp(point.y, r, h - r), now, r, random() * 30 - 15);
      return true;
    }
    function pop(b, now, source) {
      if (!bubbles.includes(b)) return;
      bubbles.splice(bubbles.indexOf(b), 1);
      if (b.r > 22) {
        // Only large originals split, so even three simultaneous splits fit in six slots.
        for (const side of [-1, 1]) bubble(b.x + 12 * side, b.y, now, 13, 68 * side);
      }
      if (source === "flower") effect(b, "dew", now);
      else {
        effect(b, b.rainbow ? "rainbow" : "pop", now);
        reward("contact");
      }
    }
    function update({ now, dt, w, h, pot }) {
      if (ball && !ball.held) {
        // Check the pot on the same substeps as the walls, even on a slow frame.
        function checkPot() {
          const near = pot && Math.abs(ball.x - pot.x) < 47 && Math.abs(ball.y - pot.y) < 37;
          if (near && !potTouch) {
            ball.vx = (ball.x >= pot.x ? 1 : -1) * Math.max(260, Math.abs(ball.vx) * 0.88);
            ball.vy = Math.min(ball.vy, -250);
            effect(ball, "impact", now);
          }
          potTouch = Boolean(near);
        }
        checkPot();
        roll(ball, w, h, dt, pot ? checkPot : null);
      }
      if (!bubbles.length) return;
      for (const b of bubbles.slice()) {
        if (!bubbles.includes(b)) continue;
        b.y += b.vy * dt;
        b.x += (b.vx + Math.sin((now - b.born) / 550) * 13) * dt;
        if (b.x < b.r || b.x > w - b.r) b.vx *= -1;
        b.x = clamp(b.x, b.r, w - b.r);
        if (b.y < -b.r || now - b.born > 14000) bubbles.splice(bubbles.indexOf(b), 1);
        else if (pot && Math.hypot(b.x - pot.x, b.y - pot.y + pot.height) < b.r + 17) {
          pop(b, now, "flower");
        }
      }
    }
    function target(box, cursor) {
      if (mode === "cursor") return inside(cursor, box.w, box.h) ? cursor : null;
      if (ball) return ball.held ? null : ball;
      if (bubbles.includes(aim) && inside(aim, box.w, box.h)) return aim;
      return bubbles.reduce((best, b) => inside(b, box.w, box.h) &&
        (!best || Math.abs(b.x - box.x) < Math.abs(best.x - box.x)) ? b : best, null);
    }
    function seek(box, cursor, now, dt) {
      if (phase === "air") {
        const point = physics.sampleJump(jump, (now - since) / 1000);
        if (point.arrived) {
          phase = "rest";
          since = now;
          wait = caught ? (mode === "wand" ? 320 : 840) : 225;
        }
        return { point, phase: point.arrived ? "land" : "air" };
      }
      if (phase === "rest" && now - since < wait) return { phase, age: now - since, proud: caught };
      if (phase === "rest") { aim = null; phase = "seek"; caught = false; }
      // Once crouching, track this bubble (not a sibling) or the live cursor.
      // Keep a copy in case it vanishes or leaves the stage before takeoff.
      const committed = phase === "charge" && !ball;
      const next = committed && mode === "wand" ? (bubbles.includes(aim) ? aim : null) : target(box, cursor);
      if (inside(next, box.w, box.h)) {
        aim = next;
        lastAim = { x: aim.x, y: aim.y };
      } else if (!committed) { phase = "seek"; aim = null; return {}; }
      const dx = lastAim.x - box.x, direction = Math.sign(dx);
      const approach = clamp(lastAim.x, box.minX, box.maxX) - box.x;
      // Shorten the run-up near an edge so the apex still crosses the target.
      const room = direction > 0 ? box.maxX - lastAim.x : lastAim.x - box.minX;
      const range = Math.min(clamp(box.size * 0.61, 85, 220), Math.max(0, room));
      const facing = Math.abs(dx) > 4 ? direction : 0;
      if (!committed && (Math.abs(approach) > range || (ball && aim.y > box.h - box.size * 0.27))) {
        phase = "seek";
        const stride = Math.min(Math.abs(approach), box.speed * dt);
        return { facing, walk: stride > 0, x: box.x + Math.sign(approach) * stride };
      }
      if (phase !== "charge") {
        phase = "charge";
        since = now;
        wait = 210 + random() * 190;
        // An occasional hesitation holds the crouch instead of standing up again.
        if (random() < 0.14) wait += 210;
      }
      const elapsed = now - since;
      if (elapsed < wait) return { facing: committed ? 0 : facing, phase, progress: Math.min(1, elapsed / Math.min(wait, 400)) };
      jump = pounce(box, lastAim);
      if (!jump) { phase = "seek"; return {}; }
      phase = "air";
      since = now;
      caught = false;
      return { facing, phase, point: physics.sampleJump(jump, 0), takeoff: true };
    }
    function contact(opaque, x, cursor, now) {
      if (caught) {
        if (ball && !touches(ball, opaque)) ball.touching = false;
        return;
      }
      if (ball) {
        if (ball.held || !kick(ball, x, touches(ball, opaque), now, random)) return;
        effect(ball, "kick", now);
        reward("contact");
      } else if (mode === "wand") {
        const b = bubbles.find(p => touches(p, opaque));
        if (!b) return;
        pop(b, now, "pet");
      } else {
        const landed = phase === "rest" && now === since;
        if (mode !== "cursor" || (phase !== "air" && !landed) || !touches(cursor, opaque)) return;
        effect(cursor, "heart", now);
        reward("contact");
      }
      caught = true;
      if (phase !== "air" && !(mode === "wand" && phase === "charge")) { phase = "rest"; since = now; wait = mode === "cursor" ? 840 : 410; }
    }
    return { reset, blow, pop, update, seek, contact, get ball() { return ball; }, get bubbles() { return bubbles; },
      get phase() { return phase; }, get jump() { return jump; } };
  }
  return { create };
});
