"use strict";

// Windows Explorer owns the icon layer. Observe the primary mouse button only
// while the wallpaper is in use. Never install a global hook or synthesize input.
function createNative(koffi = require("koffi")) {
  const user = koffi.load("user32.dll"), acc = koffi.load("oleacc.dll");
  const ole = koffi.load("oleaut32.dll");
  const { name, parent } = require("../lib/wallpaper-win32").createDesktopNative(koffi);
  const Point = koffi.struct({ x: "int32_t", y: "int32_t" });
  const pointPointer = koffi.out(koffi.pointer(Point));
  const getCursor = user.func("GetCursorPos", "int", [pointPointer]);
  const atPoint = user.func("WindowFromPoint", "uintptr_t", [Point]);
  const key = user.func("int16 __stdcall GetAsyncKeyState(int)");
  const metric = user.func("int __stdcall GetSystemMetrics(int)");
  const doubleTime = user.func("uint32_t __stdcall GetDoubleClickTime()");
  const accessible = acc.func("AccessibleObjectFromPoint", "int32_t", [Point, koffi.out(koffi.pointer("void", 2)), "void *"]);
  // A new watcher may bind these again after switching out of the wallpaper.
  // Koffi registers named prototypes globally for the lifetime of the process.
  const release = koffi.proto("__stdcall", null, "uint32_t", ["void *"]);
  const Variant = koffi.struct({ type: "uint16_t", reserved1: "uint16_t", reserved2: "uint16_t", reserved3: "uint16_t",
    value: "int32_t", padding: "uint32_t", extra: "uint64_t" });
  const getRole = koffi.proto("__stdcall", null, "int32_t", ["void *", Variant, "void *"]);
  const clear = ole.func("int32_t __stdcall VariantClear(void *)");
  function point() {
    const value = {};
    return getCursor(value) ? value : null;
  }
  function desktopList(hwnd) {
    if (!hwnd || name(hwnd) !== "SysListView32") return false;
    const view = parent(hwnd);
    return Boolean(view && name(view) === "SHELLDLL_DefView" && ["Progman", "WorkerW"].includes(name(parent(view))));
  }
  function blank(at, markList) {
    const hwnd = atPoint(at);
    if (!hwnd) return false;
    const kind = name(hwnd), isRoot = handle => ["Progman", "WorkerW"].includes(name(handle)) && !parent(handle);
    // With Explorer's "Show desktop icons" disabled, the hit is the shell
    // background itself rather than SysListView32. No app child is accepted.
    if (["Progman", "WorkerW"].includes(kind)) return isRoot(hwnd);
    if (kind === "SHELLDLL_DefView") return isRoot(parent(hwnd));
    if (!desktopList(hwnd)) return false;
    // MSAA's list hit test returns CHILDID_SELF (zero) for empty list area
    // and a positive child ID for an Explorer icon. VARIANT is 24 bytes on x64.
    const child = Buffer.alloc(24), iface = [null];
    const result = accessible(at, iface, child);
    if (!iface[0]) return false;
    const methods = koffi.decode(koffi.decode(iface[0], "void *"), "void *", 14);
    const role = Buffer.alloc(24);
    try {
      if (result !== 0 || child.readUInt16LE(0) !== 3 || child.readInt32LE(8) !== 0) return false;
      const self = { type: 3, reserved1: 0, reserved2: 0, reserved3: 0, value: 0, padding: 0, extra: 0 };
      const empty = koffi.call(methods[13], getRole, iface[0], self, role) === 0 &&
        role.readUInt16LE(0) === 3 && role.readInt32LE(8) === 0x21;
      if (empty) markList?.(hwnd);
      return empty;
    }
    finally {
      clear(role);
      koffi.call(methods[2], release, iface[0]);
    }
  }
  // Cancel the marquee only on the same verified shell list, while it still
  // owns capture. Never cancel whatever happens to be under the moving cursor.
  const GuiThread = koffi.struct({ cbSize: "uint32_t", flags: "uint32_t", active: "uintptr_t", focus: "uintptr_t",
    capture: "uintptr_t", menu: "uintptr_t", move: "uintptr_t", caret: "uintptr_t", rect: "int32_t[4]" });
  const gui = user.func("GetGUIThreadInfo", "int", ["uint32_t", koffi.inout(koffi.pointer(GuiThread))]);
  const shell = user.func("uintptr_t __stdcall GetShellWindow()");
  const { readIdentity } = require("../lib/wallpaper-win32").createWindowFrameQueries(koffi, user);
  const cancel = user.func("intptr_t __stdcall SendMessageTimeoutW(uintptr_t, uint32_t, uintptr_t, intptr_t, uint32_t, uint32_t, void *)");
  function cancelSelection(hwnd) {
    if (!desktopList(hwnd)) return;
    const pid = readIdentity(shell())?.pid, info = { cbSize: koffi.sizeof(GuiThread) };
    if (!pid || readIdentity(hwnd)?.pid !== pid || !gui(0, info) || info.capture !== hwnd) return;
    cancel(hwnd, 0x001f, 0, 0, 3, 30, null); // WM_CANCELMODE, SMTO_BLOCK | SMTO_ABORTIFHUNG
  }
  const primary = metric(23) ? 2 : 1;
  return { point, blank, cancelSelection, down: () => Boolean(key(primary) & 0x8000),
    distanceX: metric(36) / 2, distanceY: metric(37) / 2, doubleTime: doubleTime() };
}

function watchDesktopPress(onPress, options = {}) {
  const screen = options.screen || require("electron").screen;
  let native, wasDown;
  try { native = options.native || createNative(); wasDown = native.down(); }
  catch { return () => {}; }
  const { shouldStartDrag, PET_PICKUP_SLOP } = require("../lib/pointer");
  let downAt = null, prior = null, drag = null;
  function cancel() {
    const active = drag;
    downAt = prior = drag = null;
    active?.("cancel");
  }
  const near = (a, b) => Math.abs(a.x - b.x) <= native.distanceX && Math.abs(a.y - b.y) <= native.distanceY;
  const timer = (options.setInterval || setInterval)(() => {
    try {
      const down = native.down();
      const edge = down !== wasDown;
      if (!edge && !downAt?.target) return;
      wasDown = down;
      const point = native.point(), now = (options.now || (() => performance.now()))();
      if (down && edge) {
        let list;
        downAt = point && native.blank(point, hwnd => { list = hwnd; }) ? { point, list, at: now } : null;
        if (!downAt) prior = null;
        else if (options.dragTarget) {
          downAt.start = screen.screenToDipPoint(point);
          downAt.target = options.dragTarget(downAt.start);
        }
        return;
      }
      if (!point) { cancel(); return; }
      if (drag || downAt?.target) {
        const dip = screen.screenToDipPoint(point);
        if (drag) {
          const active = drag;
          drag = null;
          active("release", dip);
          return;
        }
        // On a release sample the cursor may already have moved *after*
        // mouse-up. Only a held sample proves the press became a drag.
        if (down && shouldStartDrag(downAt.start, dip, PET_PICKUP_SLOP, PET_PICKUP_SLOP)) {
          const { target: begin, list } = downAt;
          downAt = prior = null;
          drag = begin(dip);
          if (drag && list) {
            try { native.cancelSelection(list); } catch { /* still deliver the physical release */ }
          }
          return;
        }
        if (down) return;
      }
      if (!downAt || !point || now - downAt.at > native.doubleTime || !near(point, downAt.point) || !native.blank(point)) {
        downAt = prior = null;
        return;
      }
      const double = Boolean(prior && downAt.at - prior.at <= native.doubleTime && near(prior.point, downAt.point));
      prior = double ? null : downAt;
      downAt = null;
      onPress({ point: screen.screenToDipPoint(point), double });
    } catch { cancel(); }
  }, 25);
  timer.unref?.();
  return () => { (options.clearInterval || clearInterval)(timer); cancel(); };
}

module.exports = { watchDesktopPress, createNative };
