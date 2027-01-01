"use strict";

function createWindowFrameQueries(koffi, user = koffi.load("user32.dll"), dwm = koffi.load("dwmapi.dll")) {
  const attribute = dwm.func("int32_t __stdcall DwmGetWindowAttribute(uintptr_t, uint32_t, _Out_ void *, uint32_t)");
  const windowThread = user.func("uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)");
  function readAttribute(hwnd, id, size) {
    const data = Buffer.alloc(size);
    return attribute(hwnd, id, data, size) === 0 ? data : null;
  }
  return {
    readIdentity(hwnd) {
      const pid = [0], tid = windowThread(hwnd, pid);
      return tid && pid[0] ? { pid: pid[0], tid } : null;
    },
    readCloaked(hwnd) {
      const data = readAttribute(hwnd, 14, 4);
      return data ? data.readUInt32LE() !== 0 : null;
    },
    readFrame(hwnd) {
      // DWM's visible frame excludes invisible resize borders and uses physical pixels.
      const data = readAttribute(hwnd, 9, 16);
      return data && { left: data.readInt32LE(0), top: data.readInt32LE(4),
        right: data.readInt32LE(8), bottom: data.readInt32LE(12) };
    },
  };
}

// SetParent does not update window styles. Keep the original parent/styles so
// closing our layer reveals the untouched system wallpaper.
// WorkerW is an Explorer implementation detail; fail rather than use an
// unrelated top-level window when the expected desktop hierarchy is absent.
function createDesktopNative(koffi = require("koffi")) {
  if (process.platform !== "win32") throw new Error("Windows desktop required");
  const user = koffi.load("user32.dll");
  const kernel = koffi.load("kernel32.dll");
  const bind = (signature) => user.func(signature);
  const api = {
    find: bind("uintptr_t __stdcall FindWindowW(str16, str16)"),
    findChild: bind("uintptr_t __stdcall FindWindowExW(uintptr_t, uintptr_t, str16, str16)"),
    top: bind("uintptr_t __stdcall GetTopWindow(uintptr_t)"),
    next: bind("uintptr_t __stdcall GetWindow(uintptr_t, uint32_t)"),
    parent: bind("uintptr_t __stdcall GetParent(uintptr_t)"),
    valid: bind("int __stdcall IsWindow(uintptr_t)"),
    getStyle: bind(`intptr_t __stdcall ${process.arch === "ia32" ? "GetWindowLongW" : "GetWindowLongPtrW"}(uintptr_t, int)`),
    setStyle: bind(`intptr_t __stdcall ${process.arch === "ia32" ? "SetWindowLongW" : "SetWindowLongPtrW"}(uintptr_t, int, intptr_t)`),
    reparent: bind("uintptr_t __stdcall SetParent(uintptr_t, uintptr_t)"),
    position: bind("int __stdcall SetWindowPos(uintptr_t, uintptr_t, int, int, int, int, uint32_t)"),
    opaqueLayer: bind("int __stdcall SetLayeredWindowAttributes(uintptr_t, uint32_t, uint8_t, uint32_t)"),
    message: bind("intptr_t __stdcall SendMessageTimeoutW(uintptr_t, uint32_t, uintptr_t, intptr_t, uint32_t, uint32_t, _Out_ uintptr_t *)"),
    className: bind("int __stdcall GetClassNameW(uintptr_t, _Out_ uint16_t *, int)"),
    lastError: kernel.func("uint32_t __stdcall GetLastError()"),
    clearError: kernel.func("void __stdcall SetLastError(uint32_t)"),
  };
  const Point = koffi.struct({ x: "int32_t", y: "int32_t" });
  const Rect = koffi.struct({ left: "int32_t", top: "int32_t", right: "int32_t", bottom: "int32_t" });
  const Monitor = koffi.struct({ cbSize: "uint32_t", rcMonitor: Rect, rcWork: Rect, dwFlags: "uint32_t" });
  const monitorFrom = bind("uintptr_t __stdcall MonitorFromWindow(uintptr_t, uint32_t)");
  const monitorInfo = user.func("GetMonitorInfoW", "int", ["uintptr_t", koffi.inout(koffi.pointer(Monitor))]);
  const toClient = user.func("ScreenToClient", "int", ["uintptr_t", koffi.inout(koffi.pointer(Point))]);
  const readRect = user.func("GetWindowRect", "int", ["uintptr_t", koffi.out(koffi.pointer(Rect))]);
  const readClient = user.func("GetClientRect", "int", ["uintptr_t", koffi.out(koffi.pointer(Rect))]);
  api.rect = (hwnd) => {
    const rect = {};
    if (!readRect(hwnd, rect)) throw new Error("GetWindowRect:" + api.lastError());
    return rect;
  };
  api.clientPoint = (hwnd, x, y) => {
    const point = { x, y };
    if (!toClient(hwnd, point)) throw new Error("ScreenToClient:" + api.lastError());
    return point;
  };
  api.clientRect = (hwnd) => {
    const rect = {};
    if (!readClient(hwnd, rect)) throw new Error("GetClientRect:" + api.lastError());
    return rect;
  };
  api.monitorRect = (hwnd) => {
    const info = { cbSize: koffi.sizeof(Monitor) }, monitor = monitorFrom(hwnd, 0);
    if (!monitor || !monitorInfo(monitor, info)) throw Error("Monitor bounds unavailable");
    return info.rcMonitor;
  };
  api.name = (hwnd) => {
    const buffer = Buffer.alloc(512);
    const length = api.className(hwnd, buffer, 256);
    return buffer.subarray(0, length * 2).toString("utf16le");
  };
  return api;
}

function windowHandle(buffer) {
  if (!Buffer.isBuffer(buffer) || ![4, 8].includes(buffer.length)) throw new Error("Invalid HWND buffer");
  const value = buffer.length === 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
  if (!value || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid HWND value");
  return Number(value);
}

function discoverDesktop(api) {
  const progman = api.find("Progman", null);
  if (!progman) throw new Error("Explorer desktop unavailable");
  const seen = new Set();
  for (let top = api.top(0); top && !seen.has(top); top = api.next(top, 2)) {
    seen.add(top);
    const icons = api.findChild(top, 0, "SHELLDLL_DefView", null);
    if (!icons) continue;
    const raised = top === progman && Boolean(api.getStyle(progman, -20) & 0x00200000);
    if (raised) return { parent: progman, insertAfter: icons, icons, kind: "raised-progman" };
    const worker = api.findChild(0, top, "WorkerW", null);
    if (worker && !api.findChild(worker, 0, "SHELLDLL_DefView", null)) {
      return { parent: worker, insertAfter: 0, icons, kind: "workerw" };
    }
  }
  throw new Error("Compatible wallpaper desktop layer unavailable");
}

function createDesktopAttachment(api = createDesktopNative()) {
  let attached = null;
  function detach() {
    if (!attached) return;
    const old = attached;
    if (!api.valid(old.hwnd)) { attached = null; return; }
    api.clearError(0);
    api.reparent(old.hwnd, old.parent);
    api.setStyle(old.hwnd, -16, old.style);
    api.setStyle(old.hwnd, -20, old.exStyle);
    // GetParent on a WS_CHILD window still reports the desktop after
    // SetParent(NULL). Restore WS_POPUP before comparing top-level ownership.
    if (api.parent(old.hwnd) !== old.parent) throw new Error("Restore desktop parent:" + api.lastError());
    attached = null;
  }
  function attach(hwnd) {
    if (attached) throw new Error("Wallpaper layer already attached");
    if (!api.valid(hwnd)) throw new Error("Wallpaper window unavailable");
    // Use the same physical monitor rectangle as the occlusion scan. A DIP round trip can enlarge it.
    const { left: x, top: y, right, bottom } = api.monitorRect(hwnd);
    const width = right - x, height = bottom - y;
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
      throw new Error("Invalid wallpaper screen bounds");
    }
    const progman = api.find("Progman", null);
    if (!progman) throw new Error("Explorer desktop unavailable");
    const result = [0];
    // Same desktop-layer request used by Lively's SetupDesktopLayer; this is
    // not a documented Windows API contract and must be verified on the host.
    if (!api.message(progman, 0x052c, 0x0d, 1, 2, 1000, result)) throw new Error("Prepare desktop layer:" + api.lastError());
    const target = discoverDesktop(api);
    const old = { hwnd, parent: api.parent(hwnd), style: api.getStyle(hwnd, -16), exStyle: api.getStyle(hwnd, -20) };
    attached = old;
    try {
      // Electron's frameless top-level HWND can retain caption/frame bits.
      // Remove the non-client frame when becoming a wallpaper child, otherwise
      // the outer rectangle fits the monitor while the rendered area shrinks.
      api.setStyle(hwnd, -16, ((old.style & ~0x80cf0000) | 0x40000000) >>> 0);
      api.setStyle(hwnd, -20, ((old.exStyle & ~0x00040000) | 0x080000a0 | (target.kind === "raised-progman" ? 0x00080000 : 0)) >>> 0);
      if (target.kind === "raised-progman" && !api.opaqueLayer(hwnd, 0, 255, 2)) {
        throw new Error("Prepare raised desktop alpha:" + api.lastError());
      }
      api.clearError(0);
      api.reparent(hwnd, target.parent);
      if (api.parent(hwnd) !== target.parent) throw new Error("Attach desktop parent:" + api.lastError());
      const point = api.clientPoint(target.parent, x, y);
      if (!api.position(hwnd, target.insertAfter, point.x, point.y, width, height, 0x0030)) {
        throw new Error("Position desktop layer:" + api.lastError());
      }
      return { ...target, bounds: api.rect(hwnd), physicalBounds: { x, y, width, height } };
    } catch (error) {
      try { detach(); } catch (restoreError) { throw new AggregateError([error, restoreError], "Wallpaper attach and restore failed"); }
      throw error;
    }
  }
  return { attach, detach, inspect: () => discoverDesktop(api), isAttached: () => Boolean(attached) };
}

module.exports = { createDesktopNative, createDesktopAttachment, createWindowFrameQueries, discoverDesktop, windowHandle };
