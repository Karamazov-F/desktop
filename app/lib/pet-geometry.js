(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PetGeometry = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  const MIN_SCALE = 0.5;
  const MAX_SCALE = 2;
  const DEFAULT_SCALE = 1;
  const MAX_WINDOW_AXIS = 8192;
  const WINDOW_PAD = 32;
  const FOOT_SPACE = 16;
  const DEFAULT_BUBBLE_SLOT = 240;

  function validScale(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= MIN_SCALE && value <= MAX_SCALE && Number.isInteger(value * 10);
  }

  function scaleOrDefault(value) {
    return validScale(value) ? value : DEFAULT_SCALE;
  }

  function finiteDimension(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
  }

  // The renderer historically used the pack's raw size, while the native
  // window had a 64 DIP minimum. Keep that scale-1 behavior for tiny packs.
  function rendererBaseSize(size) {
    return {
      width: Math.min(MAX_WINDOW_AXIS, finiteDimension(size?.width, 128)),
      height: Math.min(MAX_WINDOW_AXIS, finiteDimension(size?.height, 128)),
    };
  }

  function windowBaseSize(size) {
    return {
      width: Math.max(64, Math.min(MAX_WINDOW_AXIS, finiteDimension(size?.width, 128))),
      height: Math.max(64, Math.min(MAX_WINDOW_AXIS, finiteDimension(size?.height, 128))),
    };
  }

  function scaledSize(base, scale) {
    const value = Number.isFinite(scale) && scale > 0 ? scale : DEFAULT_SCALE;
    const dimension = (n) => value === DEFAULT_SCALE ? n : Math.round(n * value);
    return { width: dimension(base.width), height: dimension(base.height) };
  }

  function rendererSize(size, scale) {
    return scaledSize(rendererBaseSize(size), scaleOrDefault(scale));
  }

  function windowContentSize(size, scale, options = {}) {
    const scaled = scaledSize(windowBaseSize(size), Number.isFinite(scale) && scale > 0 ? scale : DEFAULT_SCALE);
    const bubbleH = Math.max(
      Number(options.bubbleSlot) || DEFAULT_BUBBLE_SLOT,
      Math.round(Number(options.bubbleH) || 0)
    );
    const work = options.workArea;
    const maxWidth = Number.isFinite(work?.width) && work.width > 0
      ? Math.min(MAX_WINDOW_AXIS, Math.floor(work.width)) : MAX_WINDOW_AXIS;
    const maxHeight = Number.isFinite(work?.height) && work.height > 0
      ? Math.min(MAX_WINDOW_AXIS, Math.floor(work.height)) : MAX_WINDOW_AXIS;
    return {
      width: Math.max(1, Math.min(maxWidth, Math.round(scaled.width + WINDOW_PAD))),
      height: Math.max(1, Math.min(maxHeight, Math.round(scaled.height + WINDOW_PAD + FOOT_SPACE + bubbleH))),
      packWidth: scaled.width,
      packHeight: scaled.height,
    };
  }

  function petWindowGeometry(size, requestedScale, workArea, options = {}) {
    const requested = scaleOrDefault(requestedScale);
    const base = rendererBaseSize(size);
    const bubbleSlot = Math.max(Number(options.bubbleSlot) || DEFAULT_BUBBLE_SLOT, Math.round(Number(options.bubbleH) || 0));
    const maxWidth = Math.max(1, Math.floor((Number(workArea?.width) || 1) - WINDOW_PAD));
    const maxHeight = Math.max(1, Math.floor((Number(workArea?.height) || 1) - WINDOW_PAD - FOOT_SPACE - bubbleSlot));
    const desired = scaledSize(base, requested);
    let effectiveScale = requested;
    let stage = desired;
    let constrained = desired.width > maxWidth || desired.height > maxHeight;
    if (constrained) {
      effectiveScale = Math.min(requested, maxWidth / base.width, maxHeight / base.height);
      stage = {
        width: Math.max(1, Math.min(maxWidth, Math.floor(base.width * effectiveScale + 1e-8))),
        height: Math.max(1, Math.min(maxHeight, Math.floor(base.height * effectiveScale + 1e-8))),
      };
      effectiveScale = Math.min(stage.width / base.width, stage.height / base.height);
    }
    const window = windowContentSize(size, effectiveScale, { ...options, workArea });
    return {
      requestedScale: requested,
      effectiveScale,
      stageWidth: stage.width,
      stageHeight: stage.height,
      width: window.width,
      height: window.height,
      constrained,
    };
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function anchoredBounds(oldBounds, nextSize, workArea) {
    const width = Math.max(1, Math.min(Math.floor(workArea.width), Math.round(nextSize.width)));
    const height = Math.max(1, Math.min(Math.floor(workArea.height), Math.round(nextSize.height)));
    const anchorX = oldBounds.x + oldBounds.width / 2;
    const anchorY = oldBounds.y + oldBounds.height;
    return {
      x: Math.round(clamp(anchorX - width / 2, workArea.x, workArea.x + workArea.width - width)),
      y: Math.round(clamp(anchorY - height, workArea.y, workArea.y + workArea.height - height)),
      width,
      height,
    };
  }

  // Legacy packs have no authored foot anchor. Ignore low-alpha shadows and
  // isolated pixels; use the lowest supported opaque row of the idle artwork.
  function alphaFoot(data, width, height) {
    const support = Math.max(2, Math.ceil(width * 0.015));
    for (let y = height - 1; y >= 0; y -= 1) {
      let count = 0, left = width, right = 0;
      for (let x = 0; x < width; x += 1) {
        if (data[(y * width + x) * 4 + 3] < 96) continue;
        count += 1; left = Math.min(left, x); right = x;
      }
      if (count >= support) return { x: (left + right + 1) / (2 * width), y: (y + 1) / height };
    }
    return { x: 0.5, y: 1 };
  }

  function footInWindow(layout, foot = { x: 0.5, y: 1 }, stageBottom = 40) {
    return {
      x: (layout.width - layout.stageWidth) / 2 + layout.stageWidth * foot.x,
      y: layout.height - stageBottom - layout.stageHeight * (1 - foot.y),
    };
  }

  function alphaBounds(data, width, height) {
    const rows = new Uint32Array(height), columns = new Uint32Array(width);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] >= 96) { rows[y]++; columns[x]++; }
    }
    const rowSupport = Math.max(2, Math.ceil(width * .005)), columnSupport = Math.max(2, Math.ceil(height * .005));
    let left = width, top = height, right = -1, bottom = -1;
    for (let y = 0; y < height; y++) if (rows[y] >= rowSupport) for (let x = 0; x < width; x++) {
      if (columns[x] >= columnSupport && data[(y * width + x) * 4 + 3] >= 96) {
        left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y);
      }
    }
    return right < left ? { left: 0, top: 0, right: 1, bottom: 1 }
      : { left: left / width, top: top / height, right: (right + 1) / width, bottom: (bottom + 1) / height };
  }

  function motionLimits(bounds, layout, foot, visual, work) {
    const box = visual || { left: 0, top: 0, right: 1, bottom: 1 };
    const local = { ...layout, width: bounds.width, height: bounds.height };
    const first = footInWindow(local, { x: box.left, y: box.top });
    const last = footInWindow(local, { x: box.right, y: box.bottom });
    return { left: work.x - first.x, right: work.x + work.width - last.x,
      top: work.y - first.y, floor: work.y + work.height - footInWindow(local, foot).y };
  }

  function groundBounds(bounds, layout, foot, work, visual) {
    const local = footInWindow({ ...layout, width: bounds.width, height: bounds.height }, foot);
    const limits = motionLimits(bounds, layout, foot, visual, work);
    return { ...bounds, x: Math.round(clamp(bounds.x, limits.left, limits.right)),
      y: Math.round(work.y + work.height - local.y) };
  }

  function turnScale(from, to, progress) {
    const t = clamp(progress, 0, 1);
    return t < 0.5 ? from * Math.cos(t * Math.PI) : to * Math.sin((t - 0.5) * Math.PI);
  }

  return {
    MIN_SCALE,
    MAX_SCALE,
    DEFAULT_SCALE,
    MAX_WINDOW_AXIS,
    WINDOW_PAD,
    FOOT_SPACE,
    DEFAULT_BUBBLE_SLOT,
    validScale,
    scaleOrDefault,
    rendererBaseSize,
    windowBaseSize,
    rendererSize,
    windowContentSize,
    petWindowGeometry,
    anchoredBounds,
    alphaFoot,
    alphaBounds,
    footInWindow,
    motionLimits,
    groundBounds,
    turnScale,
  };
});
