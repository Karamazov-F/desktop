(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./pet-motion"));
  else root.PlayMotion = factory(root.PetPhysics);
})(globalThis, function (physics) {
  "use strict";
  const clamp = (x, low, high) => Math.max(low, Math.min(x, high));
  const inside = (p, w, h) => physics.isPoint(p) && p.x >= 0 && p.y >= 0 && p.x < w && p.y < h;
  // Take a copy at launch. Aim the middle of the painted body at the apex.
  // At a wall shorten the approach, never reverse in flight.
  function pounce(box, target) {
    if (!box || !inside(target, box.w, box.h)) return null;
    const { x, h, minX, maxX, minY, size } = box;
    const lift = Math.min(h - minY, Math.max(size * 0.16, h - target.y - size * 0.18));
    // A low target must still be under the feet at touchdown.
    const overshoot = clamp((h - target.y) / (size * 0.18), 0, 1);
    const end = clamp(target.x + (target.x - x) * overshoot, minX, maxX);
    const jump = physics.planJump({ from: { x, y: h }, to: { x: end, y: h },
      apexHeight: lift, gravity: Math.max(2000, lift * 9) });
    return jump && { ...jump, target: { x: target.x, y: target.y } };
  }
  // Probe the *painted* mask, including the rim of round toys. Cursor has no radius.
  function touches(point, opaque) {
    if (!point) return false;
    if (opaque(point.x, point.y)) return true;
    if (point.r > 0) for (let n = 0; n < 12; n++) {
      const a = n * Math.PI / 6;
      if (opaque(point.x + Math.cos(a) * point.r, point.y + Math.sin(a) * point.r)) return true;
    }
    return false;
  }
  function roll(ball, w, h, dt, onStep) {
    const { r } = ball;
    // Substep fast throws so a slow frame doesn't flatten every bounce.
    for (let t = Math.min(dt, 0.1); t > 0; t -= 1 / 120) {
      const d = Math.min(t, 1 / 120);
      ball.vy += 1450 * d;
      ball.x += ball.vx * d;
      ball.y += ball.vy * d;
      ball.spin = ((ball.spin || 0) + ball.vx * d / r) % (2 * Math.PI);
      if (ball.x < r || ball.x > w - r) ball.vx *= -0.81;
      if (ball.y < r || ball.y > h - r) ball.vy *= -0.72;
      ball.x = clamp(ball.x, r, w - r);
      ball.y = clamp(ball.y, r, h - r);
      if (ball.y === h - r && Math.abs(ball.vy) < 42) {
        ball.vy = 0;
        ball.vx *= Math.exp(-2.8 * d);
        if (Math.abs(ball.vx) < 3) ball.vx = 0;
      }
      onStep?.();
    }
  }
  function kick(ball, x, hit, now, random) {
    if (!hit) { ball.touching = false; return false; }
    if (ball.touching || now < ball.cooldown) return false;
    ball.touching = true;
    ball.cooldown = now + 320;
    ball.vx = (ball.x >= x ? 1 : -1) * (350 + random() * 440);
    ball.vy = -320 - random() * 470;
    return true;
  }
  // Leave the slot immediately below the bag for the native chat button.
  const stopOffset = y => y >= 60 ? -56 : 112;
  function nearControls(anchor, cursor) {
    if (!physics.isPoint(cursor)) return false;
    const dy = cursor.y - anchor.y, offset = stopOffset(anchor.y);
    return Math.abs(cursor.x - anchor.x - 24) <= 72 &&
      dy >= Math.min(0, offset) - 48 && dy <= Math.max(0, offset) + 96;
  }
  return { stopOffset, nearControls, inside, pounce, touches, roll, kick, clamp };
});
