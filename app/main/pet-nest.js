"use strict";
const fs = require("node:fs");
const BagReturn = require("../lib/bag-return");
const { BrowserWindow, screen } = require("electron");
const { appFile, state, saveSettings } = require("./state");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { rendererSize } = require("../lib/pet-geometry");
const { nestTarget, NEST_ART } = require("../lib/pet-nest-geometry");
const { releaseVelocity, stepFlight } = require("../lib/pet-motion");
const { movePetNative, movePetNativeBatch, placePetWindowBehind } = require("../lib/pet-native-position");
const { t } = require("../lib/i18n");
const { createInputChildRestorer } = require("../lib/stage-input-child");
const inputChild = createInputChildRestorer();

function attachNest({ runtime, getStage }) {
  const hasArt = fs.existsSync(appFile("assets", "props", "nest.png"));
  let win, ready = false, settings, eligible = false, size, published;
  let drag, fall, frame, pendingDrop;
  let frameClock = null;
  const stage = () => {
    const value = getStage();
    return value && !value.isDestroyed() ? value : null;
  };
  function target(bounds) {
    const owner = stage();
    const next = ready && win?.isVisible() && owner ? nestTarget(bounds || win.getBounds(), owner.getBounds()) : null;
    return next && (drag || (fall && !fall.body.resting)) ? { ...next, moving: true } : next;
  }
  function publish(force = false, { follow = false, placement } = {}) {
    const moves = placement ? [{ win, x: placement.bounds.x, y: placement.bounds.y, display: placement.display }] : null;
    const queueMove = moves && ((win, x, y, _screen, display, afterMove) => moves.push({ win, x, y, display, afterMove }));
    const owner = stage();
    const canPublish = owner && !owner.webContents.isDestroyed() && !owner.webContents.isLoading();
    const next = canPublish ? target(placement?.bounds) : null;
    const signature = JSON.stringify(next);
    const changed = canPublish && (force || published?.owner !== owner || published.signature !== signature);
    if (changed) require("./stage-window").moveNestSeat(owner, next, follow, queueMove || undefined);
    if (moves) {
      movePetNativeBatch(moves, screen);
      for (const { afterMove } of moves) afterMove?.();
    }
    if (!changed) return;
    published = { owner, signature };
    owner.webContents.send("stage-nest", next);
    runtime.tree?.nestChanged(next);
  }
  const workArea = () => stage()?.getBounds() || screen.getPrimaryDisplay().workArea;
  function desiredBounds() {
    const area = workArea();
    const width = Math.min(area.width, size.width), height = Math.min(area.height, size.height);
    const position = drag || fall ? win.getBounds() : settings.nestPosition;
    const floor = area.y + area.height - height;
    const preferredX = position?.x ?? area.x + Math.round(area.width * .26 - width / 2);
    const x = Math.min(area.x + area.width - width, Math.max(area.x, preferredX));
    const y = drag || fall ? Math.min(floor, Math.max(area.y, position.y)) : floor;
    return { x, y, width, height };
  }
  function stackBehindPet() {
    const owner = stage();
    if (!win?.isVisible() || !owner?.isVisible()) return;
    const onTop = owner.isAlwaysOnTop();
    if (win.isAlwaysOnTop() !== onTop) win.setAlwaysOnTop(onTop, "floating");
    // The stage draws the roof foreground and the food dock. Compose is
    // owned by the stage, so placing the nest below it also keeps chat above.
    placePetWindowBehind(win, owner);
  }
  function showReturnHint(hint = null) {
    const owner = drag?.hintWindow;
    if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed() && !owner.webContents.isLoading())
      owner.webContents.send("nest-return-hint", hint);
  }
  function stopMotion() {
    clearImmediate(frame);
    frame = null;
    drag?.returning.finish();
    drag?.unwatch?.();
    drag = fall = null;
    setFrameClock(null);
  }
  function setFrameClock(contents) {
    if (frameClock === contents) return;
    if (frameClock && !frameClock.isDestroyed()) frameClock.send("nest-frame-clock", false);
    frameClock = contents;
    if (contents && !contents.isDestroyed()) contents.send("nest-frame-clock", true);
  }
  function queueFrame() {
    if (frame != null) return;
    const window = win;
    const pending = setImmediate(() => {
      if (frame !== pending) return;
      frame = null;
      if (win !== window || !window.isVisible() || stage() !== (drag || fall)?.owner) { stopMotion(); return; }
      if (drag) {
        moveDraggedNest(drag.fromCursor && !drag.ending ? screen.getCursorScreenPoint() : drag.point);
        if (drag.ending) finishDrag(true);
      } else if (fall) {
        stepFall(window);
      }
    });
    frame = pending;
  }
  function saveLanding(window) {
    const { x, y } = window.getBounds(), saved = settings.nestPosition;
    if (saved?.x === x && saved?.y === y) return;
    try { settings = saveSettings({ nestPosition: { x, y } }); }
    catch (error) {
      require("./user-data-notice").reportSettingsSaveFailureDialog(error, {
        showMessageBox: options => require("electron").dialog.showMessageBox(options),
      });
    }
  }
  function startFall(window, velocity) {
    const bounds = window.getBounds();
    const area = workArea(), display = screen.getDisplayMatching(area);
    fall = { body: { x: bounds.x, y: bounds.y, ...velocity }, owner: stage(), area, display, at: performance.now() };
    setFrameClock(window.webContents);
  }
  function stepFall(window) {
    const { area, display, at } = fall;
    const now = performance.now();
    const current = window.getBounds();
    const limits = { left: area.x, right: area.x + area.width - current.width,
      top: area.y, floor: area.y + area.height - current.height };
    const body = fall.body = stepFlight(fall.body, limits, (now - at) / 1000);
    fall.at = now;
    const x = Math.round(body.x), y = Math.round(body.y);
    const placement = x !== current.x || y !== current.y ? { bounds: { ...current, x, y }, display } : null;
    publish(false, { follow: true, placement });
    if (body.resting) {
      saveLanding(window);
      fall = null;
      setFrameClock(null);
    }
  }
  function moveDraggedNest(point) {
    const { bounds, area, display, start, samples } = drag;
    const x = Math.round(Math.min(area.x + area.width - bounds.width, Math.max(area.x, bounds.x + point.x - start.x)));
    const y = Math.round(Math.min(area.y + area.height - bounds.height, Math.max(area.y, bounds.y + point.y - start.y)));
    const current = win.getBounds();
    if (x !== current.x || y !== current.y) {
      const now = performance.now();
      samples.push({ t: now, dt: (now - drag.at) / 1000, dx: x - current.x, dy: y - current.y });
      while (samples[0] && now - samples[0].t > 120) samples.shift();
      drag.at = now;
      publish(false, { follow: true, placement: { bounds: { ...current, x, y }, display } });
    } else if (!drag.started) {
      publish(false, { follow: true });
    }
    drag.started = true;
    if (!drag.ending) drag.returning.move(point);
  }
  function finishDrag(drop) {
    const result = drag.returning.finish(drop ? drag.point : null);
    const velocity = drop ? releaseVelocity(drag.samples, performance.now()) : { vx: 0, vy: 0 };
    drag.unwatch?.();
    drag = null;
    if (result === "return" && changeVisibility(false)) { setFrameClock(null); return; }
    startFall(win, velocity);
  }
  function cancelDrag() {
    clearImmediate(frame);
    frame = null;
    if (!win || win.isDestroyed() || !win.isVisible() || stage() !== drag.owner) stopMotion();
    else finishDrag(false);
  }
  // The hidden stage can no longer send authenticated pointer messages. End
  // its gesture here without revoking a drag owned by the independent nest.
  function watchStageDrag(current) {
    const { owner, sender } = current;
    const cancel = () => {
      if (drag === current && !current.ending) cancelDrag();
    };
    owner.on("hide", cancel);
    sender.on("did-start-loading", cancel);
    sender.on("render-process-gone", cancel);
    sender.on("destroyed", cancel);
    current.unwatch = () => {
      owner.removeListener("hide", cancel);
      sender.removeListener("did-start-loading", cancel);
      sender.removeListener("render-process-gone", cancel);
      sender.removeListener("destroyed", cancel);
    };
  }
  function beginDrag(start, fromCursor, gesture, sender, sourceFrame) {
    const area = workArea();
    stopMotion();
    const wallpaper = runtime.space?.snapshot()?.activeSurface === "wallpaper";
    const bag = !wallpaper && require("./compose").nestReturnBox();
    const hintWindow = wallpaper ? state.wallpaperInputWindow : bag ? stage() : null;
    const local = BagReturn.targets(bag);
    const returning = BagReturn.begin({
      read: () => wallpaper ? runtime.food?.bagTargets() ?? [] : local,
      hint: value => showReturnHint(value && bag ? { ...value, x: bag.x - area.x, y: bag.y - area.y } : value),
    });
    drag = { bounds: win.getBounds(), owner: stage(), area, display: screen.getDisplayMatching(area),
      start, at: performance.now(), samples: [], returning, hintWindow, fromCursor,
      gesture, sender, sourceFrame };
    if (sender === drag.owner.webContents) watchStageDrag(drag);
    // Touch and pen supply their own points. Mouse drags sample the screen cursor.
    setFrameClock(fromCursor ? win.webContents : sender);
  }
  function pointer(event, payload) {
    const owner = stage(), sender = event?.sender, sourceFrame = event?.senderFrame;
    if (!ready || !win?.isVisible() || !owner || !sourceFrame || sourceFrame !== sender?.mainFrame ||
        (sender !== win.webContents && (sender !== owner.webContents || !owner.isVisible()))) return;
    const { type, x, y, pointerType, gesture } = payload || {};
    if (type === "frame") {
      if (sender !== frameClock || drag?.ending) return;
      if (drag && !drag.fromCursor) {
        if (drag.sourceFrame !== sourceFrame || drag.gesture !== gesture || ![x, y].every(Number.isFinite)) return;
        drag.point = { x, y };
      }
      queueFrame();
      return;
    }
    if (!Number.isSafeInteger(gesture) || gesture < 1) return;
    if (type === "start") {
      const { startX, startY } = payload;
      if (![startX, startY].every(Number.isFinite) || !["mouse", "touch", "pen"].includes(pointerType)) return;
      if (drag) {
        if (!drag.ending || (drag.sourceFrame === sourceFrame && gesture <= drag.gesture)) return;
        clearImmediate(frame);
        frame = null;
        moveDraggedNest(drag.point);
        finishDrag(true);
        if (!settings.nestVisible || !win?.isVisible()) return;
      }
      beginDrag({ x: startX, y: startY }, pointerType === "mouse", gesture, sender, sourceFrame);
    } else if (drag?.sender !== sender || drag.sourceFrame !== sourceFrame || drag.gesture !== gesture || drag.ending) {
      return;
    } else if (type === "end" && [x, y].every(Number.isFinite)) {
      drag.point = { x, y };
      drag.ending = true;
      queueFrame();
    } else if (type === "cancel") {
      cancelDrag();
    }
  }
  function create() {
    const initial = desiredBounds();
    const window = new BrowserWindow({ ...initial, show: false, frame: false, transparent: true,
      backgroundColor: "#00000000", hasShadow: false, focusable: false, resizable: false,
      minimizable: false, maximizable: false, skipTaskbar: true, fullscreenable: false, type: "toolbar",
      webPreferences: { ...browserWebPreferences(), backgroundThrottling: false } });
    win = window;
    hardenWindow(window, { rendererRecovery: false });
    window.on("closed", () => {
      if (win !== window) return;
      stopMotion();
      win = null;
      ready = false;
      publish();
    });
    window.webContents.on("render-process-gone", () => { if (win === window) window.destroy(); });
    window.webContents.on("did-finish-load", () => {
      if (win !== window) return;
      ready = true;
      refresh();
    });
    window.loadFile(appFile("renderer", "pet-nest.html")).catch(error => console.warn("desktop nest:", error.message));
  }
  function refresh() {
    if (!hasArt) return;
    const snapshot = runtime.space?.snapshot();
    if (!eligible || !settings.nestVisible || !snapshot?.allowed.desktop || state.hiddenByFullscreen || !stage()) {
      if (!eligible || !settings.nestVisible) pendingDrop = null;
      stopMotion();
      if (win?.isVisible()) win.hide();
      publish();
      return;
    }
    if (!win) create();
    if (!ready) return;
    const bounds = desiredBounds(), current = win.getBounds();
    if (Object.keys(bounds).some(key => current[key] !== bounds[key])) win.setBounds(bounds);
    const onTop = stage().isAlwaysOnTop();
    const topChanged = win.isAlwaysOnTop() !== onTop;
    if (topChanged) win.setAlwaysOnTop(onTop, "floating");
    if (!win.isVisible()) {
      win.showInactive();
      inputChild.restore(win);
      stackBehindPet();
    } else if (topChanged) stackBehindPet();
    if (pendingDrop) {
      const { x, y, vx, vy } = pendingDrop;
      pendingDrop = null;
      const area = workArea();
      const left = Math.round(Math.min(area.x + area.width - bounds.width, Math.max(area.x, x - bounds.width / 2)));
      const top = Math.round(Math.min(area.y + area.height - bounds.height, Math.max(area.y, y - bounds.height / 2)));
      if (left !== bounds.x || top !== bounds.y) movePetNative(win, left, top, screen, screen.getDisplayMatching(area));
      startFall(win, { vx, vy });
    }
    publish();
  }
  function changeVisibility(visible) {
    try {
      settings = saveSettings({ nestVisible: visible });
      return true;
    } catch (error) {
      require("./user-data-notice").reportSettingsSaveFailureDialog(error, {
        showMessageBox: options => require("electron").dialog.showMessageBox(options),
      });
      return false;
    }
  }
  function place(point) {
    if (!hasArt || !eligible || settings.nestVisible || !stage() || state.hiddenByFullscreen) return false;
    pendingDrop = point;
    if (changeVisibility(true)) return true;
    pendingDrop = null;
    return false;
  }
  function bagItem() {
    if (!hasArt || !eligible) return null;
    const deployed = Boolean(settings.nestVisible);
    return { id: "nest", kind: "nest", icon: "nest.png", name: t("food.nest.name"), count: null,
      description: t(deployed ? "food.nest.return" : "food.nest.place"), deployed };
  }
  function update(pack, nextSettings) {
    eligible = pack?.kind === "pet" && Boolean(pack.behaviorTree);
    settings = nextSettings;
    const scaled = rendererSize(pack?.size, settings.petScale);
    const width = Math.max(48, Math.round(scaled.width * 1.34));
    size = { width, height: Math.round(width * NEST_ART.height / NEST_ART.width) };
    refresh();
  }
  return { update, refresh, target, publish, stackBehindPet, place, bagItem, pointer, canShow: () => hasArt && eligible,
    stop() {
      eligible = false;
      pendingDrop = null;
      if (win && !win.isDestroyed()) win.destroy();
    } };
}

module.exports = { attachNest };
