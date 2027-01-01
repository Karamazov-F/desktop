const { BrowserWindow, screen } = require("electron");
const { state, appFile } = require("./state");
const { besidePetBounds, placeOverPet, translateComposePlacement, composePlacement } = require("../lib/compose-placement");
const { QUICK_ACTIONS_GAP, QUICK_ACTIONS_LEAVE_MS: COMPOSE_HOVER_CLOSE_MS } = require("../lib/attached-anchor");
const { movePetNative } = require("../lib/pet-native-position");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { isEditContextMenuOpen, deferUntilEditContextMenuCloses } = require("./edit-context-menu");
const { createControlPresenter } = require("./control-presenter");

const COMPOSE_SIZE = { width: 360, height: 68 };
const COMPOSE_PILL_SIZE = { width: 68, height: 68 };
const COLLAPSED_PLACEMENT = { gap: QUICK_ACTIONS_GAP };
// Matches the 48px circle in compose-controls.css, centered in the pill.
// A transparent Electron window otherwise owns the whole 68px square.
const LAUNCHER_RADIUS = 24;
const LAUNCHER_INSET = (COMPOSE_PILL_SIZE.width - 2 * LAUNCHER_RADIUS) / 2;
const LAUNCHER_SHAPE = Array.from({ length: 2 * LAUNCHER_RADIUS }, (_, row) => {
  const dy = row + 0.5 - LAUNCHER_RADIUS;
  const half = Math.round(Math.sqrt(LAUNCHER_RADIUS ** 2 - dy ** 2));
  return { x: LAUNCHER_INSET + LAUNCHER_RADIUS - half, y: LAUNCHER_INSET + row, width: 2 * half, height: 1 };
});

// A note forces the bar open. That is not the user opening it. Cancel and
// the end of the hold put the bar back, unless the user expanded or
// interacted (composeNoteKeepOpen via markComposeInteraction).
let composeExpandedByNote = false;
let sizedWindow = null;
let requestedContentSize = null;
let launcherShapeScale = null;
const readyWindows = new WeakSet();
let pendingShow = null;
// On the stage, merely crossing the pet with the cursor can cold-start a
// renderer. Only an untouched launcher can be retired. Once expanded, the
// renderer owns drafts (including other roles') for its entire lifetime.
let launcherOnly = null;
let retireLauncher;
function releaseUnusedLauncher(win) {
  if (!win || launcherOnly !== win) return;
  clearTimeout(retireLauncher);
  retireLauncher = setTimeout(() => {
    if (launcherOnly !== win || win !== state.composeWindow || win.isDestroyed() ||
        win.isVisible() || pendingShow || state.composeExpanded || state.petComposeHover ||
        state.composerHover || state.composeNoteText || state.composeVoicePin) return;
    if (state.voiceBusy) return releaseUnusedLauncher(win);
    win.destroy();
  }, 30000);
  retireLauncher.unref?.();
}
const presenters = new WeakMap();
const sentLayouts = new WeakMap();
const sentPositions = new WeakMap();
let stablePlacement = null;

function isComposePresented(win = state.composeWindow) {
  return Boolean(win && !win.isDestroyed() && win.isVisible() && !presenters.get(win)?.isPreparing());
}

function desktopPresentation() {
  const runtime = require("./pet-space-runtime").getActive();
  const current = runtime?.presentation();
  return runtime ? (current?.endpoint === "pet" && current.isCurrent() ? current : null) : { isCurrent: () => true };
}
function showReadyCompose(win, focus, presentation = desktopPresentation()) {
  if (!presentation?.isCurrent() || !desktopPresentation()) return;
  if (win !== state.composeWindow || win.isDestroyed()) return;
  clearTimeout(retireLauncher);
  if (focus || state.composeExpanded) launcherOnly = null;
  focus = focus || (pendingShow?.win === win && pendingShow.presentation.isCurrent() && pendingShow.focus);
  const request = pendingShow = { win, presentation, focus };
  const anchor = state.stagePetLayout;
  if (!readyWindows.has(win) || (stageHosted() && (!anchor || (anchor.isCurrent && !anchor.isCurrent())))) {
    return;
  }
  request.preparing = true;
  let preparedLayout, preparedSize;
  presenters.get(win).request(() => {
    positionComposeBesidePet();
    win.webContents.send("compose-expanded-sync", { expanded: Boolean(state.composeExpanded) });
    if (state.composeNoteText) win.webContents.send("compose-note", { text: state.composeNoteText });
    preparedLayout = sentLayouts.get(win);
    preparedSize = JSON.stringify(requestedContentSize);
  }, reveal => {
    if (pendingShow !== request || win !== state.composeWindow) return;
    if (!presentation.isCurrent() || !desktopPresentation()) { pendingShow = null; releaseUnusedLauncher(win); return; }
    const currentAnchor = state.stagePetLayout;
    if (stageHosted() && (!currentAnchor || (currentAnchor.isCurrent && !currentAnchor.isCurrent()))) {
      request.preparing = false;
      return;
    }
    positionComposeBesidePet();
    if (preparedLayout !== sentLayouts.get(win) || preparedSize !== JSON.stringify(requestedContentSize)) {
      showReadyCompose(win, focus, presentation);
      return;
    }
    pendingShow = null;
    reveal();
    win.webContents.send("compose-visibility", true);
    publishComposeBox(placedBox);
    setComposeFlag(true);
    if (focus) { armDismiss(); win.webContents.send("compose-expand"); win.focus(); }
    syncOutsideWatch();
  });
}

function composeBox() {
  const hint = state.composeHintText || state.composeNoteText;
  const extra = Math.max(0, (state.composeFieldHeight || 52) - 52);
  if (state.composeExpanded && hint) {
    const size = require("../lib/note-layout").composeNoteSize(hint, COMPOSE_SIZE.width);
    return { ...size, height: size.height + extra };
  }
  const size = state.composeExpanded ? COMPOSE_SIZE : COMPOSE_PILL_SIZE;
  return { width: size.width, height: size.height + (state.composeExpanded ? extra : 0) };
}

function setComposeFieldHeight(height) {
  if (!Number.isInteger(height) || height < 52 || height > 92 || height === state.composeFieldHeight) return;
  state.composeFieldHeight = height;
  if (state.composeExpanded) positionComposeBesidePet();
}

function setComposeFlag(on) {
  if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
  if (state.composeOpen === Boolean(on)) return;
  state.composeOpen = Boolean(on);
  if (state.petWindow && !state.petWindow.isDestroyed()) {
    state.petWindow.webContents.send("compose-flag", state.composeOpen);
  }
}

/** The pet is drawn on the stage and there is no old pet window. */
function stageHosted() {
  return Boolean(state.stageWindow && !state.stageWindow.isDestroyed() && !(state.petWindow && !state.petWindow.isDestroyed()));
}

function composeBesidePetBounds() {
  const stage = stageHosted();
  const petLive = state.petWindow && !state.petWindow.isDestroyed();
  const anchor = stage ? state.stagePetLayout : null;
  if (anchor?.isCurrent && !anchor.isCurrent()) return null;
  const pb = stage ? anchor?.rect : (require("./pet-window").getPetVisualBounds?.() || (petLive ? state.petWindow.getBounds() : null));
  if (!pb) return null;
  const size = composeBox();
  if (!stage) return besidePetBounds(pb, screen, size);
  const display = screen.getDisplayMatching?.(pb) || screen.getPrimaryDisplay();
  const work = display.workArea;
  const placementWork = state.composeExpanded ? work : { ...work, y: work.y + 56, height: work.height - 56 };
  const key = JSON.stringify([anchor.version, state.composeExpanded, size, work, display.id, display.scaleFactor]);
  let translated;
  if (stablePlacement?.win === state.composeWindow && stablePlacement.key === key) {
    translated = translateComposePlacement(stablePlacement.box, stablePlacement.rect, pb, placementWork);
    if (!translated.overlap) return { ...translated, display };
  } else sentPositions.delete(state.composeWindow);
  const box = besidePetBounds(pb, screen, size, [], state.composeExpanded ? placeOverPet :
    (pet, work, dimensions) => composePlacement(pet, { ...work, y: work.y + 56, height: work.height - 56 }, dimensions, undefined, [], COLLAPSED_PLACEMENT));
  // Keep the stable side on ties, including oversized pets with no clear edge.
  if (translated && box.overlap >= translated.overlap) return { ...translated, display };
  stablePlacement = { win: state.composeWindow, key, rect: { ...pb }, box };
  return box;
}

/**
 * Where the input box is, in the stage's own coordinates, so the dialogue
 * layer stacks above it instead of under it. Only changes are sent.
 */
let sentComposeBox = "";
let placedBox = null;   // where the input box was last put, shown or not
function nestReturnBox() {
  const anchor = state.stagePetLayout;
  if (!stageHosted() || !anchor?.rect || (anchor.isCurrent && !anchor.isCurrent())) return null;
  const work = screen.getDisplayMatching(anchor.rect).workArea;
  const box = !state.composeExpanded && isComposePresented() && placedBox
    ? placedBox
    : composePlacement(anchor.rect, { ...work, y: work.y + 56, height: work.height - 56 },
      COMPOSE_PILL_SIZE, undefined, [], COLLAPSED_PLACEMENT);
  return require("../lib/bag-return").besideCompose(box);
}
function publishComposeBox(bounds) {
  const stage = state.stageWindow;
  // A parent being destroyed can lose its contents before the child closes.
  const contents = stage && !stage.isDestroyed() && stage.webContents;
  if (!contents || contents.isDestroyed?.()) { sentComposeBox = ""; return; }
  const origin = stage.getBounds();
  const rect = bounds ? { x: Math.round(bounds.x - origin.x), y: Math.round(bounds.y - origin.y),
    width: bounds.width, height: bounds.height, expanded: state.composeExpanded === true } : null;
  const key = rect ? `${rect.x},${rect.y},${rect.width},${rect.height},${rect.expanded}` : "none";
  if (key === sentComposeBox) return;
  sentComposeBox = key;
  contents.send("stage-compose-box", rect);
}

function positionComposeBesidePet({ visibleOnly = false, followCard = true, move } = {}) {
  if (!state.composeWindow || state.composeWindow.isDestroyed()) return;
  if (visibleOnly && (!state.composeWindow.isVisible() || (pendingShow && !isComposePresented()))) {
    const request = pendingShow, anchor = state.stagePetLayout;
    if (request?.win === state.composeWindow && !request.preparing && readyWindows.has(request.win) && anchor && (!anchor.isCurrent || anchor.isCurrent())) {
      pendingShow = null;
      showReadyCompose(request.win, request.focus, request.presentation);
    }
    return;
  }
  const box = composeBesidePetBounds();
  if (!box) return;
  // A requested DIP size can read back one DIP larger at fractional DPI.
  // Compare layout requests, not rounded native feedback, during movement.
  if (sizedWindow !== state.composeWindow) {
    sizedWindow = state.composeWindow;
    requestedContentSize = sizedWindow.getContentSize?.() || [];
    launcherShapeScale = null;
  }
  if (requestedContentSize[0] !== box.width || requestedContentSize[1] !== box.height) {
    sizedWindow.setContentSize(box.width, box.height);
    requestedContentSize = [box.width, box.height];
    sentPositions.delete(state.composeWindow);
  }
  const clipLauncher = stageHosted() && !state.composeExpanded && typeof sizedWindow.setShape === "function";
  const shapeScale = clipLauncher ? (box.display?.scaleFactor ?? 1) : null;
  const win = sizedWindow;
  // Chromium converts the shape to physical pixels using the HWND's current DPI.
  // A nest drag queues positions, so its shape update must wait for the batch.
  const applyShape = launcherShapeScale !== shapeScale ? () => {
    win.setShape(clipLauncher ? LAUNCHER_SHAPE : []);
    launcherShapeScale = shapeScale;
  } : undefined;
  const position = `${Math.round(box.x)},${Math.round(box.y)}`;
  if (sentPositions.get(win) !== position) {
    const x = Math.round(box.x), y = Math.round(box.y);
    if (move) move(win, x, y, screen, box.display, applyShape);
    else {
      movePetNative(win, x, y, screen, box.display);
      applyShape?.();
    }
    sentPositions.set(win, position);
  } else applyShape?.();
  const layout = { dockX: box.width / 2, placement: box.placement, tail: box.tail || null, breathInset: box.breathInset || 0,
    ...(stageHosted() && { clipLauncher: typeof sizedWindow.setShape === "function" }) };
  const key = JSON.stringify(layout);
  if (sentLayouts.get(state.composeWindow) !== key) {
    sentLayouts.set(state.composeWindow, key);
    state.composeWindow.webContents.send("compose-layout", layout);
  }
  placedBox = { x: Math.round(box.x), y: Math.round(box.y), width: box.width, height: box.height };
  if (stageHosted() && isComposePresented()) publishComposeBox(placedBox);
  if (followCard && state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
  return placedBox;
}

function closeComposeWindow() {
  if (stageHosted()) require("./stage-window").cancelComposeFollow?.();
  stablePlacement = null;
  try { require("./autonomy").notifyBusy("compose", false); } catch (_) {}
  composeExpandedByNote = false;
  const win = state.composeWindow;
  if (win && !win.isDestroyed()) {
    if (state.voiceBusy && state.voiceSurface === "compose") require("./voice").cancelVoice(state.voiceSession);
    clearTimeout(state.composeHoverCloseTimer); clearTimeout(state.composeNoteHoldTimer);
    state.composeNoteText = ""; state.composeHintText = ""; state.composeHintIsNote = false;
    state.composeVoicePin = false; state.composerHover = false; state.composeExpanded = false;
    state.composeBlurArmed = false; state.composeNoteKeepOpen = false; state.composeNoteUntilLeave = false;
    win.webContents.send("compose-hint", "");
    win.webContents.send("compose-expanded-sync", { expanded: false });
    pendingShow = null; presenters.get(win)?.cancel(); win.hide(); setComposeFlag(false); syncOutsideWatch();
    releaseUnusedLauncher(win);
  }
  publishComposeBox(null);
}

function cursorInsideWindow(win) {
  if (!isComposePresented(win)) return false;
  const p = screen.getCursorScreenPoint();
  const b = win.getBounds();
  return p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
}

function unstickHoldVoice() {
  if (state.voiceBusy && state.voiceSource === "hold") require("./voice").endVoice();
}

function wireComposeWindow(win) {
  presenters.set(win, createControlPresenter(win, appFile("renderer", "compose.html")));
  win.on("show", () => {
    sentPositions.delete(win);
    if (!win.isDestroyed() && !presenters.get(win).isPreparing()) win.webContents.send("compose-visibility", true);
  });
  win.on("hide", () => {
    stablePlacement = null; sentPositions.delete(win);
    if (stageHosted()) require("./stage-window").cancelComposeFollow?.();
    if (!win.isDestroyed()) win.webContents.send("compose-visibility", false);
  });
  win.webContents.on("did-finish-load", () => {
    if (win !== state.composeWindow || win.isDestroyed()) return;
    sentLayouts.delete(win);
    sentPositions.delete(win);
    if (readyWindows.has(win)) positionComposeBesidePet();
    win.webContents.send("compose-expanded-sync", { expanded: Boolean(state.composeExpanded) });
    win.webContents.send("compose-visibility", win.isVisible() && !presenters.get(win).isPreparing());
  });
  win.webContents.on("render-process-gone", () => { sentLayouts.delete(win); sentPositions.delete(win); });
  win.once("ready-to-show", () => {
    if (win !== state.composeWindow || win.isDestroyed()) return;
    readyWindows.add(win);
    sentLayouts.delete(win);
    positionComposeBesidePet();
    const request = pendingShow;
    if (request?.win === win) { pendingShow = null; showReadyCompose(win, request.focus, request.presentation); }
    if (state.voicePhase !== "idle") win.webContents.send("voice-state", { state: state.voicePhase, surface: state.voiceSurface, sessionId: state.voiceSession, source: state.voiceSource });
  });
  win.on("blur", () => {
    if (win !== state.composeWindow) return;
    // A click that focuses something else already landed. Closing here must
    // not be the thing that ate it — only skip clicks that are on the dock.
    if (!state.composeBlurArmed || !state.composeExpanded || state.composeVoicePin) return;
    if (isEditContextMenuOpen(win)) return;
    if (cursorInsideWindow(state.composeWindow)) return;
    closeComposeWindow();
  });
  win.on("closed", () => {
    if (win !== state.composeWindow) return;
    if (stageHosted()) require("./stage-window").cancelComposeFollow?.();
    if (pendingShow?.win === win) pendingShow = null;
    clearTimeout(state.composeHoverCloseTimer);
    clearTimeout(state.composeNoteHoldTimer);
    state.composeNoteHoldTimer = null;
    state.composeNoteText = "";
    state.composeHintText = "";
    state.composeHintIsNote = false;
    state.composeNoteKeepOpen = false;
    state.composeNoteUntilLeave = false;
    const hoverOnly = launcherOnly === win;
    launcherOnly = null;
    clearTimeout(retireLauncher);
    state.composeWindow = null;
    stablePlacement = null;
    placedBox = null;
    publishComposeBox(null);
    if (state.dailyCardWindow) require("./daily-card").scheduleDailyCard();
    sizedWindow = null;
    requestedContentSize = null;
    state.composerHover = false;
    composeExpandedByNote = false;
    state.composeExpanded = false;
    state.composeFieldHeight = 52;
    state.composeVoicePin = false;
    state.composeBlurArmed = false;
    setComposeFlag(false);
    unstickHoldVoice();
    syncOutsideWatch();
    if (!hoverOnly) setTimeout(() => prewarmComposeWindow(), 120);
  });
}

// Desktop clicks do not blur a topmost dock. Watch the button edge without
// inserting a window into the hit-test path, so the click still reaches
// whatever is underneath and the dock closes as a side effect.
let stopOutsideWatch = null;
let outsideWatchArmed = false;
let outsideArmTimer = null;

function armDismiss() {
  state.composeBlurArmed = false;
  outsideWatchArmed = false;
  clearTimeout(outsideArmTimer);
  outsideArmTimer = setTimeout(() => {
    if (!state.composeExpanded) return;
    state.composeBlurArmed = true;
    outsideWatchArmed = true;
  }, 280);
}

function outsideWatchWanted() {
  return state.composeExpanded && isComposePresented();
}

function syncOutsideWatch() {
  if (!outsideWatchWanted()) {
    outsideWatchArmed = false;
    clearTimeout(outsideArmTimer);
    if (stopOutsideWatch) {
      stopOutsideWatch();
      stopOutsideWatch = null;
    }
    return;
  }
  if (stopOutsideWatch) return;
  outsideWatchArmed = false;
  clearTimeout(outsideArmTimer);
  outsideArmTimer = setTimeout(() => {
    if (outsideWatchWanted()) outsideWatchArmed = true;
  }, 180);
  stopOutsideWatch = require("./pointer-watch").watchPresses(() => {
    if (!outsideWatchArmed || !outsideWatchWanted() || state.composeVoicePin) return;
    if (isEditContextMenuOpen(state.composeWindow)) return;
    if (cursorInsideWindow(state.composeWindow)) return;
    closeComposeWindow();
  });
}

function publishComposeExpanded(expanded) {
  const win = state.composeWindow;
  if (!win || win.isDestroyed()) return;
  win.webContents.send("compose-expanded-sync", { expanded: Boolean(expanded) });
  positionComposeBesidePet();
  syncOutsideWatch();
}

function collapseNoteForcedExpand() {
  if (!composeExpandedByNote || state.composeNoteKeepOpen) return;
  composeExpandedByNote = false;
  state.composeExpanded = false;
  publishComposeExpanded(false);
}

function cancelComposeNoteHold() {
  const expiredNote = state.composeNoteText;
  clearTimeout(state.composeNoteHoldTimer);
  state.composeNoteHoldTimer = null;
  state.composeNoteUntilLeave = false;
  state.composeNoteText = "";
  if (state.composeHintIsNote) state.composeHintText = "";
  state.composeHintIsNote = false;
  // The renderer must remove the same note before the content height shrinks.
  // Otherwise the old hint pushes the input below a 68px native viewport.
  if (expiredNote && state.composeWindow && !state.composeWindow.isDestroyed()) {
    state.composeWindow.webContents.send("compose-note", { text: "", expiredNote });
  }
  collapseNoteForcedExpand();
  positionComposeBesidePet();
  composeExpandedByNote = false;
  state.composeNoteKeepOpen = false;
}

function markComposeInteraction() {
  launcherOnly = null;
  if (state.composeNoteText) state.composeNoteKeepOpen = true;
  composeExpandedByNote = false;
}

function holdComposeForNote(note) {
  const text = String(note || "");
  if (!text) return;
  if (!state.composeNoteText) {
    state.composeNoteKeepOpen = Boolean(state.composeExpanded) && !composeExpandedByNote;
  }
  clearTimeout(state.composeHoverCloseTimer);
  clearTimeout(state.composeNoteHoldTimer);
  state.composeVoicePin = true;
  state.composeNoteUntilLeave = false;
  state.composeNoteText = text;
  state.composeHintText = text;
  state.composeHintIsNote = true;
  if (!state.composeExpanded) composeExpandedByNote = true;
  launcherOnly = null;
  state.composeExpanded = true;
  if (state.composeWindow && !state.composeWindow.isDestroyed()) {
    if (!state.composeWindow.isVisible() || pendingShow) showReadyCompose(state.composeWindow, false);
    else {
      positionComposeBesidePet();
      state.composeWindow.webContents.send("compose-note", { text });
    }
    syncOutsideWatch();
  }
  const wait = require("../lib/note-layout").holdMs(text);
  state.composeNoteHoldTimer = setTimeout(() => releaseComposeNoteHold(), wait);
}

function clearComposeNoteKeepingInput() {
  const expiredNote = state.composeNoteText;
  state.composeNoteKeepOpen = false;
  state.composeNoteUntilLeave = false;
  state.composeNoteText = "";
  if (state.composeHintIsNote) state.composeHintText = "";
  state.composeHintIsNote = false;
  if (state.composeWindow && !state.composeWindow.isDestroyed()) {
    state.composeWindow.webContents.send("compose-note", { text: "", expiredNote });
    positionComposeBesidePet();
    syncOutsideWatch();
  }
}

function releaseComposeNoteHold() {
  clearTimeout(state.composeNoteHoldTimer);
  state.composeNoteHoldTimer = null;
  state.composeVoicePin = false;
  if (state.composeNoteKeepOpen) {
    composeExpandedByNote = false;
    clearComposeNoteKeepingInput();
    return;
  }
  if (deferComposeHoverClose() || state.composerHover || state.petComposeHover || cursorInsideWindow(state.composeWindow)) {
    state.composeNoteUntilLeave = true;
    return;
  }
  collapseNoteForcedExpand();
  closeComposeWindow();
}

function deferComposeHoverClose() {
  const win = state.composeWindow;
  return deferUntilEditContextMenuCloses(win, () => {
    if (win !== state.composeWindow || !win.isVisible()) return;
    if (state.petComposeHover || state.composerHover || cursorInsideWindow(win)) return;
    pointerLeftCompose();
  });
}

function pointerLeftCompose() {
  if (deferComposeHoverClose()) return;
  if (state.composeNoteUntilLeave) {
    if (state.composeNoteKeepOpen) {
      composeExpandedByNote = false;
      clearComposeNoteKeepingInput();
      return;
    }
    state.composeNoteUntilLeave = false;
    collapseNoteForcedExpand();
    closeComposeWindow();
    return;
  }
  scheduleComposeHoverClose();
}

/** Drops a launcher that is not on screen yet. */
function cancelPendingLauncher() {
  const win = state.composeWindow;
  if (win.isVisible() && !presenters.get(win)?.isPreparing()) return false;
  if (pendingShow?.win === win && !pendingShow.focus) {
    pendingShow = null;
    presenters.get(win)?.cancel();
  }
  releaseUnusedLauncher(win);
  return true;
}

/** Pickup and double click dismiss the round launcher at once. Returns false for an open input bar, note or recording,
 * which take the ordinary leave path: it keeps them, except a note that only waits for the pointer to leave. */
function hideLauncher() {
  if (state.composeExpanded || state.composeVoicePin || state.composeNoteUntilLeave) return false;
  clearTimeout(state.composeHoverCloseTimer);
  const win = state.composeWindow;
  if (win && !win.isDestroyed() && !cancelPendingLauncher()) closeComposeWindow();
  return true;
}

function scheduleComposeHoverClose() {
  clearTimeout(state.composeHoverCloseTimer);
  if (deferComposeHoverClose()) return;
  if (state.petComposeHover || state.composerHover) return;
  if (state.composeExpanded || state.composeVoicePin) return;
  if (!state.composeWindow || state.composeWindow.isDestroyed()) return;
  if (!state.composeWindow.isVisible() && !pendingShow) return releaseUnusedLauncher(state.composeWindow);
  const win = state.composeWindow;
  state.composeHoverCloseTimer = setTimeout(() => {
    if (win !== state.composeWindow || win.isDestroyed()) return;
    if (deferComposeHoverClose() ||
        state.petComposeHover || state.composerHover || state.composeExpanded || state.composeVoicePin) {
      return;
    }
    if (cancelPendingLauncher()) return;
    // Transparent corners and covering windows can prevent both DOM enter and leave.
    if (cursorInsideWindow(win)) return scheduleComposeHoverClose();
    closeComposeWindow();
  }, COMPOSE_HOVER_CLOSE_MS);
}

/** The pet is on screen in the old pet window or on the stage. */
function petHostLive() {
  return Boolean((state.petWindow && !state.petWindow.isDestroyed()) || (state.stageWindow && !state.stageWindow.isDestroyed()));
}

function prewarmComposeWindow() {
  if (state.composeWindow && !state.composeWindow.isDestroyed()) return;
  if (!petHostLive()) return;
  composeExpandedByNote = false;
  state.composeExpanded = false;
  const box = composeBesidePetBounds();
  if (!box) return;
  state.composeWindow = new BrowserWindow({
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    parent: stageHosted() ? state.stageWindow : undefined,
    frame: false,
    transparent: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    show: false,
    webPreferences: browserWebPreferences(),
  });
  hardenWindow(state.composeWindow);
  state.composeWindow.setAlwaysOnTop(true, "screen-saver");
  wireComposeWindow(state.composeWindow);
  state.composeWindow.loadFile(appFile("renderer", "compose.html"));
}

function requestComposeExpand() {
  markComposeInteraction();
  state.composeExpanded = true;
  try { require("./autonomy").notifyBusy("compose", true); } catch (_) {}
  try { require("./autonomy").notifyActivity("typing"); } catch (_) {}
}

function openComposeWindow({ focus = true, expand = focus } = {}) {
  if (!desktopPresentation()) return;
  // Hover and voice updates must leave an open menu's focus alone.
  // Only an explicit request to type dismisses the menu and activates a window.
  if (focus) require("./windows").closePetMenu();
  if (!petHostLive()) return;
  const host = require("./pet-host"), pet = host.petHost(state);
  if (focus) host.showPet({ activate: true, state });
  else if (pet && !pet.isVisible()) host.showPet({ state });
  if (state.composeWindow && !state.composeWindow.isDestroyed()) {
    if (focus) requestComposeExpand();
    else if (expand) state.composeExpanded = true;
    showReadyCompose(state.composeWindow, focus);
    return;
  }
  composeExpandedByNote = false;
  state.composeExpanded = Boolean(expand);
  const box = composeBesidePetBounds() || {
    x: 80,
    y: 80,
    width: COMPOSE_SIZE.width,
    height: COMPOSE_SIZE.height,
  };
  state.composeWindow = new BrowserWindow({
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    parent: stageHosted() ? state.stageWindow : undefined,
    frame: false,
    transparent: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    show: false,
    webPreferences: browserWebPreferences(),
  });
  hardenWindow(state.composeWindow);
  state.composeWindow.setAlwaysOnTop(true, "screen-saver");
  wireComposeWindow(state.composeWindow);
  state.composeWindow.loadFile(appFile("renderer", "compose.html"));
  launcherOnly = !focus && !expand && stageHosted() ? state.composeWindow : null;
  showReadyCompose(state.composeWindow, focus);
}

/** Restore the current obstacle after showing the input, preserving deduplication. */
function republishComposeBox() {
  if (stageHosted() && isComposePresented()) publishComposeBox(placedBox);
}

/** The stage page was reloaded: it knows nothing yet, so say where the input box is again. */
function resendComposeBox() {
  sentComposeBox = "";
  if (stageHosted() && isComposePresented()) publishComposeBox(placedBox);
}

function disposeComposeWindow() {
  closeComposeWindow();
  const win = state.composeWindow;
  if (win && !win.isDestroyed()) win.close();
}

module.exports = {
  hideLauncher,
  nestReturnBox,
  isComposePresented,
  resendComposeBox,
  republishComposeBox,
  publishComposeBox,
  COMPOSE_SIZE,
  COMPOSE_PILL_SIZE,
  COMPOSE_HOVER_CLOSE_MS,
  setComposeFieldHeight,
  positionComposeBesidePet,
  closeComposeWindow,
  disposeComposeWindow,
  syncOutsideWatch,
  armDismiss,
  scheduleComposeHoverClose,
  holdComposeForNote,
  cancelComposeNoteHold,
  markComposeInteraction,
  releaseComposeNoteHold,
  pointerLeftCompose,
  prewarmComposeWindow,
  openComposeWindow,
  unstickHoldVoice,
};
