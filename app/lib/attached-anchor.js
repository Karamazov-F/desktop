/** Anchor a fixed-size rectangle to the stable body box. All values are CSS pixels
 * except the anchor's x/y fractions, which may extend beyond the body. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetAttachedAnchor = factory();
})(globalThis, function () {
  "use strict";

  const QUICK_ACTIONS_GAP = 2;
  const QUICK_ACTIONS_LEAVE_MS = 400;

  function at({ body, width, height, x, y, facing = 1, below = false }) {
    const leftward = facing === -1 || facing === "left";
    const anchorX = body.left + body.width * (leftward ? 1 - x : x);
    const anchorY = body.top + body.height * y;
    return { left: anchorX - (leftward ? width : 0), top: anchorY - (below ? 0 : height),
      width, height, corner: `${below ? "top" : "bottom"}-${leftward ? "right" : "left"}` };
  }

  const solid = box => box && [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0;
  const overlaps = (rect, box, gap = 0) => rect.left < box.x + box.width + gap && rect.left + rect.width > box.x - gap &&
    rect.top < box.y + box.height + gap && rect.top + rect.height > box.y - gap;
  const fits = (rect, view, { x = 0, y = 0 } = {}) =>
    rect.left >= x && rect.left + rect.width <= view.width - x &&
    rect.top >= y && rect.top + rect.height <= view.height - y;
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(Math.max(lo, hi), n));

  function constrain(rect, view, { x = 0, y = 0 } = {}) {
    return { ...rect, left: clamp(rect.left, x, view.width - x - rect.width),
      top: clamp(rect.top, y, view.height - y - rect.height) };
  }

  function place({ body, width, height, view, anchors, margin, avoid = [], gap = 0 }) {
    for (const anchor of anchors) {
      const rect = at({ body, width, height, ...anchor });
      if (fits(rect, view, margin) && !avoid.some(box => overlaps(rect, box, gap))) return rect;
    }
    return null;
  }

  return { at, place, fits, constrain, clamp, solid, overlaps, QUICK_ACTIONS_GAP, QUICK_ACTIONS_LEAVE_MS };
});
