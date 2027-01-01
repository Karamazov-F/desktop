const { t, tOr } = require("../lib/i18n");
const { BrowserWindow, screen } = require("electron");
const { state, BUBBLE_SLOT, appFile, loadSettings, currentPack, activePack, activeContext } = require("./state");
const geometry = require("../lib/pet-geometry");
const motion = require("../lib/pet-motion");
const { gaitFor } = require("../lib/locomotion");
const { movePetNative } = require("../lib/pet-native-position");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { createScreenGrabber } = require("./screen-grab");
const { petHostOf } = require("./pet-host");
let screenMetricsBound = false;
let groundInfo = null;
let dragSession = null;
let flightTimer = null;
let motionPack = null;
let motionKey = "";
let motionScale = 1;
let motionFacing = "right";

function resourceKey(pack) { return arguments.length ? `${pack?.id || ""}:${pack?.states?.idle?.frames?.[0] || ""}:${JSON.stringify(pack?.footAnchor || null)}` : motionKey; }
function rememberMotionPack(pack) {
  const key = resourceKey(pack), changed = key !== motionKey;
  if (changed) { stopPetMotion(); groundInfo = null; }
  motionPack = pack;
  motionKey = key;
  return changed;
}
function activeFoot() {
  const foot = motionPack?.footAnchor || (groundInfo?.key === motionKey ? groundInfo.foot : { x: 0.5, y: 1 });
  // Renderer scaleX(-1) mirrors around the stage centre. Keep source anchors
  // unchanged and mirror only the point used for screen/world coordinates.
  return motionFacing === "left" ? { x: 1 - foot.x, y: foot.y } : foot;
}
function activeVisual() {
  const box = groundInfo?.key === motionKey ? groundInfo.visual : null;
  return box && motionFacing === "left" ? { ...box, left: 1 - box.right, right: 1 - box.left } : box;
}
function getPetVisualBounds() {
  const win = state.petWindow;
  // With the stage on there is no pet window: the stage page reports where the pet is.
  if ((!win || win.isDestroyed()) && state.stageWindow && !state.stageWindow.isDestroyed()) return state.stagePetRect ? { ...state.stagePetRect } : null;
  if (!win || win.isDestroyed() || !state.appliedPetScaleGeometry) return null;
  const bounds = { ...win.getBounds(), ...petBox() }, layout = { ...state.appliedPetScaleGeometry, ...bounds };
  const box = activeVisual() || { left: 0, top: 0, right: 1, bottom: 1 };
  const first = geometry.footInWindow(layout, { x: box.left, y: box.top });
  const last = geometry.footInWindow(layout, { x: box.right, y: box.bottom });
  return { x: bounds.x + first.x, y: bounds.y + first.y, width: last.x - first.x, height: last.y - first.y };
}
function reportPetFacing(dir) {
  if ((dir !== "left" && dir !== "right") || dir === motionFacing) return;
  motionFacing = dir;
  require("./compose").positionComposeBesidePet({ visibleOnly: true });
  if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
}
function movePosition(win, x, y, display) {
  const next = { x: Math.round(x), y: Math.round(y) }, old = win.getBounds();
  if (next.x !== old.x || next.y !== old.y) {
    const target = display || currentDisplay({ ...old, ...petBox(), ...next });
    movePetNative(win, next.x, next.y, screen, target);
  }
  state.nudgePos = next;
}
function currentDisplay(bounds) {
  const layout = state.appliedPetScaleGeometry, box = activeVisual();
  const body = layout ? geometry.footInWindow({ ...layout, ...bounds }, {
    x: box ? (box.left + box.right) / 2 : 0.5,
    y: box ? (box.top + box.bottom) / 2 : 0.5,
  }) : { x: bounds.width / 2, y: bounds.height / 2 };
  return screen.getDisplayNearestPoint?.({ x: Math.round(bounds.x + body.x), y: Math.round(bounds.y + body.y) }) ||
    screen.getDisplayMatching?.(bounds) || screen.getPrimaryDisplay();
}
function currentWork(bounds) { return currentDisplay(bounds).workArea; }
function stopPetMotion() {
  if (flightTimer) clearInterval(flightTimer);
  flightTimer = null;
  dragSession = null;
  state.nudgePos = null;
}
function runMotion(tick) {
  try { tick(); return true; }
  catch (error) {
    stopPetMotion();
    console.warn("pet motion stopped", require("../lib/user-errors").safeErrorDetails(error));
    floatText(tOr("pet.move.stopped", undefined, "The pet stopped moving. Try again or reopen {app}."));
    return false;
  }
}
function standOnGround() {
  const win = state.petWindow;
  if (!win || win.isDestroyed()) return;
  const bounds = { ...win.getBounds(), ...petBox() };
  const next = geometry.groundBounds(bounds, state.appliedPetScaleGeometry || preparedScaleGeometry(), activeFoot(), currentWork(bounds), activeVisual());
  movePosition(win, next.x, next.y);
}
function reportPetGround(payload) {
  const pack = activePack();
  if (!pack || payload?.packId !== pack.id || payload.frameUrl !== pack.states?.idle?.frames?.[0]) return { ok: false, stale: true };
  if (pack.footAnchor && (pack.footAnchor.x !== payload.footX || pack.footAnchor.y !== payload.footY)) return { ok: false, stale: true };
  if (![payload.footX, payload.footY].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) return { ok: false };
  rememberMotionPack(pack);
  const key = resourceKey(pack);
  const visual = payload.visual || null;
  if (visual && (![visual.left, visual.top, visual.right, visual.bottom].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1) || visual.left >= visual.right || visual.top >= visual.bottom)) return { ok: false };
  if (groundInfo?.key === key && JSON.stringify(groundInfo.visual) === JSON.stringify(visual)) return { ok: true };
  groundInfo = { key, foot: { x: payload.footX, y: payload.footY }, visual };
  if (!dragSession && !flightTimer) standOnGround();
  return { ok: true };
}
function beginPetDrag(payload) {
  const win = state.petWindow;
  if (!win || win.isDestroyed() || payload.packId !== activePack()?.id || !win.isVisible()) return { ok: false };
  stopPetMotion();
  require("./windows").closePetMenu();
  const grab = payload.grab || { x: 0.5, y: 0.5 };
  if (![grab.x, grab.y].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) return { ok: false };
  const cursor = screen.getCursorScreenPoint();
  dragSession = { key: resourceKey(), at: performance.now(), samples: [], grab,
    cursor, displayId: state.petDisplayId };
  // Cursor samples are absolute DIP coordinates from the same process that
  // owns the window. Moving the native window cannot feed back into deltas.
  if (!runMotion(tickPetDrag)) return { ok: false };
  flightTimer = setInterval(() => runMotion(tickPetDrag), 8);
  flightTimer.unref?.();
  return { ok: true };
}
function tickPetDrag() {
  const session = dragSession, win = state.petWindow;
  if (!session || !win || win.isDestroyed() || !win.isVisible() || session.key !== resourceKey()) { stopPetMotion(); return; }
  const cursor = screen.getCursorScreenPoint(), now = performance.now();
  const display = screen.getDisplayNearestPoint?.(cursor) || screen.getDisplayMatching(win.getBounds()) || screen.getPrimaryDisplay();
  if (display.id !== session.displayId) {
    // A different work area may constrain the stage size. Recalculate only on
    // crossing; normalized grabbed point remains beneath the native cursor.
    resizePetToPack(motionPack, { display, petScale: motionScale });
    session.displayId = display.id;
    session.samples = [];
    session.cursor = cursor;
    session.at = now;
  }
  const bounds = { ...win.getBounds(), ...petBox() }, layout = state.appliedPetScaleGeometry;
  const grab = geometry.footInWindow({ ...layout, ...bounds }, session.grab);
  const limits = geometry.motionLimits(bounds, layout, activeFoot(), activeVisual(), display.workArea);
  movePosition(win, cursor.x - grab.x, Math.min(limits.floor, cursor.y - grab.y), display);
  const dt = (now - session.at) / 1000;
  if (dt > 0) session.samples.push({ dx: cursor.x - session.cursor.x, dy: cursor.y - session.cursor.y, dt, t: now });
  session.samples = session.samples.filter(s => now - s.t <= 120);
  session.cursor = cursor; session.at = now;
}
function endPetDrag(payload) {
  const session = dragSession;
  const win = state.petWindow;
  if (!session || !win || win.isDestroyed() || payload.packId !== activePack()?.id || session.key !== resourceKey() || !win.isVisible()) { stopPetMotion(); return { ok: false }; }
  if (!runMotion(tickPetDrag)) return { ok: false }; // Flush the final sample.
  if (flightTimer) clearInterval(flightTimer);
  flightTimer = null; dragSession = null;
  const velocity = payload.cancelled ? { vx: 0, vy: 0 } : motion.releaseVelocity(session.samples, performance.now());
  let body = { ...win.getBounds(), ...velocity };
  let then = performance.now();
  flightTimer = setInterval(() => runMotion(() => {
    if (win.isDestroyed() || win !== state.petWindow || !win.isVisible() || session.key !== resourceKey()) { stopPetMotion(); return; }
    // Preserve the remembered outer size, as the walking path does. Reading
    // Windows' transparent-window bounds back into every tick compounds drift.
    const now = performance.now();
    let bounds = { ...win.getBounds(), ...petBox() };
    const display = currentDisplay(bounds), work = display.workArea;
    if (display.id !== state.petDisplayId) {
      resizePetToPack(motionPack, { display, petScale: motionScale, inFlight: true });
      bounds = { ...win.getBounds(), ...petBox() };
      body = { ...body, x: bounds.x, y: bounds.y };
    }
    const layout = state.appliedPetScaleGeometry || preparedScaleGeometry();
    body = motion.stepFlight(body, geometry.motionLimits(bounds, layout, activeFoot(), activeVisual(), work), (now - then) / 1000);
    then = now;
    movePosition(win, body.x, body.y, display);
    if (Math.abs(body.vx) > 30) sendFacing(body.vx < 0 ? "left" : "right");
    if (body.resting) { stopPetMotion(); standOnGround(); }
  }), 16);
  flightTimer.unref?.();
  return { ok: true };
}

function rememberPetOuterSize() {
  if (!state.petWindow || state.petWindow.isDestroyed()) return;
  const b = state.petWindow.getBounds();
  state.petOuterSize = { width: b.width, height: b.height };
}

function petBox() {
  if (state.petOuterSize) return state.petOuterSize;
  if (!state.petWindow || state.petWindow.isDestroyed()) return { width: 0, height: 0 };
  const b = state.petWindow.getBounds();
  return { width: b.width, height: b.height };
}

function packWindowSize(pack, opts = {}) {
  // Always keep the bubble slot. Resizing a transparent window on show/hide
  // clears the surface for a frame and the character flickers.
  const size = geometry.windowContentSize(pack?.size, opts.petScale, {
    bubbleSlot: BUBBLE_SLOT,
    bubbleH: opts.bubbleH,
    workArea: opts.workArea,
  });
  return { width: size.width, height: size.height };
}

function petScaleGeometry(pack = currentPack(), settings = loadSettings(), display) {
  const target = display || (state.petWindow && !state.petWindow.isDestroyed() && typeof screen.getDisplayMatching === "function"
    ? screen.getDisplayMatching(state.petWindow.getBounds())
    : screen.getPrimaryDisplay());
  const work = target?.workArea || screen.getPrimaryDisplay().workArea;
  return {
    ...geometry.petWindowGeometry(pack?.size, settings.petScale, work, { bubbleSlot: BUBBLE_SLOT }),
    packId: pack?.id || null,
    displayId: target?.id ?? null,
    workArea: { x: work.x, y: work.y, width: work.width, height: work.height },
  };
}

// Motion and ground paths run per gesture or per frame: they use the prepared
// active role and settings (state.activeContext), never a fresh read.
function preparedScaleGeometry() {
  const { pack, settings } = activeContext();
  return petScaleGeometry(pack, settings);
}

function sameScaleGeometry(a, b) {
  if (!a || !b) return false;
  return a.packId === b.packId && a.displayId === b.displayId &&
    a.requestedScale === b.requestedScale && a.effectiveScale === b.effectiveScale &&
    a.stageWidth === b.stageWidth && a.stageHeight === b.stageHeight &&
    a.width === b.width && a.height === b.height && a.constrained === b.constrained &&
    a.workArea?.x === b.workArea?.x && a.workArea?.y === b.workArea?.y &&
    a.workArea?.width === b.workArea?.width && a.workArea?.height === b.workArea?.height;
}

function sendPetScaleGeometry(layout) {
  state.appliedPetScaleGeometry = layout;
  if (state.petWindow && !state.petWindow.isDestroyed()) {
    state.petWindow.webContents.send("pet-scale-geometry", layout);
  }
  if (state.settingsWindow && !state.settingsWindow.isDestroyed()) {
    state.settingsWindow.webContents.send("pet-scale-geometry", layout);
  }
}

function resizePetToPack(pack, opts = {}) {
  const resourceChanged = rememberMotionPack(pack);
  if (!state.petWindow || state.petWindow.isDestroyed()) return petScaleGeometry(pack, opts.petScale === undefined ? loadSettings() : { petScale: opts.petScale });
  const old = state.petWindow.getBounds();
  const display = opts.display || currentDisplay(old);
  const work = display?.workArea || screen.getPrimaryDisplay().workArea;
  const settings = opts.petScale === undefined ? loadSettings() : { petScale: opts.petScale };
  motionScale = settings.petScale;
  const layout = {
    ...geometry.petWindowGeometry(pack?.size, settings.petScale, work, {
      bubbleSlot: BUBBLE_SLOT,
      bubbleH: opts.bubbleH,
    }),
    packId: pack?.id || null,
    displayId: display?.id ?? null,
    workArea: { x: work.x, y: work.y, width: work.width, height: work.height },
  };
  const sizeChanged = !state.appliedPetContent || state.appliedPetContent.width !== layout.width || state.appliedPetContent.height !== layout.height;
  const geometryChanged = !sameScaleGeometry(state.appliedPetScaleGeometry, layout);
  if (sizeChanged || geometryChanged || resourceChanged) {
    const wasDragging = Boolean(dragSession);
    if (!wasDragging && !opts.inFlight) stopPetMotion();
    if (sizeChanged) state.petWindow.setContentSize(layout.width, layout.height);
    const neu = state.petWindow.getBounds();
    let next = geometry.anchoredBounds(old, {
      width: sizeChanged ? neu.width : old.width,
      height: sizeChanged ? neu.height : old.height,
    }, work);
    if (wasDragging) {
      const cursor = screen.getCursorScreenPoint();
      const grabbed = geometry.footInWindow({ ...layout, ...next }, dragSession.grab);
      next.x = Math.round(cursor.x - grabbed.x);
      next.y = Math.min(geometry.motionLimits(next, layout, activeFoot(), activeVisual(), work).floor, Math.round(cursor.y - grabbed.y));
    } else if (opts.inFlight) {
      const previous = geometry.footInWindow({ ...(state.appliedPetScaleGeometry || layout), ...old }, activeFoot());
      const foot = geometry.footInWindow({ ...layout, ...next }, activeFoot());
      next.x = Math.round(old.x + previous.x - foot.x);
      next.y = Math.round(old.y + previous.y - foot.y);
    } else next = geometry.groundBounds(next, layout, activeFoot(), work, activeVisual());
    if (next.x !== old.x || next.y !== old.y || next.width !== old.width || next.height !== old.height) {
      if (sizeChanged) state.petWindow.setBounds(next);
      else movePosition(state.petWindow, next.x, next.y, display);
    }
    state.appliedPetContent = { width: next.width, height: next.height };
    rememberPetOuterSize();
    state.nudgePos = { x: next.x, y: next.y };
    require("./compose").positionComposeBesidePet();
    if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
  }
  if (geometryChanged) sendPetScaleGeometry(layout);
  state.petDisplayId = display?.id ?? null;
  return layout;
}

function floatText(text) {
  const label = String(text || "").trim();
  const selected = require("./reply-service").petPresentation();
  if (!label || !selected) return;
  selected.window.webContents.send(selected.endpoint === "wallpaper" ? "wallpaper-tip" : "float-text",
    selected.endpoint === "wallpaper" ? { text: label } : label);
}

function sendPlay(action, line, move, meta) {
  const source = typeof meta === "string" ? meta : String(meta?.source || "user");
  const permission = String(meta?.permission || source);
  const autonomous = [source, permission].some(value => ["life", "autonomy", "model"].includes(value));
  let behavior = meta?.behavior;
  if ((source === "autonomy" || meta?.background === true) && (behavior || action || move)) {
    const tree = require("./pet-space-runtime").getActive()?.tree;
    if (tree?.enabled()) {
      const lease = { signal: meta?.signal, pausedScript: meta?.pausedScript,
        canProceed: () => !dragSession && !flightTimer && (meta?.canProceed?.() ?? true) };
      return behavior ? tree.propose(behavior, lease) : tree.proposePlay(action, move, lease);
    }
  }
  if (autonomous && (dragSession || flightTimer)) { action = null; move = null; behavior = null; }
  if (move && flightTimer) { stopPetMotion(); standOnGround(); }
  if (move) state.nudgePos = null;
  return require("./pet-space-runtime").route({ behavior, identity: meta?.identity, action, line: line || null, move: move || null,
    source, permission, ownedByTree: meta?.ownedByTree, onDispatched: meta?.onDispatched, menuFeedback: meta?.menuFeedback });
}

function sendFacing(dir, expected) {
  if (dir !== "left" && dir !== "right") return;
  if (expected) {
    const runtime = require("./pet-space-runtime").getActive();
    const selected = runtime?.presentation();
    const current = require("./pet-life").getActive()?.snapshot(selected?.endpoint);
    const keys = ["roleId", "surface", "generation", "epoch"];
    if (!selected?.isCurrent() || runtime.space.snapshot().travel || !current?.roleId ||
        current.surface !== selected.endpoint || current.epoch !== selected.epoch ||
        !keys.every(key => expected[key] === current[key])) {
      return { ok: false, error: t("pet.menu.owner_changed"), errorKey: "pet.menu.owner_changed" };
    }
    selected.window.webContents.send("facing", { direction: dir, ...expected });
    return { ok: true };
  }
  if (!state.petWindow || state.petWindow.isDestroyed()) return;
  if (dir === motionFacing) return;
  reportPetFacing(dir);
  state.petWindow.webContents.send("facing", dir);
}

function setPetPassthrough(pass) {
  if (!state.petWindow || state.petWindow.isDestroyed()) return;
  const next = Boolean(pass);
  if (state.petMousePassthrough === next) return;
  state.petMousePassthrough = next;
  state.petWindow.setIgnoreMouseEvents(next, { forward: true });
}

function movePet(direction, distance, meta) {
  const live = win => win && !win.isDestroyed();
  if (!live(state.petWindow) && !live(state.stageWindow)) return;
  const pack = currentPack();
  const walk = pack?.states?.walk ? "walk" : pack?.states?.run ? "run" : null;
  return sendPlay(walk, null, { direction, distance: distance === undefined ? 220 : distance }, meta);
}

const capturePrimaryJpeg = createScreenGrabber({
  getDisplay: () => screen.getPrimaryDisplay(),
  getWindow: () => petHostOf(state),
  captureFrame: options => require("./screen-grab-child").captureInChild(options),
});

function createPetWindow() {
  const display = screen.getPrimaryDisplay();
  const work = display.workArea;
  const settings = loadSettings();
  const pack = currentPack();
  const layout = petScaleGeometry(pack, settings, display);
  motionScale = settings.petScale;
  rememberMotionPack(pack);
  motionFacing = "right";
  const winSize = { width: layout.width, height: layout.height };
  const x = Math.max(work.x, Math.min(work.x + work.width - winSize.width, work.x + work.width - winSize.width - 40));
  const y = geometry.groundBounds({ x, y: 0, ...winSize }, layout, { x: 0.5, y: 1 }, work).y;

  state.petWindow = new BrowserWindow({
    width: winSize.width,
    height: winSize.height,
    x,
    y,
    frame: false,
    show: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    // A tiny topmost transparent companion must not throttle its visible
    // frames merely because Windows gives focus to another application.
    type: "toolbar",
    alwaysOnTop: settings.alwaysOnTop,
    hasShadow: false,
    webPreferences: { ...browserWebPreferences(), backgroundThrottling: false },
  });
  const win = state.petWindow;
  let pointerTimer = null, pointerReady = false;
  const stopPointerWatch = () => { clearInterval(pointerTimer); pointerTimer = null; };
  const startPointerWatch = () => {
    if (!pointerReady || pointerTimer || win.isDestroyed() || !win.isVisible()) return;
    // forward:true can miss mouse movement when another Windows application
    // has higher integrity. Sample the cursor without taking input or focus.
    let reset = true;
    pointerTimer = setInterval(() => {
      if (win !== state.petWindow || win.isDestroyed() || !win.isVisible()) { stopPointerWatch(); return; }
      const p = screen.getCursorScreenPoint(), b = win.getBounds();
      const work = state.appliedPetScaleGeometry?.workArea;
      win.webContents.send("pet-pointer", { reset, x: p.x - b.x, y: p.y - b.y,
        top: Math.max(0, (work?.y ?? b.y) - b.y), bottom: Math.min(b.height, (work ? work.y + work.height : b.y + b.height) - b.y) });
      reset = false;
    }, 60);
    pointerTimer.unref?.();
  };
  hardenWindow(state.petWindow);

  state.petWindow.setAlwaysOnTop(settings.alwaysOnTop, "screen-saver");
  state.appliedPetScaleGeometry = layout;
  state.petDisplayId = display.id;
  if (!screenMetricsBound && typeof screen.on === "function") {
    screen.on("display-metrics-changed", () => {
      if (state.petWindow && !state.petWindow.isDestroyed()) resizePetToPack(currentPack());
    });
    screenMetricsBound = true;
  }
  require("./pet-life").getActive()?.attach("pet", win);
  require("./pet-space-runtime").getActive()?.hostChanged("pet");
  state.petWindow.loadFile(appFile("renderer", "index.html"));
  state.petWindow.webContents.on("did-finish-load", () => {
    pointerReady = true;
    startPointerWatch();
    setPetPassthrough(true);
    rememberPetOuterSize();
    require("./compose").prewarmComposeWindow();
    require("./windows").prewarmPetMenuWindow();
  });
  let followImmediate = null;
  const cancelFollow = () => { clearImmediate(followImmediate); followImmediate = null; };
  // SetWindowPos synchronously emits Electron's move event. Moving a second
  // window inside that native callback re-enters Koffi and can crash Windows.
  // Wait for the native stack to return, coalescing moves to the latest bounds.
  // Do not feed native/DIP-rounded sizes back into petOuterSize.
  win.on("move", () => {
    if (followImmediate) return;
    followImmediate = setImmediate(() => runMotion(() => {
      followImmediate = null;
      if (win !== state.petWindow || win.isDestroyed() || !win.isVisible()) return;
      require("./compose").positionComposeBesidePet({ visibleOnly: true });
      if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
      const bounds = win.getBounds();
      if (!dragSession && !flightTimer && typeof screen.getDisplayMatching === "function") {
        const displayNow = screen.getDisplayMatching(bounds);
        if (displayNow?.id !== state.petDisplayId) resizePetToPack(motionPack);
      }
    }));
  });
  state.petWindow.on("closed", () => {
    stopPointerWatch();
    cancelFollow();
    stopPetMotion();
    groundInfo = null;
    motionPack = null; motionKey = "";
    state.petWindow = null;
    state.appliedPetScaleGeometry = null;
    state.petDisplayId = null;
    state.petMousePassthrough = null;
    require("./windows").disposePetControls();
  });
  state.petWindow.on("hide", () => { stopPointerWatch(); stopPetMotion(); runMotion(standOnGround); cancelFollow(); state.petWindow?.webContents.setBackgroundThrottling?.(true); });
  state.petWindow.on("show", () => { startPointerWatch(); state.petWindow?.webContents.setBackgroundThrottling?.(false); });
}

function nudgePetWindow(delta, { closeMenu = false } = {}) {
  if (!state.petWindow || state.petWindow.isDestroyed()) return;
  if (!closeMenu && (dragSession || flightTimer)) return;
  // Legacy drag-delta IPC is deliberately inert. Native cursor polling owns
  // dragging; renderer nudges remain only for scripted walking.
  if (closeMenu) return;
  if (closeMenu) require("./windows").closePetMenu();
  if (!(Number(delta?.dx) || Number(delta?.dy))) return;
  const b = state.petWindow.getBounds();
  const size = petBox();
  if (!state.nudgePos) state.nudgePos = { x: b.x, y: b.y };
  const width = size.width > 0 ? size.width : b.width;
  const height = size.height > 0 ? size.height : b.height;
  const work = currentWork(b);
  const limits = geometry.motionLimits({ ...b, width, height }, state.appliedPetScaleGeometry || preparedScaleGeometry(), activeFoot(), activeVisual(), work);
  const next = {
    // Dragging can cross displays. Clamp only the character's top on release;
    // model walking stays on its current display and on the taskbar ground.
    x: Math.max(limits.left, Math.min(limits.right, state.nudgePos.x + (Number(delta?.dx) || 0))),
    y: limits.floor,
  };
  state.nudgePos = { x: next.x, y: next.y };
  // Position only. In particular never reapply the native/DIP-rounded size.
  movePosition(state.petWindow, next.x, next.y);
}

module.exports = {
  rememberPetOuterSize,
  petBox,
  packWindowSize,
  petScaleGeometry,
  resizePetToPack,
  floatText,
  sendPlay,
  isDirectOperation: () => Boolean(dragSession || flightTimer),
  sendFacing,
  setPetPassthrough,
  movePet,
  capturePrimaryJpeg,
  createPetWindow,
  nudgePetWindow,
  beginPetDrag,
  endPetDrag,
  reportPetGround,
  stopPetMotion,
  getPetVisualBounds,
  reportPetFacing,
  getPetFacing: () => motionFacing,
};
