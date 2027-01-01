"use strict";

function selectScreenSource(sources, displayId, getDisplayCount) {
  const targetId = String(displayId ?? "");
  const match = targetId && sources.find(source => String(source.display_id) === targetId);
  return match || (sources.length === 1 && getDisplayCount?.() === 1 ? sources[0] : undefined);
}

// Single in-flight snapshot, never a cross-turn image cache. Each caller keeps
// its own cancellation/permission checks; this service does not send any image.
function createScreenGrabber({ getDisplay, getDisplayCount, getWindow, getSources, captureFrame, platform = process.platform }) {
  let pending = null;
  function active(signal) {
    if (signal?.aborted) throw Object.assign(new Error("capture cancelled"), { name: "AbortError" });
  }
  async function grab() {
    const display = getDisplay();
    const scale = Math.min(1, 1280 / display.size.width, 720 / display.size.height);
    const win = getWindow();
    let protectedWindow = false;
    try {
      // Windows 10 2004+ excludes this app surface without hide/show, which
      // otherwise flashes and can suspend the reply's renderer timers.
      if (platform === "win32" && win && !win.isDestroyed() && win.setContentProtection) {
        try { win.setContentProtection(true); protectedWindow = true; } catch (_) {}
      }
      const thumbnailSize = { width: Math.max(1, Math.round(display.size.width * scale)),
        height: Math.max(1, Math.round(display.size.height * scale)) };
      if (captureFrame) return await captureFrame({ displayId: String(display.id), thumbnailSize });
      const sources = await getSources({ types: ["screen"], fetchWindowIcons: false, thumbnailSize });
      const match = selectScreenSource(sources, display.id, getDisplayCount);
      if (!match || match.thumbnail.isEmpty?.()) throw new Error("no screen source");
      return match.thumbnail.toJPEG(70);
    } finally {
      if (protectedWindow && !win.isDestroyed()) {
        try { win.setContentProtection(false); } catch (_) {}
      }
    }
  }
  return async function capture({ signal } = {}) {
    active(signal);
    if (!pending) {
      const job = grab();
      pending = job;
      // Clear on success and failure without creating an unhandled rejected promise.
      job.then(() => { if (pending === job) pending = null; }, () => { if (pending === job) pending = null; });
    }
    const frame = await pending;
    active(signal);
    return frame;
  };
}

module.exports = { createScreenGrabber, selectScreenSource };
