"use strict";

/**
 * Keeps button-downs reaching the page of a window that must not take focus.
 *
 * Windows asks the HWND under the cursor WM_MOUSEACTIVATE before a button-down.
 * Chromium's top-level window answers MA_NOACTIVATEANDEAT when it cannot be
 * activated (focusable: false), which throws the button-down away; the matching
 * button-up still arrives, so the right-click menu keeps working while a left
 * press never does. Its input child answers MA_NOACTIVATE, which keeps the
 * press and still takes no focus.
 *
 * win.hide() hides that child. With backgroundThrottling: false the renderer
 * host never counts as hidden, so the next show does not bring the child back,
 * and every press lands on the top-level window from then on. There is no
 * Electron API for this, so the child is shown again here. SW_SHOWNA does not
 * activate anything and does nothing to a child that is already shown.
 */
const INPUT_CHILD_CLASS = "Chrome_RenderWidgetHostHWND";
const SW_SHOWNA = 8;

function bindUser32(koffi = require("koffi")) {
  const user32 = koffi.load("user32.dll");
  return {
    findChild: user32.func("uintptr_t __stdcall FindWindowExW(uintptr_t, uintptr_t, str16, str16)"),
    showWindow: user32.func("int __stdcall ShowWindow(uintptr_t, int)"),
  };
}

function createInputChildRestorer({ bind = bindUser32, warn = console.warn, platform = process.platform } = {}) {
  let native = null, bindFailed = false, warned = false;
  const warnOnce = (...args) => { if (!warned) { warned = true; warn(...args); } };

  function prepare() {
    if (platform !== "win32" || native || bindFailed) return native;
    try { native = bind(); }
    catch (error) { bindFailed = true; warnOnce("stage input child: user32 unavailable, presses may not reach the page", error); }
    return native;
  }

  /** Called on the transition to holding the mouse, not on any per-frame path. */
  function restore(win) {
    if (platform !== "win32" || typeof win?.getNativeWindowHandle !== "function" || !prepare()) return false;
    try {
      const buffer = win.getNativeWindowHandle();
      const handle = buffer.length === 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
      const child = native.findChild(handle, 0, INPUT_CHILD_CLASS, null);
      if (!child) { warnOnce("stage input child: not found, presses may not reach the page"); return false; }
      native.showWindow(child, SW_SHOWNA);
      return true;
    } catch (error) {
      warnOnce("stage input child: restore failed, presses may not reach the page", error);
      return false;
    }
  }

  return { prepare, restore };
}

module.exports = { createInputChildRestorer, INPUT_CHILD_CLASS, SW_SHOWNA };
