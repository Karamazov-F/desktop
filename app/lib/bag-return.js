(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.BagReturn = factory();
})(globalThis, function () {
  "use strict";
  // Pass local or screen coordinates consistently. Only the trigger and its
  // open panel accept items, never neighboring controls or the gap between.
  function besideCompose(box) {
    return box && { x: Math.round(box.x) + 10, y: Math.round(box.y) - 46, width: 48, height: 48 };
  }
  function targets(button, panel) {
    return [button, panel].filter(box => box?.width > 0 && box.height > 0)
      .map(({ x, y, width, height }) => ({ x, y, width, height }));
  }
  function hit(rects, point) {
    return Number.isFinite(point?.x) && Number.isFinite(point.y) && rects.some(box =>
      point.x >= box.x && point.x < box.x + box.width && point.y >= box.y && point.y < box.y + box.height);
  }
  function outcome(rects, point, fromBag) {
    if (!Number.isFinite(point?.x) || !Number.isFinite(point.y)) return "cancel";
    return hit(rects, point) ? (fromBag ? "cancel" : "return") : "place";
  }
  // A drag owns its hint until the first release or cancellation. Resolve the
  // release sample directly, even if the last move has not been painted.
  function begin({ read, hint, fromBag = false }) {
    let over, done = false;
    return {
      move(point) {
        if (done) return;
        const next = hit(read(), point);
        if (next === over) return over;
        over = next;
        hint({ over });
        return over;
      },
      finish(point) {
        if (done) return "cancel";
        done = true;
        const result = outcome(read(), point, fromBag);
        hint(null);
        return result;
      },
    };
  }
  return { besideCompose, targets, hit, outcome, begin };
});
