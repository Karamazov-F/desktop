"use strict";

// Electron's Windows setPosition round-trips the existing size through DIP.
// At fractional DPI that can grow a transparent window on every move. NOSIZE
// preserves the native rectangle rather than repeatedly rounding its size.
// https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowpos
const MOVE_ONLY = 0x0001 | 0x0004 | 0x0010 | 0x0200; // NOSIZE, NOZORDER, NOACTIVATE, NOOWNERZORDER
const STACK_ONLY = 0x0001 | 0x0002 | 0x0010 | 0x0200; // NOSIZE, NOMOVE, NOACTIVATE, NOOWNERZORDER
let user32, position, defer;
const library = () => user32 ??= require("koffi").load("user32.dll");
const setWindowPos = () => position ??= library()
  .func("int __stdcall SetWindowPos(uintptr_t, uintptr_t, int, int, int, int, uint32_t)");
const nativeWindow = (win, screen) => process.platform === "win32" && win.getNativeWindowHandle && screen.dipToScreenPoint;
function nativeHandle(win) {
  const buffer = win.getNativeWindowHandle();
  return buffer.length === 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
}
function movePetNative(win, x, y, screen, display) {
  if (!nativeWindow(win, screen)) {
    win.setPosition(x, y); return;
  }
  const point = positionPixels(x, y, screen, display);
  if (!setWindowPos()(nativeHandle(win), 0, point.x, point.y, 0, 0, MOVE_ONLY)) throw new Error("Unable to move companion window");
}

function placePetWindowBehind(win, above) {
  if (process.platform === "win32" && win.getNativeWindowHandle && above.getNativeWindowHandle &&
      setWindowPos()(nativeHandle(win), nativeHandle(above), 0, 0, 0, 0, STACK_ONLY)) return;
  above.moveTop();
}

function movePetNativeBatch(moves, screen) {
  if (moves.length > 1 && moves.every(({ win }) => nativeWindow(win, screen))) {
    // Top-level companion windows share a parent. Apply their positions in
    // one Win32 refresh cycle, retaining each window's physical dimensions.
    defer ??= {
      begin: library().func("uintptr_t __stdcall BeginDeferWindowPos(int)"),
      add: library().func("uintptr_t __stdcall DeferWindowPos(uintptr_t, uintptr_t, uintptr_t, int, int, int, int, uint32_t)"),
      end: library().func("int __stdcall EndDeferWindowPos(uintptr_t)"),
    };
    let batch = defer.begin(moves.length);
    for (const { win, x, y, display } of moves) {
      if (!batch) break;
      const point = positionPixels(x, y, screen, display);
      batch = defer.add(batch, nativeHandle(win), 0, point.x, point.y, 0, 0, MOVE_ONLY);
    }
    if (batch && defer.end(batch)) return;
  }
  for (const { win, x, y, display } of moves) movePetNative(win, x, y, screen, display);
}

function positionPixels(x, y, screen, display) {
  if (!display?.bounds || !Number.isFinite(display.scaleFactor)) return screen.dipToScreenPoint({x, y});
  // The transparent window origin can lie outside the monitor while the dog
  // remains on it. Convert using that monitor's interior reference, rather
  // than selecting a different DPI from the offscreen padding's origin.
  const reference = { x: Math.round(display.bounds.x + display.bounds.width / 2), y: Math.round(display.bounds.y + display.bounds.height / 2) };
  const physical = screen.dipToScreenPoint(reference);
  return { x: Math.round(physical.x + (x - reference.x) * display.scaleFactor), y: Math.round(physical.y + (y - reference.y) * display.scaleFactor) };
}
module.exports = { movePetNative, movePetNativeBatch, placePetWindowBehind, positionPixels, MOVE_ONLY };
