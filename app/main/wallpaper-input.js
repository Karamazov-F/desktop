"use strict";
const path = require("node:path");
const { deferUntilEditContextMenuCloses } = require("./edit-context-menu");
const CURSOR_TICK_MS = 33;
function createWallpaperInput({ electron = require("electron"), guard = require("./window-guard"), isQuitting = () => false } = {}) {
  let window = null, ready = false, requestedVisible = false;
  let configuration = null, cursorTimer = null, cursorSent = null, cursorEpoch = 0, stopOutside = null;
  let pointerAllowed = null, sampleCursor = null;
  function setEditor(open) {
    if (!open) { stopOutside?.(); stopOutside = null; return; }
    if (process.platform !== "win32" || !ready || !requestedVisible || stopOutside) return;
    const openedAt = Date.now();
    function checkOutside(menuDismissed) {
      if (stopOutside !== stopWatching) return;
      const { state } = require("./state");
      if (Date.now() - openedAt < 180 || state.voiceBusy && state.voiceSurface === "wallpaper") return;
      const box = state.wallpaperInputBounds;
      if (!box) return;
      const point = electron.screen.getCursorScreenPoint();
      if (point.x >= box.x && point.x < box.x + box.width && point.y >= box.y && point.y < box.y + box.height) return;
      if (menuDismissed && state.wallpaperPose?.bounds && configuration.config.size) {
        const [left, top, right, bottom] = state.wallpaperPose.bounds;
        const { width, height } = configuration.config.size;
        const viewport = configuration.display.bounds;
        const scale = Math.min(viewport.width / width, viewport.height / height);
        const x = (point.x - viewport.x - (viewport.width - width * scale) / 2) / scale;
        const y = (point.y - viewport.y - (viewport.height - height * scale) / 2) / scale;
        if (x >= left && x < right && y >= top && y < bottom) return;
      }
      setEditor(false);
      send("wallpaper-input-outside");
    }
    const stopWatching = require("./pointer-watch").watchPresses(() => {
      if (!deferUntilEditContextMenuCloses(window, () => checkOutside(true))) checkOutside(false);
    });
    stopOutside = stopWatching;
  }
  function stopCursor() {
    clearInterval(cursorTimer); cursorTimer = null; cursorSent = null; sampleCursor = null; cursorEpoch++; setEditor(false);
  }
  function inWorkArea(cursor, bounds) {
    return cursor.x >= bounds.x && cursor.y >= bounds.y &&
      cursor.x < bounds.x + bounds.width && cursor.y < bounds.y + bounds.height;
  }
  function startCursor() {
    if (cursorTimer !== null || !window || window.isDestroyed() || !ready || !requestedVisible || !window.isVisible()) return;
    const created = window, ticket = cursorEpoch;
    // Enable forwarded moves only for a visible, loaded page.
    created.setIgnoreMouseEvents(true, { forward: true });
    const sample = (forceBlocked = false, location) => {
      if (ticket !== cursorEpoch || window !== created) return;
      if (created.isDestroyed() || !ready || !requestedVisible || !created.isVisible()) { stopCursor(); return; }
      const cursor = location?.cursor ?? electron.screen.getCursorScreenPoint();
      const origin = location?.bounds ?? created.getBounds();
      // Both APIs use DIP, including fractional DPI and negative display origins.
      const point = { x: cursor.x - origin.x, y: cursor.y - origin.y, cursorEpoch: ticket };
      const previous = cursorSent;
      const stationary = previous?.x === point.x && previous?.y === point.y;
      const outside = !inWorkArea(cursor, origin);
      if (stationary && previous.outside === outside && previous.policy === pointerAllowed && !forceBlocked) return;
      // Leaving the work area starts the ordinary hover grace period.
      // Only an obstruction or a failed hit check cancels hover immediately.
      const blocked = !outside && (forceBlocked || Boolean(pointerAllowed && !pointerAllowed(cursor)));
      cursorSent = { ...point, outside, blocked, policy: pointerAllowed };
      if ((stationary && previous.outside === outside && previous.blocked === blocked) ||
          (blocked && previous?.blocked) || (outside && previous?.outside)) return;
      if (blocked) {
        created.setIgnoreMouseEvents(true, { forward: true });
        point.blocked = true;
      }
      if (outside) point.outside = true;
      created.webContents.send("wallpaper-input-cursor", point);
    };
    sampleCursor = sample;
    sample(); // Resync a stationary cursor after show/reload, before the first tick.
    cursorTimer = setInterval(sample, CURSOR_TICK_MS); cursorTimer.unref?.();
  }
  function cancelVoice() {
    const { state } = require("./state");
    if (state.voiceSurface === "wallpaper" && state.voiceBusy) require("./voice").cancelVoice(state.voiceSession);
  }
  function releaseEditor() {
    require("./autonomy").notifyBusy("wallpaper-editor", false);
    const wallpaper = require("./state").state.wallpaperWindow;
    const epoch = require("./pet-space-runtime").getActive()?.space?.snapshot()?.epoch;
    if (wallpaper && !wallpaper.isDestroyed() && !wallpaper.webContents.isDestroyed() && Number.isSafeInteger(epoch))
      wallpaper.webContents.send("wallpaper-dialogue-bounds", { epoch, rects: [] });
  }
  function stop() { stopCursor(); cancelVoice(); releaseEditor(); const previous = window; window = null; ready = false; requestedVisible = false; if (previous && !previous.isDestroyed()) previous.destroy(); }
  function configure(display, config) {
    const origin = window.getBounds();
    window.webContents.send("wallpaper-input-config", { ...config,
      bottomInset: 0, viewport: { width: display.bounds.width, height: display.bounds.height,
        x: display.bounds.x - origin.x, y: display.bounds.y - origin.y } });
  }
  function resetPayload(visible) {
    const roleId = configuration?.config.roleId;
    const draftOwner = visible && roleId ? { roleId, version: require("../lib/agent").sessionVersion(roleId) } : null;
    return { visible, cursorEpoch, epoch: require("./pet-space-runtime").getActive()?.space?.snapshot().epoch, draftOwner };
  }
  async function start(display, config) {
    if (window && !window.isDestroyed() && ready) {
      setVisible(false); configuration = { display, config }; window.setBounds(display.workArea); configure(display, config); return;
    }
    stop();
    configuration = { display, config };
    const created = new electron.BrowserWindow({ ...display.workArea, frame: false, transparent: true,
      show: false, skipTaskbar: true, hasShadow: false, thickFrame: false, roundedCorners: false,
      resizable: false, movable: false, autoHideMenuBar: true, webPreferences: guard.browserWebPreferences() });
    window = created;
    created.on("close", event => {
      if (window !== created || isQuitting()) return;
      event.preventDefault();
      setVisible(false);
    });
    created.on("closed", () => {
      const { state } = require("./state");
      if (state.wallpaperInputWindow === created) state.wallpaperInputWindow = null;
      if (window === created) { stopCursor(); cancelVoice(); releaseEditor(); window = null; ready = false; requestedVisible = false; }
    });
    created.on("blur", () => {
      if (window === created) cursorSent = null;
    });
    created.on("hide", () => {
      if (window !== created || created.isVisible()) return;
      requestedVisible = false;
      stopCursor(); cancelVoice(); releaseEditor();
      require("./state").state.wallpaperInputBounds = null;
      created.setIgnoreMouseEvents(true, { forward: false });
      if (ready) send("wallpaper-input-reset", { visible: false, cursorEpoch });
    });
    created.on("show", () => { if (window === created) startCursor(); });
    const suspendPage = () => {
      if (window !== created) return;
      ready = false; stopCursor(); cancelVoice(); releaseEditor();
      require("./state").state.wallpaperInputBounds = null;
      if (!created.isDestroyed()) created.setIgnoreMouseEvents(true, { forward: false });
    };
    created.webContents.on("did-start-loading", suspendPage);
    created.webContents.on("render-process-gone", suspendPage);
    created.webContents.on("destroyed", suspendPage);
    created.webContents.on("did-finish-load", () => {
      if (window !== created || created.isDestroyed()) return;
      configure(configuration.display, configuration.config); ready = true;
      send("wallpaper-input-reset", resetPayload(requestedVisible));
      replayBody();
      if (requestedVisible) { created.showInactive(); startCursor(); }
      else if (created.isVisible()) created.hide();
    });
    guard.hardenWindow(created);
    // On Windows passthrough adds WS_EX_LAYERED without initializing alpha.
    // Initialize it before first show; CSS transparent pixels remain transparent.
    if (process.platform === "win32") created.setOpacity(1);
    created.setIgnoreMouseEvents(true, { forward: false });
    try {
      await created.loadFile(path.join(__dirname, "../renderer/wallpaper-input.html"));
    } catch (error) { if (window === created) stop(); throw error; }
  }
  function send(channel, payload) { if (window && !window.isDestroyed()) window.webContents.send(channel, payload); }
  // After a reset the page knows nothing of the body: tell it the pose and the expression slot again.
  function replayBody() {
    const { wallpaperPose, wallpaperExpressionSlot } = require("./state").state;
    if (wallpaperPose) send("wallpaper-pose", wallpaperPose);
    if (wallpaperExpressionSlot && window && !window.isDestroyed()) send("wallpaper-expression-slot", expressionSlotFor(wallpaperExpressionSlot, window.getBounds()));
  }
  function setVisible(visible, allowPointer = null) {
    if (!visible) require("./state").state.wallpaperInputBounds = null;
    requestedVisible = Boolean(visible);
    pointerAllowed = allowPointer;
    if (!visible) stopCursor();
    if (!window || window.isDestroyed()) return;
    if (!visible) { if (window.isVisible()) window.hide(); return; }
    if (!ready) return;
    if (!window.isVisible()) {
      send("wallpaper-input-reset", resetPayload(true));
      replayBody();
      window.showInactive();
    }
    startCursor();
  }
  function setPassthrough(pass) {
    if (!window || window.isDestroyed()) return;
    if (!pass) {
      if (!ready || !requestedVisible || !window.isVisible()) return;
      // Recheck at the transition to interactive: the pointer or a foreign
      // capture may have changed since the renderer's last cursor sample.
      const cursor = electron.screen.getCursorScreenPoint(), bounds = window.getBounds();
      const outside = !inWorkArea(cursor, bounds);
      if (outside || (pointerAllowed && !pointerAllowed(cursor, true))) {
        if (outside) window.setIgnoreMouseEvents(true, { forward: true });
        sampleCursor?.(!outside, { cursor, bounds });
        return;
      }
    }
    window.setIgnoreMouseEvents(pass, { forward: ready && requestedVisible && window.isVisible() });
  }
  return { start, stop, setVisible, setPassthrough, setEditor, send, getWindow: () => window };
}
/** The stored slot (screen coordinates) in the input page's own coordinates. */
function expressionSlotFor(stored, bounds) {
  const rect = stored?.rect;
  return { epoch: stored?.epoch ?? null, rect: rect && bounds
    ? { x: rect.x - bounds.x, y: rect.y - bounds.y, width: rect.width, height: rect.height } : null };
}
module.exports = { createWallpaperInput, expressionSlotFor };
