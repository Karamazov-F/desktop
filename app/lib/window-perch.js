(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetWindowPerch = factory();
})(typeof window !== "undefined" ? window : globalThis, function () {
"use strict";

const unavailable = (reason) => ({ ok: false, reason });
const failedRead = (reason) => ["no-window", "closed", "identity-changed"].includes(reason)
  ? unavailable(reason) : unavailable("read-failed");
const inRange = (x, min, max) => Number.isFinite(x) && x >= min && x <= max;
const PERCH_RATIOS = new Map([["left", 0], ["center", 0.5], ["right", 1]]);

function validRect(rect) {
  return rect && [rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite)
    && rect.left < rect.right && rect.top < rect.bottom
    && Number.isFinite(rect.right - rect.left) && Number.isFinite(rect.bottom - rect.top);
}

function contains(outer, inner) {
  return outer.left <= inner.left && outer.top <= inner.top
    && outer.right >= inner.right && outer.bottom >= inner.bottom;
}

function intersectRect(a, b) {
  const rect = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
  return validRect(rect) ? rect : null;
}

// screenBounds is the whole monitor in physical pixels. originPx is the
// stage's client origin in the SAME monitor's physical coordinate space.
// Resulting positions use stage-local CSS pixels, including fractional feet.
function qualifyWindow(snapshot, stage) {
  const { alwaysOnTop, screenBounds, originPx, scaleFactor } = stage || {};
  if (alwaysOnTop !== true) return unavailable("always-on-top-off");
  if (!snapshot?.ok) return failedRead(snapshot?.reason);
  const { visible, minimized, zoomed, cloaked, ownProcess, shell, topLevel, frame } = snapshot;
  if (topLevel === false) return unavailable("not-top-level");
  const workspace = snapshot.manual && snapshot.workspace === true;
  if (ownProcess === true && !workspace) return unavailable("own-process");
  if (shell === true) return unavailable("system-window");
  if (minimized === true) return unavailable("minimized");
  if (zoomed === true) return unavailable("maximized");
  if (cloaked === true) return unavailable("cloaked");
  if (visible === false) return unavailable("not-visible");
  if (topLevel !== true || (ownProcess !== false && !workspace) || shell !== false || minimized !== false
      || zoomed !== false || cloaked !== false || visible !== true || frame == null) {
    return unavailable("read-failed");
  }
  if (!validRect(frame)) return unavailable("invalid-frame");
  if (!validRect(screenBounds) || !originPx || ![originPx.x, originPx.y, scaleFactor].every(Number.isFinite)
      || scaleFactor <= 0) return unavailable("invalid-stage");
  if (contains(frame, screenBounds)) return unavailable("fullscreen");
  // Only a hand placement can use a partially visible window. Never shift
  // its physical origin, title controls or upper edge to the monitor clip.
  if (!contains(screenBounds, frame) && !(snapshot.manual && frame.top >= screenBounds.top &&
      frame.top < screenBounds.bottom && frame.right > screenBounds.left && frame.left < screenBounds.right)) {
    const overlaps = frame.left < screenBounds.right && frame.right > screenBounds.left
      && frame.top < screenBounds.bottom && frame.bottom > screenBounds.top;
    return unavailable(overlaps ? "cross-screen" : "different-screen");
  }
  const localFrame = {
    left: (frame.left - originPx.x) / scaleFactor,
    top: (frame.top - originPx.y) / scaleFactor,
    right: (frame.right - originPx.x) / scaleFactor,
    bottom: (frame.bottom - originPx.y) / scaleFactor,
  };
  if (snapshot.manual) {
    const { left, right } = snapshot.support || {};
    if (![left, right].every(Number.isFinite) || left >= right || left < Math.max(frame.left, screenBounds.left)
        || right > Math.min(frame.right, screenBounds.right)) return unavailable("no-perch-space");
    localFrame.supportLeft = (left - originPx.x) / scaleFactor;
    localFrame.supportRight = (right - originPx.x) / scaleFactor;
  }
  return validRect(localFrame) ? { ok: true, frame: localFrame } : unavailable("invalid-stage");
}

function validGround(stage) {
  return stage && [stage.minX, stage.maxX, stage.groundY].every(Number.isFinite) && stage.minX <= stage.maxX;
}

function nearestSide(frame, x) {
  return Math.abs(x - frame.left) <= Math.abs(x - frame.right) ? "left" : "right";
}

function windowWalkTarget(frame, stage, x) {
  if (!validRect(frame) || !validGround(stage) || !Number.isFinite(x)) return unavailable("invalid-geometry");
  const side = nearestSide(frame, x);
  const edge = frame[side];
  return inRange(edge, stage.minX, stage.maxX) && stage.groundY >= frame.bottom
    ? { ok: true, side, point: { x: edge, y: stage.groundY } }
    : unavailable("edge-unreachable");
}

function windowPerchRange(frame, stage) {
  const { minY = 0, edgeInset = 0, controlsInset = 0 } = stage || {};
  if (!validRect(frame) || !validGround(stage) || !Number.isFinite(minY)
      || !Number.isFinite(controlsInset) || controlsInset < 0 || !Number.isFinite(edgeInset) || edgeInset < 0) return unavailable("invalid-geometry");
  const { supportLeft = frame.left, supportRight = frame.right } = frame;
  if (![supportLeft, supportRight].every(Number.isFinite) || supportLeft < frame.left || supportRight > frame.right)
    return unavailable("invalid-geometry");
  const minX = Math.max(stage.minX, supportLeft + edgeInset);
  const maxX = Math.min(stage.maxX, Math.min(supportRight, frame.right - controlsInset) - edgeInset);
  if (minX > maxX || !inRange(frame.top, minY, stage.groundY) || frame.top === stage.groundY) {
    return unavailable("no-perch-space");
  }
  return { ok: true, minX, maxX, y: frame.top };
}

function windowPerchTarget(range, target) {
  const ratio = PERCH_RATIOS.get(target) ?? target;
  if (!range?.ok || !inRange(ratio, 0, 1) || !Number.isFinite(range.y)
      || !Number.isFinite(range.minX) || !inRange(range.maxX, range.minX, Infinity)
      || !Number.isFinite(range.maxX - range.minX)) return unavailable("invalid-perch-target");
  return { ok: true, point: { x: range.minX + (range.maxX - range.minX) * ratio, y: range.y } };
}

// A jump plan gives the stage the walk, takeoff and landing anchors. The
// stage owns compression, the parabola, fade timing and landing animation.
function planPerchUp(frame, stage, { x, canWalk, maxJumpHeight } = {}) {
  const range = windowPerchRange(frame, stage);
  if (!range.ok) return range;
  if (!Number.isFinite(x) || !Number.isFinite(maxJumpHeight) || maxJumpHeight < 0) {
    return unavailable("invalid-geometry");
  }
  const to = windowPerchTarget(range, nearestSide(frame, x)).point;
  const height = stage.groundY - to.y;
  const walk = windowWalkTarget(frame, stage, x);
  if (!canWalk) return { ok: true, mode: "fade", reason: "cannot-walk", to };
  if (height > maxJumpHeight) return { ok: true, mode: "fade", reason: "too-high", to };
  if (!walk.ok || !inRange(x, stage.minX, stage.maxX)) {
    return { ok: true, mode: "fade", reason: "edge-unreachable", to };
  }
  return { ok: true, mode: "jump", via: walk.point, to, height };
}

function planPerchDown(frame, stage, { x, canWalk } = {}) {
  const range = windowPerchRange(frame, stage);
  if (!range.ok) return range;
  if (!inRange(x, range.minX, range.maxX)) return unavailable("position-invalid");
  const side = nearestSide(frame, x);
  const left = frame.left - 1;
  const right = frame.right + 1;
  const exits = side === "left" ? [left, right] : [right, left];
  const exit = exits.find((edge) => inRange(edge, stage.minX, stage.maxX));
  if (canWalk && exit !== undefined) {
    return { ok: true, mode: "walk-off", via: { x: exit, y: range.y }, to: { x: exit, y: stage.groundY } };
  }
  return { ok: true, mode: "fade", reason: canWalk ? "edge-unreachable" : "cannot-walk", to: { x, y: stage.groundY } };
}

function bindWindowPerch(snapshot, stage) {
  const qualified = qualifyWindow(snapshot, stage);
  if (!qualified.ok) return qualified;
  const range = windowPerchRange(qualified.frame, stage);
  if (!range.ok) return range;
  if (!snapshot.hwnd || !snapshot.identity) return unavailable("read-failed");
  return { ok: true, hwnd: snapshot.hwnd, identity: snapshot.identity, frame: qualified.frame,
    physicalFrame: { ...snapshot.frame }, range, ...(snapshot.manual && { manual: true }) };
}

// Compute in stage DIP. Fractional monitor scales can put an exact edge
// a few ulps outside the new interval after subtracting the old origin.
function translatedFoot(previous, frame, range, footX) {
  if (!range?.ok || !validRect(previous) || !validRect(frame)) return null;
  const x = frame.left + (footX - previous.left);
  if (!Number.isFinite(x) || x < range.minX - 1e-6 || x > range.maxX + 1e-6) return null;
  return Math.max(range.minX, Math.min(range.maxX, x));
}

function checkWindowPerch(binding, snapshot, stage, footX, follow = false) {
  if (!binding?.ok) return { drop: true, reason: "invalid-binding" };
  const qualified = qualifyWindow(snapshot, stage);
  if (!qualified.ok) return { drop: true, reason: qualified.reason };
  if (snapshot.hwnd !== binding.hwnd || snapshot.identity !== binding.identity) {
    return { drop: true, reason: "identity-changed" };
  }
  const { frame } = qualified;
  const previous = binding.physicalFrame;
  const physicalFrame = snapshot.frame;
  const shiftX = physicalFrame.left - previous.left;
  const shiftY = physicalFrame.top - previous.top;
  const range = windowPerchRange(frame, stage);
  if (follow && (shiftX || shiftY) && shiftX === physicalFrame.right - previous.right &&
      shiftY === physicalFrame.bottom - previous.bottom) {
    const x = translatedFoot(binding.frame, frame, range, footX);
    return x === null ? { drop: true, reason: "position-invalid" } :
      { drop: false, frame, physicalFrame: { ...physicalFrame }, range, translatedX: x };
  }
  if (frame.top !== binding.frame.top || physicalFrame.top !== previous.top
      || (shiftX !== 0 && shiftX === physicalFrame.right - previous.right)) {
    return { drop: true, reason: "window-moved" };
  }
  if (!range.ok || !inRange(footX, range.minX, range.maxX)) return { drop: true, reason: "position-invalid" };
  return { drop: false, frame, physicalFrame: { ...physicalFrame }, range };
}

return {
  validRect, contains, intersectRect,
  qualifyWindow, windowWalkTarget, windowPerchRange, windowPerchTarget,
  planPerchUp, planPerchDown, bindWindowPerch, checkWindowPerch, translatedFoot,
};
});
