"use strict";

const fs = require("node:fs");
const path = require("node:path");
const taskbarWindow = require("./taskbar-window");

function requireFile(file, label) {
  if (typeof file !== "string" || !path.isAbsolute(file)) {
    throw new TypeError(`${label} must be an absolute file path`);
  }
  if (!fs.statSync(file).isFile()) throw new Error(`${label} is not a file`);
  return file;
}

// The book is laid out for one fixed 1084x820 window; smaller screens scale it whole
// (pagination never changes), larger ones show it at 1:1.
const DIARY_SIZE = Object.freeze({ width: 1084, height: 820 });

function assertWorkArea(work) {
  if (!work || ![work.x, work.y, work.width, work.height].every(Number.isFinite) ||
      work.width < 1 || work.height < 1) throw new Error("Invalid display workArea");
}

/** s = min(1, workArea.w / 1084, workArea.h / 820); workArea is already in DIP. */
function diaryScale(work) {
  assertWorkArea(work);
  return Math.min(1, work.width / DIARY_SIZE.width, work.height / DIARY_SIZE.height);
}

function diaryBounds(work) {
  const scale = diaryScale(work);
  // The epsilon keeps exact ratios (574 / 820 * 820) from flooring one pixel short.
  const width = Math.max(1, Math.floor(DIARY_SIZE.width * scale + 1e-6));
  const height = Math.max(1, Math.floor(DIARY_SIZE.height * scale + 1e-6));
  return {
    x: Math.round(work.x + (work.width - width) / 2),
    y: Math.round(work.y + (work.height - height) / 2),
    width, height, scale,
  };
}

// At fractional DPI Windows rounds the native size, so getBounds() can read a pixel or two
// off the size that was asked for (898 -> 899 at 150%). Within this slack the size counts as right.
const SIZE_SLACK = 2;

/**
 * Keeps zoom and size matched to the display the window is on. Resizes only when the
 * target size really changed (another display, new scale); otherwise keeps the user's
 * position and only pulls the window back inside the workArea on all four sides.
 */
function fitDiaryWindow(win, screen) {
  if (!win || win.isDestroyed()) return null;
  const now = win.getBounds();
  const work = screen.getDisplayMatching(now).workArea;
  const { scale, width, height } = diaryBounds(work);
  const wc = win.webContents;
  if (Math.abs(wc.getZoomFactor() - scale) > 1e-6) wc.setZoomFactor(scale);
  const resize = Math.abs(now.width - width) > SIZE_SLACK || Math.abs(now.height - height) > SIZE_SLACK;
  // Always hand back the size this module sets: re-sending the DIP size getBounds() reads would
  // round again at fractional DPI and grow the window by a pixel or two on every clamp.
  const w = width, h = height;
  // A window up to SIZE_SLACK wider or taller than the workArea keeps its top-left edge inside.
  const x = Math.max(work.x, Math.min(now.x, work.x + work.width - w));
  const y = Math.max(work.y, Math.min(now.y, work.y + work.height - h));
  if (resize || x !== now.x || y !== now.y) win.setBounds({ x, y, width: w, height: h });
  return scale;
}

/**
 * Call only from an explicitly authorized user-open path, after app readiness.
 * Inject the application's existing hardenWindow helper; no Electron or state
 * module is imported here. canShow must recheck the host's current capability.
 * Returns null when already revoked, otherwise the still-hidden BrowserWindow.
 * The host owns immediate close() on later revocation and its IPC close handler.
 */
function createDiaryWindow({ BrowserWindow, screen, hardenWindow, source, preload,
  canShow, title = "", onClosed = () => {}, onError = () => {} }) {
  for (const [name, fn] of Object.entries({ BrowserWindow, hardenWindow, canShow, onClosed, onError })) {
    if (typeof fn !== "function") throw new TypeError(`${name} must be a function`);
  }
  if (canShow() !== true) return null;
  requireFile(source, "Diary source");
  requireFile(preload, "Diary preload");
  const work = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const { scale, ...bounds } = diaryBounds(work);
  const win = taskbarWindow.create(BrowserWindow, {
    ...bounds,
    title: String(title || ""), frame: false, show: false,
    transparent: true, backgroundColor: "#00000000", autoHideMenuBar: true,
    resizable: false, minimizable: true, maximizable: false,
    fullscreenable: false, hasShadow: false, thickFrame: false,
    webPreferences: {
      additionalArguments: require("./appearance").args(),
      preload, contextIsolation: true, nodeIntegration: false, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false, zoomFactor: scale,
    },
  });
  const wc = win.webContents;
  // Display changes and moving to another screen recompute the scale.
  const refit = () => { try { fitDiaryWindow(win, screen); } catch (error) { console.warn("diary refit failed", error?.message); } };
  // Chromium remembers zoom per page address (even across launches) and re-applies it when the
  // page commits, overriding webPreferences.zoomFactor. Refit on commit, before the first paint,
  // and once more right before showing.
  const onCommit = () => refit();
  const onDisplayChange = () => setImmediate(refit);
  let ready = false, loaded = false, disposed = false, shown = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    win.removeListener("ready-to-show", onReady);
    win.removeListener("moved", onDisplayChange);
    screen.removeListener?.("display-metrics-changed", onDisplayChange);
    wc.removeListener("did-navigate", onCommit);
    wc.removeListener("did-fail-load", onLoadFailure);
    wc.removeListener("render-process-gone", onRendererGone);
    wc.removeListener("preload-error", onPreloadError);
    onClosed(win);
  };
  const fail = (error) => {
    if (disposed) return;
    try { if (!win.isDestroyed()) win.destroy(); }
    finally { cleanup(); onError(error); }
  };
  const reveal = () => {
    if (disposed || shown || !ready || !loaded || win.isDestroyed()) return;
    try {
      if (canShow() !== true) { win.destroy(); cleanup(); return; }
      refit();
      shown = true;
      win.show();
    } catch (error) { fail(error); }
  };
  const onReady = () => { ready = true; reveal(); };
  const onLoadFailure = (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame !== false) fail(new Error(`Diary load failed (${code}): ${description}`));
  };
  const onRendererGone = (_event, details) => fail(new Error(`Diary renderer stopped: ${details.reason}`));
  const onPreloadError = (_event, _file, error) => fail(error);
  win.once("closed", cleanup);
  win.once("ready-to-show", onReady);
  win.on("moved", onDisplayChange);
  screen.on?.("display-metrics-changed", onDisplayChange);
  wc.on("did-navigate", onCommit);
  wc.on("did-fail-load", onLoadFailure);
  wc.on("render-process-gone", onRendererGone);
  wc.on("preload-error", onPreloadError);
  try {
    hardenWindow(win, { rendererRecovery: false });
    win.setMenu(null);
    // Windows can create the window a few pixels larger at fractional DPI (902 for 898 at 150%);
    // one setBounds while still hidden brings it to the nearest size the display can hold.
    const made = win.getBounds();
    if (made.width !== bounds.width || made.height !== bounds.height) win.setBounds(bounds);
    Promise.resolve(win.loadFile(source)).then(() => {
      loaded = true;
      reveal();
    }, fail);
  } catch (error) { fail(error); throw error; }
  return win;
}

module.exports = { createDiaryWindow, diaryBounds, diaryScale, fitDiaryWindow, DIARY_SIZE };
