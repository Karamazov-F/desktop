"use strict";

const { validRect, contains: covers, intersectRect } = require("./window-perch");
const DESKTOP_CLASSES = new Set(["Progman", "WorkerW", "SHELLDLL_DefView", "SysListView32"]);
const TASKBAR_CLASSES = new Set(["Shell_TrayWnd", "Shell_SecondaryTrayWnd"]);
const unknown = error => ({ status: "unknown", error: String(error?.message || error),
  desktopForeground: null, fullscreen: null, fullyOccluded: null, inputRegionClear: null });
const emptyRect = r => r && [r.left, r.top, r.right, r.bottom].every(Number.isFinite) &&
  (r.left >= r.right || r.top >= r.bottom);
const visible = w => w.visible === true && w.minimized === false && w.cloaked === false;
const knownVisibility = w => [w.visible, w.minimized, w.cloaked].every(value => typeof value === "boolean");
const failedOcclusion = () => ({ ok: false, reason: "read-failed" });
const area = r => (r.right - r.left) * (r.bottom - r.top);
const CONTEXT_KEYS = ["travelId", "spaceEpoch", "displayId", "wallpaperDisplayId", "roleId", "generation", "sceneGeneration"];
const sameTransitionContext = (a, b) => Boolean(a && b && CONTEXT_KEYS.every(key => a[key] === b[key]));

function validateTransitionSample(sample, identity, { gateStartedAt, now } = {}) {
  if (!sameTransitionContext(sample?.identity, identity)) return { ok: false, reason: "identity-mismatch" };
  if (identity.displayId !== identity.wallpaperDisplayId) return { ok: false, reason: "different-display" };
  if (gateStartedAt !== undefined && (!Number.isFinite(sample.sampleStartedAt) || !Number.isFinite(gateStartedAt) || !Number.isFinite(now) ||
      sample.sampleStartedAt < gateStartedAt || sample.sampleStartedAt > now || now - sample.sampleStartedAt > 100)) {
    return { ok: false, reason: "stale-sample" };
  }
  return sample;
}

// Rectangle subtraction preserves gaps; summing areas would count overlaps twice.
function uncoveredRects(monitor, rectangles) {
  let remaining = [monitor];
  for (const cover of rectangles) {
    const next = [];
    for (const r of remaining) {
      const overlap = intersectRect(r, cover);
      if (!overlap) { next.push(r); continue; }
      const { left, top, right, bottom } = overlap;
      if (r.top < top) next.push({ ...r, bottom: top });
      if (bottom < r.bottom) next.push({ ...r, top: bottom });
      if (r.left < left) next.push({ left: r.left, right: left, top, bottom });
      if (right < r.right) next.push({ left: right, right: r.right, top, bottom });
    }
    remaining = next;
    if (!remaining.length) break;
  }
  return remaining;
}
const fullyCovered = (monitor, rectangles) => uncoveredRects(monitor, rectangles).length === 0;
function uncoveredArea(frame, rectangles) {
  // A foreground change can reorder the same rectangles. Keep the subtraction
  // and floating-point sum in a stable order at the half-visible threshold.
  const ordered = [...rectangles].sort((a, b) => a.left - b.left || a.top - b.top || a.right - b.right || a.bottom - b.bottom);
  return uncoveredRects(frame, ordered).reduce((sum, rect) => sum + area(rect), 0);
}

function windowsAboveDesktop({ windows, desktopHwnd, monitor } = {}) {
  if (!validRect(monitor) || !Array.isArray(windows)) throw Error("Wallpaper occlusion snapshot unavailable");
  const anchor = windows.findIndex(w => w.hwnd === desktopHwnd);
  if (anchor < 0) throw Error("Desktop Z-order anchor unavailable");
  return windows.slice(0, anchor);
}

function assessTransitionOcclusion(snapshot, { wallpaperHwnd, stageHwnd } = {}) {
  try {
    const { monitor, foreground, inputHwnd } = snapshot;
    if (snapshot.errors?.length || !foreground?.hwnd || !knownVisibility(foreground)) return failedOcclusion();
    const frames = [];
    let fullscreen = false, ignoredOwnWindows = 0;
    for (const w of windowsAboveDesktop(snapshot)) {
      if (w.own === true || [wallpaperHwnd, stageHwnd, inputHwnd].includes(w.hwnd)) {
        ignoredOwnWindows++;
        continue;
      }
      // Unknown opacity can still hide the landing, so keep its visible DWM frame.
      if (DESKTOP_CLASSES.has(w.className) || TASKBAR_CLASSES.has(w.className) || w.visible === false ||
          w.minimized === true || w.cloaked === true || w.opaque === false || w.fullyTransparent === true) continue;
      if (w.identityUnavailable || !knownVisibility(w)) return failedOcclusion();
      // Explorer helpers can be marked visible with a real zero-area DWM box.
      if (emptyRect(w.rect) && w.rect.left <= w.rect.right && w.rect.top <= w.rect.bottom) continue;
      if (!validRect(w.rect)) return failedOcclusion();
      const clipped = intersectRect(monitor, w.rect);
      if (clipped) frames.push(clipped);
      if (foreground.hwnd === w.hwnd) {
        if (typeof foreground.zoomed !== "boolean" || !validRect(foreground.clientRect)) return failedOcclusion();
        fullscreen = !foreground.zoomed && covers(foreground.clientRect, monitor);
      }
    }
    return { ok: true, monitor: { ...monitor }, frames, fullscreen, ignoredOwnWindows };
  } catch {
    return failedOcclusion();
  }
}

function assessWallpaperSnapshot(snapshot, { inputFrame, stageHwnd, wallpaperHwnd } = {}) {
  const result = unknown(""), errors = [...(snapshot?.errors || [])];
  const { foreground, foregroundMonitor, monitor, inputHwnd } = snapshot || {};
  try {
    if (!foreground?.hwnd) throw Error("Foreground window unavailable");
    result.desktopForeground = foreground.hwnd === inputHwnd || DESKTOP_CLASSES.has(foreground.className);
    if (!result.desktopForeground && !knownVisibility(foreground)) throw Error("Foreground visibility unavailable");
    if (result.desktopForeground || !visible(foreground)) result.fullscreen = false;
    else {
      if (!validRect(foregroundMonitor) || !validRect(foreground.clientRect)) throw Error("Foreground client or monitor bounds unavailable");
      result.fullscreen = covers(foreground.clientRect, foregroundMonitor);
    }
    result.foregroundHwnd = foreground.hwnd;
  } catch (error) { errors.push(error.message); }
  try {
    // Our own windows (stage, pet, nest, input, dialogs) never mean the user is
    // working in another application. A transparent click-through stage looks
    // opaque to the layered-window test and would cover the work area.
    const windows = windowsAboveDesktop(snapshot);
    const above = windows.filter(w => w.own !== true);
    if (above.some(w => !DESKTOP_CLASSES.has(w.className) && !knownVisibility(w))) throw Error("Window visibility unavailable");
    if (above.some(w => w.rect === null)) throw Error("Visible window bounds unavailable");
    // Whole-monitor coverage requires an opaque footprint; null is unknown.
    const candidates = above.filter(w => visible(w) && w.hwnd !== inputHwnd &&
      w.opaque !== false && w.opaque !== null && !DESKTOP_CLASSES.has(w.className) && !emptyRect(w.rect));
    if (candidates.some(w => !validRect(w.rect))) throw Error("Visible window bounds unavailable");
    const frames = candidates.map(w => w.rect);
    result.fullyOccluded = fullyCovered(monitor, frames);
    result.monitor = { ...monitor };
    result.coveringWindows = candidates.length;
    if (validRect(inputFrame)) {
      // A layer that cannot prove full occlusion can still hide part of the
      // pet. For input, exclude only layers proven fully transparent.
      const inputFrames = windows.filter(w => w.hwnd !== stageHwnd && w.hwnd !== wallpaperHwnd && w.hwnd !== inputHwnd &&
        visible(w) && !DESKTOP_CLASSES.has(w.className) && w.fullyTransparent !== true && validRect(w.rect) &&
        intersectRect(monitor, w.rect)).map(w => w.rect);
      const onScreen = intersectRect(monitor, inputFrame);
      result.inputRegionClear = Boolean(onScreen && !inputFrames.some(frame => intersectRect(frame, onScreen)));
      // A visible input overlay can be the native hit even with an app below it.
      // Keep the same geometry available for checking the pointer over controls.
      result.inputBlockers = inputFrames;
      result.inputPointerBusy = snapshot.inputPointerBusy === true;
    }
  } catch (error) { errors.push(error.message); }
  const fields = [result.desktopForeground, result.fullscreen, result.fullyOccluded];
  result.status = fields.every(v => typeof v === "boolean") ? "known"
    : fields.some(v => typeof v === "boolean") ? "partial" : "unknown";
  result.error = [...new Set(errors)].join("; ");
  return result;
}

function createObserverNative(koffi = require("koffi")) {
  if (process.platform !== "win32") throw Error("Windows desktop required");
  const { createDesktopNative, createWindowFrameQueries } = require("./wallpaper-win32");
  const api = createDesktopNative(koffi);
  const user = koffi.load("user32.dll");
  const { readIdentity, readCloaked, readFrame } = createWindowFrameQueries(koffi, user);
  const Point = koffi.struct({ x: "int32_t", y: "int32_t" });
  const Rect = koffi.struct({ left: "int32_t", top: "int32_t", right: "int32_t", bottom: "int32_t" });
  const GuiThread = koffi.struct({ cbSize: "uint32_t", flags: "uint32_t", hwndActive: "uintptr_t", hwndFocus: "uintptr_t",
    hwndCapture: "uintptr_t", hwndMenuOwner: "uintptr_t", hwndMoveSize: "uintptr_t", hwndCaret: "uintptr_t", rcCaret: Rect });
  const foreground = user.func("uintptr_t __stdcall GetForegroundWindow()");
  const root = user.func("uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)");
  const visible = user.func("int __stdcall IsWindowVisible(uintptr_t)");
  const iconic = user.func("int __stdcall IsIconic(uintptr_t)");
  const zoomed = user.func("int __stdcall IsZoomed(uintptr_t)");
  const toScreen = user.func("ClientToScreen", "int", ["uintptr_t", koffi.inout(koffi.pointer(Point))]);
  const windowAt = user.func("WindowFromPhysicalPoint", "uintptr_t", [Point]);
  const guiThread = user.func("GetGUIThreadInfo", "int", ["uint32_t", koffi.inout(koffi.pointer(GuiThread))]);
  const guiThreadSize = koffi.sizeof(GuiThread);
  const layeredAttributes = user.func("int __stdcall GetLayeredWindowAttributes(uintptr_t, _Out_ uint32_t *, _Out_ uint8_t *, _Out_ uint32_t *)");
  function readWindow(hwnd, client = false) {
    const className = api.name(hwnd);
    if (!className) throw Error("Window class unavailable");
    const row = { hwnd, className, visible: Boolean(visible(hwnd)), minimized: Boolean(iconic(hwnd)), cloaked: false };
    if (!row.visible || row.minimized || DESKTOP_CLASSES.has(className)) return row;
    row.cloaked = readCloaked(hwnd);
    if (row.cloaked === null) throw Error("Window cloak state unavailable");
    if (row.cloaked) return row;
    row.opaque = true;
    if (api.getStyle(hwnd, -20) & 0x00080000) {
      const color = [0], alpha = [0], flags = [0];
      // UpdateLayeredWindow can draw opaque surfaces without readable attributes.
      const hasAttributes = Boolean(layeredAttributes(hwnd, color, alpha, flags));
      row.fullyTransparent = hasAttributes && Boolean(flags[0] & 2) && alpha[0] === 0;
      row.opaque = hasAttributes ? !(flags[0] & 1) && (!(flags[0] & 2) || alpha[0] === 255) : null;
    }
    if (!client && !row.fullyTransparent) {
      if (TASKBAR_CLASSES.has(className)) {
        try { row.rect = api.rect(hwnd); } catch { row.rect = null; }
      } else row.rect = readFrame(hwnd);
    }
    if (client) {
      const box = api.clientRect(hwnd), a = { x: box.left, y: box.top }, b = { x: box.right, y: box.bottom };
      if (!toScreen(hwnd, a) || !toScreen(hwnd, b)) throw Error("ClientToScreen failed");
      row.clientRect = { left: a.x, top: a.y, right: b.x, bottom: b.y };
    }
    return row;
  }
  function pointerBusy(inputHwnd) {
    const info = { cbSize: guiThreadSize };
    if (!guiThread(0, info)) return true;
    // Mouse capture and native move/menu loops belong to the current gesture.
    // Keyboard focus alone is normal in a non-overlapping foreground window.
    const gesture = info.hwndCapture || info.hwndMoveSize || info.hwndMenuOwner ||
      ((info.flags & 0x1e) ? info.hwndActive : 0);
    return Boolean(gesture && root(gesture, 2) !== inputHwnd);
  }
  function pointerOnDesktop({ point, inputHwnd, wallpaperHwnd, checkGesture }) {
    const hit = windowAt({ x: Math.floor(point.x), y: Math.floor(point.y) });
    if (!hit) return false;
    const top = root(hit, 2);
    const desktop = hit === wallpaperHwnd || (inputHwnd && top === inputHwnd) ||
      (top && DESKTOP_CLASSES.has(api.name(top)));
    return desktop && (!checkGesture || !pointerBusy(inputHwnd));
  }
  return { pointerOnDesktop, read({ wallpaperHwnd, desktopHwnd, inputHwnd, stageHwnd, inputFrame, transition = false } = {}) {
    const snapshot = { errors: [] };
    snapshot.inputHwnd = inputHwnd && api.valid(inputHwnd) ? root(inputHwnd, 2) : 0;
    try {
      const active = foreground(), activeRoot = active && root(active, 2);
      if (!activeRoot) throw Error("Foreground window unavailable");
      snapshot.foreground = readWindow(activeRoot, true);
      snapshot.foregroundMonitor = api.monitorRect(activeRoot);
      if (transition) snapshot.foreground.zoomed = Boolean(zoomed(activeRoot));
    } catch (error) { snapshot.errors.push(error.message); }
    // Fullscreen belongs to the foreground monitor, even when wallpaper is on
    // another display or disabled. Its answer survives an occlusion read failure.
    if (!wallpaperHwnd) return snapshot;
    try {
      if (!api.valid(wallpaperHwnd) || !api.valid(desktopHwnd)) throw Error("Wallpaper desktop HWND unavailable");
      const desktopRoot = root(desktopHwnd, 2);
      if (!desktopRoot) throw Error("Desktop root unavailable");
      snapshot.monitor = api.monitorRect(wallpaperHwnd);
      snapshot.desktopHwnd = desktopRoot;
      if (inputFrame) snapshot.inputPointerBusy = pointerBusy(snapshot.inputHwnd);
      const windows = [], seen = new Set();
      // GetWindow exposes actual Z-order. Bound the walk because windows can
      // vanish during sampling; cycles and missing anchors are unknown.
      for (let hwnd = api.top(0); hwnd; hwnd = api.next(hwnd, 2)) {
        if (seen.has(hwnd) || seen.size >= 4096) throw Error("Desktop Z-order changed during sampling");
        seen.add(hwnd);
        if (hwnd === desktopRoot) { windows.push({ hwnd }); break; }
        const owner = readIdentity(hwnd);
        if (owner?.pid === process.pid) {
          const row = { hwnd, own: true };
          if (inputFrame && ![wallpaperHwnd, stageHwnd, snapshot.inputHwnd].includes(hwnd)) {
            try { Object.assign(row, readWindow(hwnd)); } catch { /* Legacy pause still ignores this window. */ }
          }
          windows.push(row);
        } else {
          windows.push({ ...readWindow(hwnd), ...(transition && !owner ? { identityUnavailable: true } : {}) });
        }
      }
      snapshot.windows = windows;
    } catch (error) { snapshot.errors.push(error.message); }
    return snapshot;
  } };
}

function createWallpaperObserver({ native, loadNative = createObserverNative } = {}) {
  let api = native;
  return { pointerOnDesktop(options) {
    try { return api?.pointerOnDesktop(options) === true; } catch { return false; }
  }, observe(options) {
    try {
      api ||= loadNative();
      const raw = api.read(options), observation = assessWallpaperSnapshot(raw, options);
      if (options?.transition) observation.occlusion = assessTransitionOcclusion(raw, options);
      return observation;
    } catch (error) {
      return { ...unknown(error), ...(options?.transition ? { occlusion: failedOcclusion() } : {}) };
    }
  } };
}

module.exports = { createWallpaperObserver, createObserverNative, assessWallpaperSnapshot, assessTransitionOcclusion,
  fullyCovered, uncoveredArea, sameTransitionContext, validateTransitionSample };
