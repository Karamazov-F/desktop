/** CSS-pixel geometry and canvas paint for the approved D3 food pickup. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("../food-rarity"));
  else root.PetFoodPickupFx = factory(root.PetFoodRarity);
})(globalThis, function (Rarity) {
  const FLIGHT_MS = 900, HEART_START = 780, HEART_MS = 600;
  const END_MS = HEART_START + HEART_MS, ICON_SIZE = 36, RING_LINE = 1.5, HEART_LINE = 1.2;
  const HOP = Object.freeze({ ms: 520, lift: .16, squash: 1.2 });
  const clamp = n => Math.max(0, Math.min(1, n));
  const easeOut = n => 1 - (1 - n) ** 3;
  const lerp = (a, b, n) => a + (b - a) * n;
  const square = (x, y, half) => ({ x: x - half, y: y - half, width: half * 2, height: half * 2 });

  function start(food, layout, facing) {
    return { image: food.image, colors: Rarity.colors(food.rarity),
      // Keep the takeoff point at the actual food and mirror the D3 head/control offsets.
      foodX: food.x - layout.footX, foodY: food.y - layout.footY, facing };
  }

  function sample(pickup, layout, age) {
    const { foodX, foodY, facing } = pickup;
    const targetX = layout.footX + facing * (.18 * layout.width + 4);
    const targetY = layout.top + .2 * layout.height - 38;
    let icon = null, ring = null, heart = null;
    if (age >= 0 && age < FLIGHT_MS) {
      const phase = age / FLIGHT_MS;
      let x = targetX, y, scale, alpha;
      if (phase < .55) {
        const e = easeOut(phase / .55), rest = 1 - e;
        const startX = layout.footX + foodX, startY = layout.footY + foodY;
        const controlX = (startX + targetX) / 2 + facing * 10;
        x = rest ** 2 * startX + 2 * rest * e * controlX + e ** 2 * targetX;
        y = rest ** 2 * startY + 2 * rest * e * (targetY - 30) + e ** 2 * targetY;
        scale = lerp(1, .78, e);
        alpha = 1;
      } else {
        const e = (phase - .55) / .45;
        y = targetY - 6 * e;
        scale = lerp(.78, .5, e);
        alpha = 1 - e * e;
      }
      const size = ICON_SIZE * scale;
      if (pickup.image?.naturalWidth > 0 && pickup.image.complete !== false) icon = { scale, alpha, rect: square(x, y, size / 2) };
      const ringAlpha = clamp((phase - .12) / .15) * (phase > .7 ? 1 - (phase - .7) / .3 : 1);
      if (ringAlpha > 0) {
        const radius = size * .62 + 5;
        ring = { x, y, radius, alpha: ringAlpha, rect: square(x, y, radius + RING_LINE / 2) };
      }
    }
    const progress = (age - HEART_START) / HEART_MS;
    if (progress > 0 && progress < 1) {
      const x = targetX + facing * 14, y = targetY - 4 - 20 * easeOut(progress);
      const size = 9 * Math.min(1, progress * 5), pad = HEART_LINE / 2;
      // The lower point's miter reaches farther than the half-stroke.
      heart = { x, y, size, alpha: progress < .6 ? 1 : 1 - (progress - .6) / .4,
        rect: { x: x - size * .55 - pad, y: y - size * .62 - pad, width: size * 1.1 + 2 * pad,
          height: size * .97 + pad * (1 + Math.SQRT2) } };
    }
    return { icon, ring, heart };
  }

  function intersects(a, b) {
    return Boolean(a && b && a.x < b.x + b.width && a.x + a.width > b.x &&
      a.y < b.y + b.height && a.y + a.height > b.y);
  }

  function paint(ctx, pickup, { icon, ring, heart }) {
    if (ring) {
      ctx.globalAlpha = ring.alpha * .75;
      ctx.fillStyle = pickup.colors.light;
      ctx.beginPath();
      ctx.arc(ring.x, ring.y, ring.radius, 0, 2 * Math.PI);
      ctx.fill();
      ctx.globalAlpha = ring.alpha;
      ctx.lineWidth = RING_LINE;
      ctx.strokeStyle = pickup.colors.main;
      ctx.stroke();
    }
    if (icon) {
      const { x, y, width, height } = icon.rect;
      ctx.globalAlpha = icon.alpha;
      ctx.drawImage(pickup.image, x, y, width, height);
    }
    if (heart) {
      const { x, y, size: s, alpha } = heart;
      ctx.beginPath();
      ctx.moveTo(x, y + s * .35);
      ctx.bezierCurveTo(x - s * .1, y + s * .25, x - s * .55, y, x - s * .5, y - s * .3);
      ctx.bezierCurveTo(x - s * .45, y - s * .6, x - s * .1, y - s * .62, x, y - s * .3);
      ctx.bezierCurveTo(x + s * .1, y - s * .62, x + s * .45, y - s * .6, x + s * .5, y - s * .3);
      ctx.bezierCurveTo(x + s * .55, y, x + s * .1, y + s * .25, x, y + s * .35);
      ctx.closePath();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = "#F28C9A";
      ctx.fill();
      ctx.lineWidth = HEART_LINE;
      ctx.strokeStyle = "#C8566A";
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  return { FLIGHT_MS, END_MS, HOP, start, sample, paint, intersects };
});
