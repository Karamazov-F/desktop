/**
 * Win32-style pointer classification (DragDetect / SM_CXDRAG / GetDoubleClickTime).
 * Renderer loads this as a script; Node tests require() it.
 *
 * Drag starts only after the cursor leaves the slop rectangle around mouse-down.
 * Equal to SM_CXDRAG (default 4px) does not start a drag (Raymond Chen / Old New Thing).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.PetPointer = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const SM_CXDRAG = 4;
  const SM_CYDRAG = 4;
  // Task W3 sets 10 CSS px for pickup, taking Android touch slop as a reference: a false grab interrupts the pet.
  const PET_PICKUP_SLOP = 10;
  const DOUBLECLICK_MS = 500;
  const SM_CXDOUBLECLK = 4;
  const SM_CYDOUBLECLK = 4;

  function shouldStartDrag(start, cur, cx = SM_CXDRAG, cy = SM_CYDRAG) {
    if (!start || !cur) return false;
    return Math.abs(cur.x - start.x) > cx || Math.abs(cur.y - start.y) > cy;
  }

  function isDoubleClick(prev, cur, ms = DOUBLECLICK_MS, sx = SM_CXDOUBLECLK, sy = SM_CYDOUBLECLK) {
    if (!prev || !cur) return false;
    return (
      cur.t - prev.t <= ms &&
      Math.abs(cur.x - prev.x) <= sx &&
      Math.abs(cur.y - prev.y) <= sy
    );
  }

  function createDragBatch({ send, requestFrame, cancelFrame }) {
    let frame = null, dx = 0, dy = 0;
    function reset() {
      if (frame !== null) cancelFrame(frame);
      frame = null; dx = 0; dy = 0;
    }
    function flush() {
      const delta = { dx, dy }; reset();
      if (delta.dx || delta.dy) send(delta);
    }
    return { flush, reset, add(x, y) {
      dx += x; dy += y;
      if (frame === null) frame = requestFrame(flush);
    } };
  }

  return {
    SM_CXDRAG,
    SM_CYDRAG,
    PET_PICKUP_SLOP,
    DOUBLECLICK_MS,
    SM_CXDOUBLECLK,
    SM_CYDOUBLECLK,
    shouldStartDrag,
    isDoubleClick,
    createDragBatch,
  };
});
