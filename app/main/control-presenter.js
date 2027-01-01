const { pathToFileURL } = require("node:url");

const STAGE_TIMEOUT_MS = 2000;

// Transparent hosts include empty space for flyouts and breathing. Only their
// painted panels occlude strokes, in window-local CSS pixels (screen DIP).
const panels = new WeakMap();
function coversCursor(win, cursor, solid = false) {
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized?.()) return false;
  const shapes = panels.get(win);
  if (solid ? !win.isFocused?.() : !shapes?.length) return false;
  const bounds = win.getBounds(), x = cursor.x - bounds.x, y = cursor.y - bounds.y;
  if (x < 0 || y < 0 || x >= bounds.width || y >= bounds.height) return false;
  if (solid) return true;
  if (win.getOpacity?.() === 0) return false;
  return shapes.some(([left, top, width, height, radius]) => {
    const r = Math.min(radius, width / 2, height / 2);
    const dx = Math.max(0, Math.abs(x - left - width / 2) - width / 2 + r);
    const dy = Math.max(0, Math.abs(y - top - height / 2) - height / 2 + r);
    return dx * dx + dy * dy <= r * r;
  });
}

// ready-to-show covers the initial frame, not the state/size of this opening.
// Keep the latest intent until the owning page has applied it and painted.
function createControlPresenter(win, file, { timeoutMs = STAGE_TIMEOUT_MS } = {}) {
  const wc = win.webContents, url = pathToFileURL(file).href;
  let loaded = false, serial = 0, pending = null, restoreThrottle = null;
  let stagedOpacity = null, stageTimer = null;
  function clearStageTimer() { if (stageTimer !== null) { clearTimeout(stageTimer); stageTimer = null; } }
  function restore() {
    if (restoreThrottle !== null && !win.isDestroyed()) wc.setBackgroundThrottling?.(restoreThrottle);
    restoreThrottle = null;
  }
  function finishStage(hide) {
    clearStageTimer();
    if (stagedOpacity === null) return;
    const opacity = stagedOpacity; stagedOpacity = null;
    if (win.isDestroyed()) return;
    // Hide before restoring opacity so cancellation never exposes unpainted content.
    if (hide && win.isVisible()) win.hide();
    win.setOpacity(opacity);
    win.setIgnoreMouseEvents(false);
  }
  function cancel() { ++serial; pending = null; finishStage(true); restore(); }
  function prepare() {
    if (!loaded || !pending || win.isDestroyed()) return;
    const request = pending;
    if (restoreThrottle === null) {
      restoreThrottle = wc.getBackgroundThrottling?.() ?? true;
      wc.setBackgroundThrottling?.(false);
    }
    try {
      request.prepare();
      if (!win.isVisible()) {
        stagedOpacity = win.getOpacity();
        win.setOpacity(0);
        win.setIgnoreMouseEvents(true);
        // Explicitly showing the page resumes frames after a previous hide().
        // It stays transparent and cannot intercept clicks until this request paints.
        win.showInactive();
      }
      clearStageTimer();
      if (stagedOpacity !== null && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        stageTimer = setTimeout(() => { if (pending?.id === request.id) cancel(); }, timeoutMs);
        stageTimer.unref?.();
      }
      wc.send("control-prepare", request.id);
    } catch (error) {
      cancel();
      throw error;
    }
  }
  wc.on("ipc-message", (event, channel, boxes) => {
    if (channel !== "control-panels" || event.senderFrame !== wc.mainFrame || event.senderFrame?.url !== url) return;
    if (win.isDestroyed() || !Array.isArray(boxes) || boxes.length > 2 ||
        !boxes.every(b => Array.isArray(b) && b.length === 5 &&
          b.every(n => Number.isFinite(n) && Math.abs(n) <= 16384) && b[2] > 0 && b[3] > 0 && b[4] >= 0)) return;
    panels.set(win, boxes);
  });
  wc.on("did-start-loading", () => { panels.delete(win); loaded = false; ++serial; if (pending) pending.id = serial; restore(); });
  wc.on("did-finish-load", () => { loaded = true; prepare(); });
  wc.on("render-process-gone", () => { panels.delete(win); loaded = false; cancel(); });
  wc.on("ipc-message", (event, channel, id) => {
    if (channel !== "control-painted" || event.senderFrame !== wc.mainFrame || event.senderFrame?.url !== url) return;
    if (!Number.isSafeInteger(id) || id !== pending?.id || !loaded || win.isDestroyed()) return;
    const request = pending; pending = null;
    try {
      request.present(() => finishStage(false));
    } finally {
      // A layout recheck may have queued a newer preparation during present().
      if (!pending) { finishStage(true); restore(); }
    }
  });
  win.on("hide", () => { if (stagedOpacity !== null) cancel(); });
  win.on("closed", cancel);
  return {
    request(prepareContent, present) {
      pending = { id: ++serial, prepare: prepareContent, present };
      prepare();
    },
    cancel,
    isPreparing: () => stagedOpacity !== null,
  };
}

module.exports = { createControlPresenter, coversCursor };
