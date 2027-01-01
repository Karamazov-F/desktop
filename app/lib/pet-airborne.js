// The host supplies decoded frames and owns the ground animation clock.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetAirborne = factory();
})(globalThis, function () {
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));

  function shape(motion) {
    if (motion.phase === "crouch") return {
      sx: 1 + 0.17 * motion.progress, sy: 1 - 0.24 * motion.progress, angle: 0,
    };
    if (motion.phase === "air") {
      const stretch = clamp(-motion.vy / 1100, 0, 1);
      const angle = clamp(Math.atan2(motion.vy, Math.abs(motion.vx)) * Math.sign(motion.vx) * 0.25, -0.32, 0.32);
      return { sx: 1 - 0.11 * stretch, sy: 1 + 0.21 * stretch, angle };
    }
    if (motion.phase === "land") {
      const t = clamp(motion.age / 220, 0, 1);
      const squash = (1 - t) ** 2 * Math.cos(2.5 * Math.PI * t);
      return { sx: 1 + 0.26 * squash, sy: 1 - 0.32 * squash, angle: 0 };
    }
    return { sx: 1, sy: 1, angle: 0 };
  }

  function createAirbornePlayer({ pause, resume }) {
    let active;
    function finish(ticket, now, landed) {
      if (active !== ticket || !active) return false;
      active = undefined;
      resume(now);
      if (landed) ticket.onLand?.();
      return true;
    }
    return {
      // painted is the last frame actually drawn (or the decoded entry frame
      // for a drop). Pass null if the optional image could not be decoded.
      // onLand is a phase event. The host confirms completion after painting.
      begin({ painted, airborne, onLand }, now) {
        if (!painted) return null;
        if (!active) pause(now);
        active = { painted, airborne: airborne || painted, onLand };
        return active;
      },
      sample(ticket, motion, now) {
        if (!active || active !== ticket) return null;
        const { phase } = motion;
        if (phase === "land") {
          finish(ticket, now, true);
          return { ...shape(motion), frame: null };
        }
        return { ...shape(motion), frame: phase === "air" || phase === "hold" ? ticket.airborne : ticket.painted };
      },
      cancel(ticket, now) { return finish(ticket, now, false); },
      cancelActive(now) { return finish(active, now, false); },
    };
  }

  // The sprite rectangle is relative to its foot. Preserve its authored size
  // and apply the transient transformation around the foot in canvas space.
  function draw(ctx, image, rect, foot, { sx, sy, angle }) {
    ctx.save();
    ctx.translate(foot.x, foot.y);
    ctx.rotate(angle);
    ctx.scale(sx, sy);
    ctx.drawImage(image, rect.x, rect.y, rect.width, rect.height);
    ctx.restore();
  }

  // The shapes a held picture takes while transition smoke must hide it: at rest
  // on exit, and on return the landing squash up to the switch, when the pet hides.
  // coverMs is the switch time after the smoke starts; one 60 Hz frame before it counts.
  function handoffShapes(direction, coverMs) {
    if (direction !== "return") return [shape({ phase: "hold" })];
    const shapes = [];
    for (let age = Math.max(0, coverMs - 17); age <= coverMs; age++) shapes.push(shape({ phase: "land", age }));
    return shapes;
  }

  // The bounding box of an unrotated box drawn with each shape around its foot.
  function shapedBounds(box, foot, shapes) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { sx, sy } of shapes) {
      const a = foot.x + (box.left - foot.x) * sx, b = foot.x + (box.right - foot.x) * sx;
      const c = foot.y + (box.top - foot.y) * sy, d = foot.y + (box.bottom - foot.y) * sy;
      left = Math.min(left, a, b); right = Math.max(right, a, b);
      top = Math.min(top, c, d); bottom = Math.max(bottom, c, d);
    }
    return { left, top, right, bottom };
  }

  return { createAirbornePlayer, shape, draw, handoffShapes, shapedBounds };
});
