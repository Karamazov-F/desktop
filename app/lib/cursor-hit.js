"use strict";

// A click-through stage often gets the window *behind* it as the native hit.
// Count only a root above our stage. Own panels have more precise shape tests.
const GW_HWNDPREV = 3, GA_ROOT = 2;
const uncovered = () => false;

function nativeQueries() {
  const koffi = require("koffi");
  const user = koffi.load("user32.dll");
  const Point = koffi.struct({ x: "int32_t", y: "int32_t" });
  return {
    hit: user.func("WindowFromPhysicalPoint", "uintptr_t", [Point]),
    ancestor: user.func("uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)"),
    next: user.func("uintptr_t __stdcall GetWindow(uintptr_t, uint32_t)"),
    readIdentity: require("./wallpaper-win32").createWindowFrameQueries(koffi, user).readIdentity,
  };
}

function createExternalCover(win, screen, createQueries = nativeQueries) {
  if (!win.getNativeWindowHandle || !screen.dipToScreenPoint) return uncovered;
  let stage, api;
  try {
    stage = require("./wallpaper-win32").windowHandle(win.getNativeWindowHandle());
    api = createQueries();
  } catch { return uncovered; }
  return cursor => {
    try {
      const hit = api.hit(screen.dipToScreenPoint(cursor));
      if (!hit || hit === stage) return false;
      const root = api.ancestor(hit, GA_ROOT);
      if (!root || root === stage) return false;
      // Bound work even if the window list mutates during sampling.
      let hwnd = stage;
      for (let i = 0; i < 64; i++) {
        hwnd = api.next(hwnd, GW_HWNDPREV);
        if (!hwnd) break;
        if (hwnd !== root) continue;
        const owner = api.readIdentity(root);
        return Boolean(owner && owner.pid !== process.pid);
      }
    } catch { /* A disappearing window is not proof of cover. */ }
    return false;
  };
}

module.exports = { createExternalCover };
