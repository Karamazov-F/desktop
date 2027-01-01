"use strict";

const { checkWindowPerch, bindWindowPerch, validRect } = require("../lib/window-perch");
const { createWindowFrameQueries, windowHandle } = require("../lib/wallpaper-win32");

// An HWND property identifies our own transparent canvas even when the other
// edition owns it and its mouse lease has temporarily removed passthrough.
const STAGE_PROP = "Covekin.TransparentStage.v1";
function markStage(win, koffi) {
  if (typeof win.hookWindowMessage !== "function") return;
  try {
    const hwnd = windowHandle(win.getNativeWindowHandle());
    const user = (koffi || require("koffi")).load("user32.dll");
    const remove = user.func("uintptr_t __stdcall RemovePropW(uintptr_t, str16)");
    const set = user.func("int __stdcall SetPropW(uintptr_t, str16, uintptr_t)");
    win.hookWindowMessage(2, () => remove(hwnd, STAGE_PROP)); // WM_DESTROY
    set(hwnd, STAGE_PROP, 1);
  } catch { /* Unmarked windows remain blockers. */ }
}

const GA_ROOT = 2;
const PERCH_POLL_MS = 100;
const SHELL_CLASSES = ["Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"];
const fail = (reason) => ({ ok: false, reason });

function isHandle(value) {
  if (typeof value === "bigint") return value > 0n && value <= (process.arch === "ia32" ? 0xffffffffn : 0xffffffffffffffffn);
  return Number.isSafeInteger(value) && value > 0 && (process.arch !== "ia32" || value <= 0xffffffff);
}

function sameHandle(a, b) {
  return isHandle(a) && isHandle(b) && BigInt(a) === BigInt(b);
}

function createNativeWindowQueries(koffi) {
  if (!koffi) {
    if (process.platform !== "win32") throw new Error("Windows desktop required");
    koffi = require("koffi");
  }
  const user = koffi.load("user32.dll");
  const { readFrame, readIdentity, readCloaked } = createWindowFrameQueries(koffi, user);
  const foreground = user.func("uintptr_t __stdcall GetForegroundWindow()");
  const isWindow = user.func("int __stdcall IsWindow(uintptr_t)");
  const root = user.func("uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)");
  const visible = user.func("int __stdcall IsWindowVisible(uintptr_t)");
  const minimized = user.func("int __stdcall IsIconic(uintptr_t)");
  const zoomed = user.func("int __stdcall IsZoomed(uintptr_t)");
  const desktop = user.func("uintptr_t __stdcall GetDesktopWindow()");
  const shell = user.func("uintptr_t __stdcall GetShellWindow()");
  const findShell = user.func("uintptr_t __stdcall FindWindowExW(uintptr_t, uintptr_t, str16, str16)");

  function shellHandles() {
    const handles = new Set([BigInt(desktop()), BigInt(shell())]);
    // Match only known shell classes. A null title skips title matching.
    for (const name of SHELL_CLASSES) {
      let after = 0, count = 0;
      while ((after = findShell(0, after, name, null))) {
        if (++count > 512) throw new Error("Too many shell windows");
        handles.add(BigInt(after));
      }
    }
    return handles;
  }

  function readState(hwnd, shells = shellHandles()) {
    const rootHandle = root(hwnd, GA_ROOT);
    return {
      topLevel: rootHandle ? sameHandle(hwnd, rootHandle) : null,
      shell: shells.has(BigInt(hwnd)),
      visible: Boolean(visible(hwnd)), minimized: Boolean(minimized(hwnd)), zoomed: Boolean(zoomed(hwnd)),
      cloaked: readCloaked(hwnd),
    };
  }

  // Bind lazily so ordinary foreground checks never enumerate other windows.
  let top, next, style, prop;
  function* stack() {
    top ??= user.func("uintptr_t __stdcall GetTopWindow(uintptr_t)");
    next ??= user.func("uintptr_t __stdcall GetWindow(uintptr_t, uint32_t)");
    for (let hwnd = top(0); hwnd; hwnd = next(hwnd, 2)) yield hwnd;
  }
  function tool(hwnd) {
    style ??= user.func("int32_t __stdcall GetWindowLongW(uintptr_t, int)");
    return Boolean(style(hwnd, -20) & 0x08000080); // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
  }
  function markedStage(hwnd) {
    prop ??= user.func("uintptr_t __stdcall GetPropW(uintptr_t, str16)");
    return Number(prop(hwnd, STAGE_PROP)) === 1;
  }
  return { foreground, isWindow, readIdentity, readState, readFrame, stack, tool, shellHandles, markedStage,
    shown: hwnd => Boolean(visible(hwnd)) && !minimized(hwnd) };
}

function sameOwner(a, b) {
  return a && b && a.pid === b.pid && a.tid === b.tid;
}

// Subtract higher windows in physical coordinates. Keep the real frame for
// the caption buttons and translation; clipping never creates a new sill.
function exposedSegments(frame, bounds, blockers) {
  let left = Math.max(frame.left, bounds.left);
  const right = Math.min(frame.right, bounds.right);
  const visible = [];
  for (const other of blockers.filter(b => b.top <= frame.top && b.bottom > frame.top)
      .sort((a, b) => a.left - b.left)) {
    if (left >= right || other.left >= right) break;
    if (left < other.left) visible.push({ left, right: other.left });
    left = Math.max(left, other.right);
  }
  if (left < right) visible.push({ left, right });
  return visible;
}

function createWindowPerchObserver({ win32, koffi, getWorkspace = () => null, ownPid = process.pid, timers = globalThis } = {}) {
  // Numeric owner IDs stay private. The token's lifetime is tied to its
  // snapshot/binding, so foreground changes cannot grow a history of HWNDs.
  const identities = new WeakMap();
  let native = win32;
  const queries = () => native ??= createNativeWindowQueries(koffi);

  function recheck(hwnd, expectedIdentity, manual) {
    if (!isHandle(hwnd)) return fail("no-window");
    try {
      const api = queries();
      if (!api.isWindow(hwnd)) return fail("closed");
      const owner = api.readIdentity(hwnd);
      if (!owner) return fail("read-failed");
      if (expectedIdentity !== undefined) {
        const expected = identities.get(expectedIdentity);
        if (!expected || !sameHandle(hwnd, expected.hwnd) || !sameOwner(expected.owner, owner)) {
          return fail("identity-changed");
        }
      }
      const ownProcess = owner.pid === ownPid;
      const { topLevel, visible, shell, minimized, zoomed, cloaked } = api.readState(hwnd, manual?.shells);
      const eligibleState = topLevel === true && visible === true && !ownProcess
        && shell === false && minimized === false && zoomed === false && cloaked === false;
      const workspace = ownProcess && sameHandle(hwnd, manual?.main);
      const blocker = manual && (!ownProcess || workspace) && visible && !minimized && !cloaked && !shell;
      const frame = eligibleState || blocker ? api.readFrame(hwnd) : null;
      if (!api.isWindow(hwnd)) return fail("closed");
      const latest = api.readIdentity(hwnd);
      if (!latest) return fail("read-failed");
      if (!sameOwner(owner, latest)) return fail("identity-changed");
      const identity = expectedIdentity ?? Object.freeze({});
      if (expectedIdentity === undefined) identities.set(identity, { hwnd, owner });
      return { ok: true, hwnd, identity, topLevel, visible, shell, minimized, zoomed, cloaked, ownProcess, frame,
        ...(manual && { manual: true, workspace }) };
    } catch {
      return fail("read-failed");
    }
  }

  // A single stack walk for all candidates. Once bound, stop at that HWND and never
  // retarget to a different window, even when its owner or the z-order changes.
  function scanDrop(stage, binding, footX, follow = false, originals) {
    try {
      const api = queries(), seen = new Set(), blockers = [];
      const workspace = getWorkspace();
      const main = workspace && !workspace.isDestroyed() && workspace.isVisible()
        ? windowHandle(workspace.getNativeWindowHandle()) : null;
      const candidates = [], shells = api.shellHandles?.();
      for (const hwnd of api.stack()) {
        const key = BigInt(hwnd);
        if (seen.has(key) || seen.size >= 4096) {
          if (binding) return fail("read-failed");
          break;
        }
        seen.add(key);
        const target = binding && sameHandle(hwnd, binding.hwnd);
        if (!api.shown(hwnd)) {
          if (target) return fail("no-window");
          continue;
        }
        const snapshot = recheck(hwnd, target ? binding.identity : undefined, { main, shells });
        if (!snapshot.ok) {
          if (binding) return target ? snapshot : fail("read-failed");
          break;
        }
        const { frame, ownProcess, workspace, cloaked, minimized, visible } = snapshot;
        if ((ownProcess && !workspace) || api.markedStage?.(hwnd) || cloaked || minimized || !visible || snapshot.shell) {
          if (target) return fail("no-window");
          continue;
        }
        // A visible helper HWND can have an empty DWM frame. It neither
        // covers another edge nor supports a pet. Unknown geometry still blocks.
        if (!target && cloaked === false && frame && (frame.left === frame.right || frame.top === frame.bottom) &&
            frame.left <= frame.right && frame.top <= frame.bottom &&
            [frame.left, frame.top, frame.right, frame.bottom].every(Number.isInteger)) continue;
        if (!validRect(frame) || cloaked !== false) {
          if (binding) return fail("read-failed");
          break;
        }
        if ((target || !binding) && !api.tool(hwnd)) {
          const pieces = exposedSegments(frame, stage.screenBounds, blockers);
          if (target) {
            const old = binding.physicalFrame;
            const translate = follow && frame.right - old.right === frame.left - old.left &&
              frame.bottom - old.bottom === frame.top - old.top;
            const x = stage.originPx.x + footX * stage.scaleFactor + (translate ? frame.left - old.left : 0);
            return { ...snapshot, support: pieces.find(s => x >= s.left && x <= s.right) };
          }
          // Keep the initial identities even when the upper window hides this
          // entire edge. It can become exposed before the feet reach it.
          if (originals) {
            const [support] = exposedSegments(frame, stage.screenBounds, []);
            if (support && bindWindowPerch({ ...snapshot, support }, stage).ok) originals.set(key, snapshot);
          }
          for (const support of pieces) {
            const next = bindWindowPerch({ ...snapshot, support }, stage);
            if (next.ok) candidates.push(next);
          }
        }
        if (target) return fail("no-window");
        blockers.push(frame);
      }
      if (binding) return api.isWindow(binding.hwnd) ? fail("no-window") : fail("closed");
      return candidates.sort((a, b) => a.range.y - b.range.y);
    } catch {
      return fail("read-failed");
    }
  }

  function dropCandidates(stage, originals) {
    if (!stage?.alwaysOnTop) return [];
    const rows = scanDrop(stage, null, null, false, originals);
    return Array.isArray(rows) ? rows : [];
  }

  // Only the exposure of a stationary original window can change in flight.
  // Never reuse slots: a renderer receipt can race the next stack sample.
  function refreshDrop(candidates, originals, stage) {
    const latest = dropCandidates(stage).filter(edge => {
      const initial = originals.get(BigInt(edge.hwnd));
      return initial && sameOwner(identities.get(initial.identity)?.owner, identities.get(edge.identity)?.owner)
        && ["left", "right", "top", "bottom"].every(k => initial.frame[k] === edge.physicalFrame[k]);
    });
    const removed = [];
    for (const [slot, edge] of candidates.entries()) {
      if (!edge) continue;
      const index = latest.findIndex(next => sameHandle(next.hwnd, edge.hwnd) &&
        ["left", "right", "top", "bottom", "supportLeft", "supportRight"].every(k => edge.frame[k] === next.frame[k]));
      if (index >= 0) latest.splice(index, 1);
      else { candidates[slot] = null; removed.push(slot); }
    }
    const added = latest.map(edge => ({ slot: candidates.push(edge) - 1, frame: edge.frame }));
    return { removed, added };
  }

  function foregroundSnapshot() {
    try {
      return recheck(queries().foreground());
    } catch {
      return fail("read-failed");
    }
  }

  // Start only while approaching or standing on the bound perch. The caller
  // owns the returned cancellation function and supplies the latest foot X
  // (the intended landing X during entry) and stage on every sample.
  function watchPerch(binding, readPlacement, onDrop, onUpdate, trackMotion = false) {
    let current = binding;
    let active = true, timer, interval, still = 0;
    function poll(ms) {
      if (!active || ms === interval) return;
      if (timer !== undefined) timers.clearInterval(timer);
      interval = ms;
      timer = timers.setInterval(sample, ms);
    }
    function sample() {
      if (!active) return;
      let result;
      try {
        const { stage, footX, follow } = readPlacement();
        const snapshot = !stage?.alwaysOnTop ? null : current.manual
          ? scanDrop(stage, current, footX, follow) : recheck(current.hwnd, current.identity);
        result = checkWindowPerch(current, snapshot, stage, footX, follow);
      } catch {
        result = { drop: true, reason: "read-failed" };
      }
      if (result.drop) {
        stop();
        onDrop(result);
      } else {
        const changed = ["left", "top", "right", "bottom", "supportLeft", "supportRight"].some(edge => current.frame[edge] !== result.frame[edge]);
        current = { ...current, frame: result.frame, physicalFrame: result.physicalFrame };
        if (changed) onUpdate?.(current, result.translatedX);
        // Follow an active drag at most once per display frame. Idle windows
        // need no continuous high-rate polling or position messages.
        if (trackMotion) {
          if (changed) { still = 0; poll(16); }
          else if (interval === 16 && ++still >= 10) poll(50);
        }
      }
    }
    poll(trackMotion ? 50 : PERCH_POLL_MS);
    function stop() {
      if (!active) return;
      active = false;
      timers.clearInterval(timer);
    }
    return stop;
  }

  return { foregroundSnapshot, recheck, watchPerch, dropCandidates, refreshDrop };
}

module.exports = { createWindowPerchObserver, PERCH_POLL_MS, markStage };
