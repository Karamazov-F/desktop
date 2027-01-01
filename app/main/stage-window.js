"use strict";

/**
 * Stage window: one transparent window over the primary work area. The pet is
 * drawn and moved inside its canvas; the window itself never moves. Clicks go
 * through to the desktop except while the page holds a mouse lease (cursor over
 * the pet).
 *
 * The stage is the sole desktop pet host (docs/specs/pet-life-p0.md).
 */
const { BrowserWindow, screen, powerMonitor } = require("electron");
const { pathToFileURL } = require("node:url");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { state, appFile, loadSettings, currentPack } = require("./state");
const { coversCursor } = require("./control-presenter");
const { createStageLease } = require("../lib/stage-lease");
const { createInputChildRestorer } = require("../lib/stage-input-child");

const LEASE_TICK_MS = 500;
const CURSOR_TICK_MS = 33; // ~30 Hz: bounded hover latency without polling at display/USB rates.
let lease = null;
let dialogueLease = null;
let leaseTimer = null;
let metricsBound = false;
let handleStagePetPress = null;
const inputChild = createInputChildRestorer();

function stageBounds() {
  const settings = loadSettings();
  const target = settings.wallpaperEnabled && settings.wallpaperDisplayId && currentPack?.()?.wallpaper
    ? screen.getAllDisplays().find(display => String(display.id) === settings.wallpaperDisplayId) : null;
  const { x, y, width, height } = (target || screen.getPrimaryDisplay()).workArea;
  return { x, y, width, height };
}

function liveStage() {
  const win = state.stageWindow;
  return win && !win.isDestroyed() ? win : null;
}

/** Follows work-area changes (taskbar moved, resolution or scale changed). */
function fitStage() {
  const win = liveStage();
  if (!win) return;
  const next = stageBounds();
  const now = win.getBounds();
  if (now.x === next.x && now.y === next.y && now.width === next.width && now.height === next.height) return;
  invalidateLayout(win);
  win.setBounds(next);
  const runtime = require("./pet-space-runtime").getActive();
  runtime?.nest?.refresh();
  runtime?.food?.stageResized(win.getBounds());
}

function createStageWindow({ watchContents, externalCover, watchPrimaryMouseRelease = require("./pointer-watch").watchPrimaryMouseRelease } = {}) {
  const existing = liveStage();
  if (existing) return existing;
  const settings = loadSettings();
  const win = new BrowserWindow({
    ...stageBounds(),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    // Same window type as the old pet window: stays out of Alt+Tab and keeps
    // painting while another application has focus.
    type: "toolbar",
    alwaysOnTop: settings.alwaysOnTop,
    show: false,
    webPreferences: { ...browserWebPreferences(), backgroundThrottling: false },
  });
  state.stageWindow = win;
  hardenWindow(win);
  // Initialize the Windows layered window before enabling mouse passthrough.
  // The wallpaper input overlay needs the same initialization.
  if (process.platform === "win32") {
    win.setOpacity(1);
    require("./window-perch-observer").markStage(win);
  }
  inputChild.prepare(); // Bind now rather than on the first hover.
  if (settings.alwaysOnTop) win.setAlwaysOnTop(true, "screen-saver");

  let own, dialogue, lastHold = false;
  let cursorTimer = null, cursorSent = null, rendererReady = false;
  let petPress = null;
  const cancelPetPress = (notify = false) => {
    const current = petPress;
    petPress = null;
    current?.stop?.();
    if (notify && current && rendererReady && !win.isDestroyed()) win.webContents.send("stage-pet-press-lost", current.serial);
  };
  const onPress = (serial, type) => {
    if (type === null) {
      if (petPress?.serial === serial) cancelPetPress();
      return;
    }
    if (!rendererReady || !win.isVisible() || (petPress && serial <= petPress.serial)) return;
    cancelPetPress();
    const current = petPress = { serial, stop: null };
    if (type === "mouse") {
      // DOM capture handles normal releases. This independent check also runs
      // when the unfocusable stage never gets blur or its renderer is stalled.
      current.stop = watchPrimaryMouseRelease(() => {
        if (petPress === current) cancelPetPress(true);
      }, () => {}); // If unavailable, the DOM and host lifecycle still own cancellation.
    }
  };
  handleStagePetPress = onPress;
  const cancelInterruptedPress = () => cancelPetPress(true);
  win.on("blur", cancelInterruptedPress);
  powerMonitor?.on("lock-screen", cancelInterruptedPress);
  powerMonitor?.on("suspend", cancelInterruptedPress);
  // Whatever hid the stage since the last hold, a press must find the input child shown.
  const settleMouse = () => {
    if (win.isDestroyed()) return;
    const hold = Boolean(own?.held || dialogue?.held);
    if (hold) inputChild.restore(win);
    win.setIgnoreMouseEvents(!hold, { forward: win.isVisible() });
    // Releasing hover can emit a synthetic mouseout even when the physical cursor
    // stood still; clearing cursorSent lets the next sampler tick restore pointer.
    if (lastHold && !hold) cursorSent = null;
    lastHold = hold;
  };
  own = createStageLease({ apply: settleMouse });
  dialogue = createStageLease({ apply: settleMouse });
  lease = own;
  dialogueLease = dialogue;
  own.release();
  clearInterval(leaseTimer);
  leaseTimer = setInterval(() => { if (lease === own) { own.tick(); dialogue.tick(); } }, LEASE_TICK_MS);
  leaseTimer.unref?.();
  // Forwarded mousemove is not delivered reliably while the stage is click-through.
  // This sampler belongs to this window/lease, not to a held mouse verdict.
  const stopCursor = () => {
    clearInterval(cursorTimer);
    cursorTimer = null;
    cursorSent = null;
  };
  const { product, isMochi } = require("../lib/independent");
  const fishing = isMochi(product) && product.roleId === "cat-niangao";
  const coveredByOtherApp = externalCover ?? require("../lib/cursor-hit").createExternalCover(win, screen);
  const sampleCursor = () => {
    if (lease !== own || win.isDestroyed() || !win.isVisible() || !rendererReady) { stopCursor(); return; }
    const cursor = screen.getCursorScreenPoint(), origin = win.getBounds();
    // Both APIs return DIP; the frameless stage's CSS origin is the window origin.
    // Do not multiply or divide by the display scale factor (including fractional DPI).
    const point = { x: cursor.x - origin.x, y: cursor.y - origin.y };
    if (fishing) {
      const busy = require("./autonomy").getActiveController()?.scheduler?.hasInFlight?.();
      point.fishing = busy ? null : require("./pet-space-runtime").getActive()?.tree?.fishingLevel?.() ?? null;
    }
    if (coversCursor(state.petMenuWindow, cursor) || coversCursor(state.composeWindow, cursor) ||
        (state.workspaceWindow && !win.isAlwaysOnTop?.() && coversCursor(state.workspaceWindow, cursor, true)) ||
        coveredByOtherApp(cursor)) point.covered = true;
    if (cursorSent?.x === point.x && cursorSent?.y === point.y &&
        cursorSent.fishing === point.fishing && cursorSent.covered === point.covered) return;
    cursorSent = point;
    win.webContents.send("stage-cursor", point);
  };
  const startCursor = () => {
    if (cursorTimer !== null || lease !== own || win.isDestroyed() || !win.isVisible() || !rendererReady) return;
    sampleCursor(); // Always resync even when the cursor stood still while hidden.
    const timer = setInterval(() => { if (cursorTimer === timer) sampleCursor(); }, CURSOR_TICK_MS);
    cursorTimer = timer;
    cursorTimer.unref?.();
  };
  // A hidden transparent window still looks visible to its page, so tell it:
  // it stops drawing and drops its mouse wish, and never re-takes a stale
  // lease when shown again.
  win.on("hide", () => {
    cancelPetPress(); // stage-visibility tells the page to put the pet down immediately.
    stopCursor();
    invalidateLayout(win);
    require("./daily-card").resetStageLayout?.();
    own.release();
    dialogue.release();
    // Electron's Windows forwarding hook checks the rectangle even when the
    // window is hidden. The stage may already have been click-through.
    if (!win.isDestroyed()) win.setIgnoreMouseEvents(true, { forward: false });
    if (!win.isDestroyed()) win.webContents.send("stage-visibility", false);
  });
  const stackNest = () => require("./pet-space-runtime").getActive()?.nest?.stackBehindPet();
  win.on("always-on-top-changed", stackNest);
  win.on("show", () => {
    settleMouse();
    stackNest();
    invalidateLayout(win);
    if (!win.isDestroyed()) win.webContents.send("stage-visibility", true);
    startCursor();
  });
  function releaseStage() {
    if (state.stageWindow === win) require("./pet-space-runtime").getActive()?.play?.stop();
    rendererReady = false;
    cancelPetPress();
    stopCursor();
  }
  win.webContents.on("did-start-loading", () => { releaseStage(); invalidateLayout(win); });
  // A window that was never shown (started hidden, or reloaded while hidden)
  // fires no hide event; give every freshly loaded page the current state.
  win.webContents.on("did-finish-load", () => {
    if (win.isDestroyed()) return;
    rendererReady = true;
    invalidateLayout(win);
    win.webContents.send("stage-visibility", win.isVisible());
    require("./pet-space-runtime").getActive()?.food?.publish();
    stopCursor();
    startCursor();
    require("./compose").resendComposeBox?.();
  });
  // Nest publication skips loading pages. Wait until Electron clears isLoading().
  win.webContents.on("did-stop-loading", () => {
    if (rendererReady && !win.isDestroyed()) {
      require("./pet-space-runtime").getActive()?.nest?.publish(true);
    }
  });
  // A crashed page cannot renew; give the mouse back and forget the old
  // verdict so the reloaded page's first ask is applied again.
  win.webContents.on("render-process-gone", () => { releaseStage(); invalidateLayout(win); own.release(); dialogue.release(); });
  win.webContents.on("destroyed", () => { releaseStage(); invalidateLayout(win, false); });
  win.on("closed", () => {
    rendererReady = false;
    cancelPetPress();
    if (handleStagePetPress === onPress) handleStagePetPress = null;
    powerMonitor?.removeListener("lock-screen", cancelInterruptedPress);
    powerMonitor?.removeListener("suspend", cancelInterruptedPress);
    stopCursor();
    if (lease === own) { clearInterval(leaseTimer); leaseTimer = null; lease = null; dialogueLease = null; }
    if (state.stageWindow === win) invalidateLayout(win, false);
    if (state.stageWindow === win) {
      state.stageWindow = null; state.stagePetRect = null;
      require("./windows").disposePetControls();
    }
  });

  if (!metricsBound && typeof screen.on === "function") {
    for (const event of ["display-metrics-changed", "display-added", "display-removed"]) screen.on(event, fitStage);
    metricsBound = true;
  }
  require("./pet-life").getActive()?.attach("pet", win);
  require("./pet-space-runtime").getActive()?.hostChanged("pet");
  watchContents?.(win.webContents);
  win.loadFile(appFile("renderer", "stage.html"));
  return win;
}

function onStagePetPress(event, serial, type) {
  const win = liveStage();
  if (!win || event?.sender !== win.webContents || !event.sender.mainFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== pathToFileURL(appFile("renderer", "stage.html")).href) return;
  if (!Number.isSafeInteger(serial) || serial < 1 ||
      (type !== null && type !== "mouse" && type !== "touch" && type !== "pen")) return;
  handleStagePetPress?.(serial, type);
}

/** stage-hold (registered in ipc.js): the page reports whether the cursor is over the pet. */
function onStageHold(event, on) {
  const win = liveStage();
  if (!win || !lease || event?.sender !== win.webContents || !event.sender.mainFrame ||
      event.senderFrame !== event.sender.mainFrame) return;
  if (typeof on !== "boolean") return;
  if (!win.isVisible()) { lease.release(); return; }
  lease.ask(on);
}

/** Largest rectangle side accepted from the page (CSS px). */
const MAX_RECT_SIDE = 16384;
let nestTarget = null;
let visualNestAnchor = null;

function validNestAnchor(anchor) {
  return anchor && [anchor.x, anchor.y].every(n => Number.isFinite(n) && Math.abs(n) <= MAX_RECT_SIDE);
}
function nestAnchor() {
  return nestTarget && { x: nestTarget.anchorX, y: nestTarget.anchorY };
}
function translateRect(rect, from, to) {
  return { ...rect, x: rect.x + to.x - from.x, y: rect.y + to.y - from.y };
}

// Called from the nest's deferred position commit. The stage covers the
// work area, so its renderer translates the seated layer; the other native
// windows read the same anchor before the commit returns.
function moveNestSeat(win, target, follow, move) {
  if (win !== liveStage()) return;
  nestTarget = target;
  const next = nestAnchor(), layout = state.stagePetLayout;
  if (!next) {
    visualNestAnchor = null;
    if (layout?.nestAnchor) {
      cancelComposeFollow();
      state.stagePetLayout = { ...layout, nestAnchor: null };
    }
  }
  if (!follow || !next || !win.isVisible() || !layout?.nestAnchor || !layout.isCurrent()) return;
  if (visualNestAnchor && state.stagePetRect) {
    state.stagePetRect = translateRect(state.stagePetRect, visualNestAnchor, next);
    visualNestAnchor = next;
  }
  if (layout.nestAnchor.x === next.x && layout.nestAnchor.y === next.y) return;
  state.stagePetLayout = { ...layout, rect: translateRect(layout.rect, layout.nestAnchor, next), nestAnchor: next };
  cancelComposeFollow();
  const composeBounds = require("./compose").positionComposeBesidePet({ visibleOnly: true, followCard: false, move });
  if (state.dailyCardWindow) require("./daily-card").followVisibleDailyCard({ move, composeBounds });
}

/**
 * stage-pet-rect (registered in ipc.js): the pet's visible rectangle in the
 * stage page, which changes with every frame. Kept in screen DIP for visual
 * consumers such as the menu. Attached UI (compose, daily card) follows the
 * independent fixed-canvas layout report below; this report only tells an
 * open daily card that nothing is drawn any more.
 */
function onPetRect(event, rect, context) {
  const win = liveStage();
  if (!win || event?.sender !== win.webContents || !event.sender.mainFrame ||
      event.senderFrame !== event.sender.mainFrame) return;
  if (context !== layoutContext) return;
  // null: nothing is drawn on the stage any more.
  if (rect === null) {
    state.stagePetRect = null;
    visualNestAnchor = null;
    require("./pet-space-runtime").getActive()?.setTravelContext?.("pet", null);
    if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
    return;
  }
  if (!win.isVisible() || !rect || typeof rect !== "object") return;
  const { x, y, width, height, nestAnchor: reportedSeat } = rect;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      Math.abs(x) > MAX_RECT_SIDE || Math.abs(y) > MAX_RECT_SIDE || width > MAX_RECT_SIDE || height > MAX_RECT_SIDE) return;
  const seat = reportedSeat == null ? null : nestAnchor();
  if (reportedSeat != null && (!validNestAnchor(reportedSeat) || !seat)) return;
  const origin = win.getBounds();
  const box = { x: origin.x + Math.round(x), y: origin.y + Math.round(y), width: Math.round(width), height: Math.round(height) };
  visualNestAnchor = seat;
  state.stagePetRect = seat ? translateRect(box, reportedSeat, seat) : box;
  require("./pet-space-runtime").getActive()?.setTravelContext?.("pet", rect);
}

// A main-owned context revokes queued reports across hide, reload and work-area changes.
let layoutContext = 0, layoutRevision = 0, layoutResource = 0;
let composeFollow = null;
function cancelComposeFollow() {
  clearImmediate(composeFollow);
  composeFollow = null;
}
function invalidateLayout(win, notify = true) {
  if (state.stageWindow !== win) return;
  cancelComposeFollow();
  state.stagePetLayout = null;
  state.stagePetRect = null;
  visualNestAnchor = null;
  layoutRevision = 0; layoutResource = 0;
  layoutContext++;
  if (notify && !win.isDestroyed()) win.webContents.send("stage-layout-context", layoutContext);
}
function currentLayout(report) {
  return require("./pet-life").getActive()?.acceptsIdentity({ ...report, surface: "pet" }, liveStage()?.webContents) === true;
}
function onPetLayout(event, report) {
  const win = liveStage();
  if (!win || event?.sender !== win.webContents || !event.sender.mainFrame ||
      event.senderFrame !== event.sender.mainFrame) return;
  if (!win.isVisible() || !report || report.context !== layoutContext ||
      typeof report.roleId !== "string" || !Number.isSafeInteger(report.generation) || report.generation < 1 ||
      !Number.isSafeInteger(report.epoch) || report.epoch < 0 ||
      !Number.isSafeInteger(report.resourceGeneration) || report.resourceGeneration < 1 ||
      !Number.isSafeInteger(report.revision) || report.revision <= layoutRevision ||
      report.resourceGeneration < layoutResource || !currentLayout(report)) return;
  const r = report.rect;
  if (r !== null && (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
      r.width <= 0 || r.height <= 0 || Math.abs(r.x) > MAX_RECT_SIDE || Math.abs(r.y) > MAX_RECT_SIDE ||
      r.width > MAX_RECT_SIDE || r.height > MAX_RECT_SIDE)) return;
  const seat = report.nestAnchor == null ? null : nestAnchor();
  if (report.nestAnchor != null && (!validNestAnchor(report.nestAnchor) || !seat)) return;
  layoutRevision = report.revision; layoutResource = report.resourceGeneration;
  if (r === null) {
    cancelComposeFollow(); state.stagePetLayout = null;
    if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
    return;
  }
  const origin = win.getBounds();
  const box = { x: origin.x + r.x, y: origin.y + r.y, width: r.width, height: r.height };
  const rect = seat ? translateRect(box, report.nestAnchor, seat) : box;
  const version = `${report.roleId}:${report.generation}:${report.epoch}:${report.resourceGeneration}:${layoutContext}:${r.width}:${r.height}`;
  const previous = state.stagePetLayout;
  if (!seat) visualNestAnchor = null;
  state.stagePetLayout = { rect, version, isCurrent: () => currentLayout(report), ...(seat && { nestAnchor: seat }) };
  if (previous?.version === version && previous.rect.x === rect.x && previous.rect.y === rect.y) return;
  if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
  cancelComposeFollow();
  // The renderer coalesces positions on its display frame. Native work stays outside IPC callbacks.
  const pending = setImmediate(() => {
    if (composeFollow !== pending) return;
    composeFollow = null;
    if (liveStage() !== win || !win.isVisible() || report.context !== layoutContext || !currentLayout(report)) return;
    require("./compose").positionComposeBesidePet({ visibleOnly: true });
  });
  composeFollow = pending;
}

function stageLeaseHeld() {
  return Boolean(lease?.held || dialogueLease?.held);
}

function releaseStageMouse() {
  lease?.release();
  dialogueLease?.release();
}

function onStageDialogueHold(event, on) {
  const win = liveStage();
  if (!win || !dialogueLease || event?.sender !== win.webContents ||
      event.senderFrame !== event.sender.mainFrame || typeof on !== "boolean") return;
  if (!win.isVisible()) { dialogueLease.release(); return; }
  dialogueLease.ask(on);
}

module.exports = { createStageWindow, stageLeaseHeld, fitStage, onStageHold, onStagePetPress, onStageDialogueHold, onPetRect, onPetLayout,
  cancelComposeFollow, moveNestSeat, releaseStageMouse, getStageLayoutContext: () => layoutContext };
