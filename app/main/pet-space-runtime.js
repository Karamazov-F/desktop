"use strict";
const { createPetSpace } = require("./pet-space");
const { createPetPresentation } = require("./pet-presentation");
const surfacesModule = require("./pet-surfaces");
const { createPetDisplayNotice, displayFailure, displayNoticeTitle } = require("./pet-display-notice");
const { PRODUCT_NAME } = require("../lib/brand");
const { t, tOr } = require("../lib/i18n");

let active = null;
// Constructing this object installs nothing.
// Enable supplies successful settings/pack snapshots, two real host definitions,
// the unique life adapter, and calls hostChanged after creating/replacing a host.
function createPetSpaceRuntime(options) {
  let space = null, surfaces = null, presentation = null, queue = null, unsubscribe, releaseNotice;
  let presentationBlocked = false;
  const hosts = new Map();
  let packId = options.initial?.packId || null;
  const display = (kind, resolved = false, text = "", epoch = space?.snapshot().epoch, message) => {
    try { options.displayNotice?.({ kind, packId, epoch, text, resolved, ...(message && { message }) }); }
    catch (error) { console.warn("pet display notice delivery failed", error); }
  };
  const definitions = {
    pet: { hasProps: () => api.food?.onStage?.() === true || api.play?.onStage?.() === true, ...options.desktop },
    wallpaper: options.wallpaper,
  };
  const available = () => ({ hasDesktop: hosts.get("pet")?.isReady() === true,
    wallpaperAvailable: hosts.get("wallpaper")?.isReady() === true });
  function publishNotices() {
    return queue ? queue.flushCorruptNotice() : false;
  }
  function showNotice(text) {
    // canShowNotice must be provided by boot; absent means never deliver.
    if (!options.canShowNotice?.()) return false;
    if (options.showNotice) return Promise.resolve(options.showNotice(text));
    return require("electron").dialog.showMessageBox({ type: "warning", title: displayNoticeTitle(),
      message: tOr("display.recovery_title", { app: PRODUCT_NAME }, "Check that {app} is running properly"),
      detail: text, buttons: [tOr("common.ok", undefined, "Got it")], noLink: true }).then(() => true);
  }
  function reconcile(input = {}) {
    if (!space) return { ok: false, reason: "inactive" };
    if (Object.hasOwn(input, "packId")) packId = input.packId;
    return space.reconcile({ ...input, ...available() });
  }
  function refreshWallpaperBackground(row) {
    if (!space || !surfaces) return;
    const { travel, activeSurface, epoch } = space.snapshot();
    // A reloaded wallpaper can safely restore its background after the journey releases its windows.
    row.backgroundAfterTravel = Boolean(travel && row.isReady());
    if (travel || activeSurface === "wallpaper") return;
    // Presentation owns clearing: refresh only the background when the pet is
    // visible, or reacquire with a fresh generation while ownership is pending.
    // The !visible branch absorbs errors internally via notify(); the catch below
    // handles background clear rejections when the pet is already visible.
    const request = {};
    row.backgroundRequest = request;
    let clear;
    try { clear = presentation.refreshBackground("wallpaper"); }
    catch (error) { clear = Promise.reject(error); }
    row.background = Promise.resolve(clear).then(() => {
      if (space && hosts.get("wallpaper") === row && row.backgroundRequest === request &&
          space.snapshot().epoch === epoch && presentation.presentation()?.isCurrent()) display("clear", true);
    }).catch(error => {
      if (!space || hosts.get("wallpaper") !== row || row.backgroundRequest !== request ||
          !row.isReady() || space.snapshot().epoch !== epoch || space.snapshot().activeSurface === "wallpaper" ||
          ["superseded", "stopped"].includes(error.message)) return;
      const { text, message } = displayFailure("clear");
      display("clear", false, text, epoch, message);
    });
  }
  function hostChanged(endpoint) {
    const definition = definitions[endpoint];
    if (!definition || !queue) return;
    const win = definition.getWindow(), previous = hosts.get(endpoint);
    if (previous?.win === win) return;
    previous?.detach();
    api.positionMotion?.hostLost(endpoint);
    api.windowPerch?.hostLost(endpoint);
    const wc = win?.webContents, removers = [];
    if (endpoint === space?.snapshot().activeSurface) api.tree?.reset();
    const live = () => win && !win.isDestroyed() && !wc.isDestroyed?.() && wc.mainFrame &&
      surfacesModule.normalizePageURL(wc.getURL()) === surfacesModule.normalizePageURL(definition.page);
    const row = { win, frame: wc?.mainFrame, ready: Boolean(live() && wc.isLoading?.() === false),
      isReady: () => row.ready && live() && wc.mainFrame === row.frame,
      detach: () => removers.forEach(remove => remove()) };
    hosts.set(endpoint, row);
    if (previous) api.travelHostLost?.(endpoint);
    function syncInactiveDesktop() {
      if (endpoint !== "pet" || !definition.hasProps || !space || space.snapshot().travel || space.snapshot().activeSurface === "pet") return;
      if (row.isReady()) void presentation.refreshBackground("pet").catch(() => {});
      else surfaces.syncDesktopProps();
    }
    const update = ready => {
      if (!space || hosts.get(endpoint) !== row) return;
      const wasReady = row.ready, oldFrame = row.frame;
      row.ready = Boolean(ready && live()); row.frame = row.ready ? wc.mainFrame : null;
      if (!row.ready || oldFrame !== row.frame) {
        api.positionMotion?.hostLost(endpoint);
        api.windowPerch?.hostLost(endpoint);
        if (endpoint === space.snapshot().activeSurface) api.tree?.reset();
      }
      reconcile({ reason: "availability" });
      if (oldFrame && oldFrame !== row.frame) api.travelHostLost?.(endpoint);
      if (wasReady !== row.ready || oldFrame !== row.frame) {
        if (endpoint === "wallpaper") refreshWallpaperBackground(row);
        else syncInactiveDesktop();
      }
    };
    const listen = (emitter, event, callback) => {
      emitter?.on(event, callback); removers.push(() => emitter?.removeListener(event, callback));
    };
    // First paint can precede script/listener installation; only completed
    // document loading establishes that this page can receive clear commands.
    listen(wc, "did-finish-load", () => update(true));
    for (const event of ["did-start-loading", "render-process-gone", "destroyed"]) listen(wc, event, () => update(false));
    listen(win, "closed", () => update(false));
    listen(win, "hide", () => api.tree?.presentationChanged());
    if (space && !reconcile({ reason: "availability" }).changed && row.ready &&
        endpoint === space.snapshot().activeSurface) presentation?.refresh({ force: true });
    if (endpoint === "wallpaper") refreshWallpaperBackground(row);
    else syncInactiveDesktop();
  }
  function start() {
    if (space) return api;
    queue = options.noticeQueue || require("../lib/settings");
    releaseNotice = queue.registerCorruptNotice(showNotice);
    hostChanged("pet"); hostChanged("wallpaper");
    const notify = text => queue.reportDataRecovery(text);
    space = createPetSpace({ ...options.initial, ...available(), file: options.file, io: options.io, notify });
    const surfaceDefinition = endpoint => ({ ...definitions[endpoint],
      isReady: () => hosts.get(endpoint)?.isReady() === true &&
        hosts.get(endpoint).win === definitions[endpoint].getWindow() });
    surfaces = surfacesModule.start({ space, desktop: surfaceDefinition("pet"), wallpaper: surfaceDefinition("wallpaper"),
      timers: options.timers, now: options.now, timeoutMs: options.timeoutMs });
    presentation = createPetPresentation({ space, adapters: surfaces.adapters, life: options.life,
      dailyCard: options.dailyCard, notify: (text, source) => {
        if (source?.kind) display(source.kind, false, text, source.epoch, source.message);
        else notify(text);
      }, displayResolved: kind => display(kind, true), changed: options.presentationChanged, timers: options.timers });
    unsubscribe = space.onChanged(event => {
      options.broadcast?.(event.after);
      api.tree?.spaceChanged(event);
      api.travelChanged?.(event);
      const wallpaper = hosts.get("wallpaper");
      if (event.before.travel && !event.after.travel && wallpaper?.backgroundAfterTravel) refreshWallpaperBackground(wallpaper);
      if (event.before.epoch !== event.after.epoch || event.before.travel && !event.after.travel) {
        const policy = options.travelObservation?.(event.after.space);
        if (policy && policy.blocked !== presentationBlocked) {
          presentationBlocked = policy.blocked;
          presentation.refresh({ blocked: policy.blocked });
        }
      }
      api.positionMotion?.invalidate();
      api.windowPerch?.invalidate();
      api.nest?.refresh();
      api.food?.changed();
      api.play?.publish();
    });
    options.broadcast?.(space.snapshot());
    return api;
  }
  function stop() {
    if (!space) return;
    api.play?.dispose();
    api.quiet?.stop();
    api.scriptSchedule?.stop();
    api.tree?.reset();
    api.tree?.flushScriptState?.();
    api.nest?.stop();
    api.stopTravel?.();
    api.windowPerch?.stop();
    api.positionMotion?.stop();
    unsubscribe();
    for (const row of hosts.values()) row.detach();
    hosts.clear(); presentation.stop(); surfaces.stop();
    releaseNotice(); releaseNotice = null; queue = null; space = null;
  }
  const api = { start, stop, reconcile, hostChanged, publishNotices, get space() { return space; },
    holdTravel: (...args) => surfaces?.holdTravel(...args),
    releaseTravel: id => surfaces?.releaseTravel(id),
    dropTravelWallpaper(id, host) {
      const travel = space?.snapshot().travel;
      if (travel?.id !== id || travel.from !== "wallpaper") return;
      const current = hosts.get("wallpaper");
      // A timed-out document remains unavailable until the normal load lifecycle.
      if (current?.win === host.win && current.frame === host.frame) current.ready = false;
      surfaces.dropTravelWallpaper(id);
      reconcile({ reason: "availability" });
      // At full cover the ownership update may already be waiting for this ACK.
      if (travel.phase === "enter") presentation.refresh({ force: true });
    },
    ownsTravelReport: (endpoint, event) => {
      const row = hosts.get(endpoint);
      return row?.isReady() && event.sender === row.win.webContents && event.senderFrame === row.frame;
    },
    syncDesktopProps: () => surfaces?.syncDesktopProps(),
    wallpaperObserved(blocked) {
      if (blocked !== presentationBlocked) api.refresh({ blocked });
      api.travelObservationChanged?.();
    },
    refresh: policy => {
      const location = space?.snapshot(), travel = location?.travel;
      if (travel) {
        const observed = policy?.blocked && options.travelObservation?.(location.space);
        if (observed?.hideDesktop || observed?.fullscreen) api.finishTravel?.({ immediate: true });
        else if (typeof policy?.blocked !== "boolean" ||
          !(travel.phase === "enter" && travel.to === "wallpaper" || api.preparingWallpaperExit?.())) return;
      }
      if (typeof policy?.blocked === "boolean") presentationBlocked = policy.blocked;
      if (policy?.blocked) api.tree?.presentationBlocked();
      api.nest?.refresh();
      return presentation?.refresh(policy);
    },
    presentation: () => presentation?.presentation() || null,
    settled: () => Promise.all([presentation?.settled(), hosts.get("wallpaper")?.background]),
    confirm: (event, payload) => space ? surfaces.confirm(event, payload) : { ok: false, reason: "inactive" } };
  return api;
}
function start(options) { active ||= createPetSpaceRuntime(options); active.start(); return active; }
function stop() { active?.stop(); active = null; }
function route(payload) {
  if (active?.space?.snapshot().travel) {
    const errorKey = "pet.travel.in_progress";
    return { ok: false, reason: "moving", error: t(errorKey), ...(payload?.menuFeedback && { errorKey }) };
  }
  return active?.router?.route(payload) || { ok: false, reason: "inactive" };
}
let resourceRevision = 0;
function context(pack, settings) {
  return { packId: pack?.id || null, hasWallpaper: Boolean(pack?.wallpaper), settings,
    resourceVersion: `${pack?.resourcePackId || pack?.id}:${pack?.dir}:${pack?.version}:${resourceRevision}` };
}
function reconcileCurrent(settings, reason = "settings", replaced = false, preparedPack) {
  const api = require("./state");
  const pack = preparedPack === undefined ? api.currentPack() : preparedPack;
  if (replaced) resourceRevision++;
  // Prepare even when the space runtime is not active yet so a role/card change
  // before boot (or after stop) cannot leave report writing under a stale id.
  require("./behavior-log").prepareActivePack(pack?.id || null);
  if (!active) return;
  settings ||= api.loadSettings();
  active.setPack?.(pack, settings, replaced);
  require("./pet-life").getActive()?.setRole(pack?.id || null);
  return active.reconcile({ ...context(pack, settings), reason });
}
function startFromBoot({ canShowNotice }) {
  const { pathToFileURL } = require("node:url"), path = require("node:path");
  const api = require("./state"), host = require("./pet-host");
  let routedPack = api.currentPack(), routedSettings = api.loadSettings();
  // Prepare before pet-life.start() so any paint/record during boot cannot be dropped as reason:"pack".
  require("./behavior-log").prepareActivePack(routedPack?.id || null);
  const life = require("./pet-life").start();
  const getWindow = () => host.petHost(api.state), getWallpaper = () => api.state.wallpaperWindow;
  const revoke = surface => {
    if (surface === "pet") {
      require("./stage-window").releaseStageMouse();
      require("./pet-window").stopPetMotion(); require("./compose").closeComposeWindow();
    }
    else {
      const win = api.state.wallpaperInputWindow;
      if (win && !win.isDestroyed()) { win.webContents.send("wallpaper-input-reset", { visible: false }); win.hide(); }
    }
    if (api.state.voiceBusy && (surface === "pet" ? api.state.voiceSurface === "compose" : api.state.voiceSurface === "wallpaper")) {
      require("./voice").cancelVoice(api.state.voiceSession);
    }
  };
  const definition = (surface, get, page) => ({ getWindow: get, page: pathToFileURL(api.appFile(...page)).href,
    revoke: () => revoke(surface), ready: token => life.present(token) });
  const displayNotices = createPetDisplayNotice({
    getWindows: () => [api.state.charactersWindow, api.state.settingsWindow, api.state.habitsWindow, api.state.modelsWindow].filter(win =>
      win && !win.isDestroyed() && !win.webContents.isDestroyed()),
    isVisible: win => win.isVisible() && !win.isMinimized(),
    send: (win, event) => win.webContents.send("pet-display-notice", event),
    balloon: options => {
      const tray = api.state.tray;
      if (tray && !tray.isDestroyed()) tray.displayBalloon(options);
    },
    setStatusEntry: entry => require("./tray").setDisplayStatusEntry(entry),
  });
  const travelObservation = space => require("./wallpaper").getActive()?.presentationPolicy(space);
  const runtime = start({ file: path.join(api.userData(), "pet-space.json"), travelObservation,
    displayNotice: displayNotices.publish,
    initial: context(routedPack, routedSettings), canShowNotice, life,
    dailyCard: () => require("./daily-card").scheduleDailyCard(),
    presentationChanged: () => {
      active?.positionMotion?.invalidate();
      active?.quiet?.presentationChanged();
      active?.tree?.presentationChanged();
      active?.play?.publish();
      require("./autonomy").getActiveController()?.notifyPresentationChanged();
      require("./daily-card").scheduleDailyCard();
      require("./tray").rebuildTrayMenu();
    },
    desktop: definition("pet", getWindow, ["renderer", "stage.html"]),
    wallpaper: definition("wallpaper", getWallpaper, ["wallpaper.html"]),
    broadcast: snapshot => {
      require("./reply-service").choices.invalidate();
      const compose = api.state.composeWindow;
      if (compose && !compose.isDestroyed()) compose.webContents.send("compose-space-epoch", snapshot.epoch);
      require("./autonomy").getActiveController()?.notifyPresentationChanged();
    } });
  let travelContext = null;
  const { ipcMain, screen } = require("electron");
  require("./pet-space-travel").attachTravel({ runtime, api, life, screen, getPack: () => routedPack, getWindow, getWallpaper });
  const { product, isMochi } = require("../lib/independent");
  runtime.windowPerch = require("./pet-window-perch").attachWindowPerch({ runtime, life, screen, ipcMain, follow: isMochi(product), getWorkspace: () => api.state.workspaceWindow,
    getStage: () => api.state.stageWindow, getSettings: () => routedSettings });
  const positionMotion = require("./pet-position-motion").attachPositionMotion({
    runtime, life, ipcMain, getHost: surface => surface === "pet" ? getWindow() : getWallpaper(),
    getJumpHost: () => api.state.stageWindow === getWindow() ? getWindow() : null,
    getObservation: () => require("./wallpaper").getActive()?.snapshot(),
    getWallpaperGeometry() {
      const scene = routedPack?.wallpaper;
      const active = require("./wallpaper").getActive()?.getDisplay();
      const displayId = routedSettings?.wallpaperDisplayId;
      const selected = displayId && screen.getAllDisplays().find(item => String(item.id) === String(displayId));
      const display = active ?? (selected || screen.getPrimaryDisplay());
      return { scene, bounds: display?.bounds };
    },
    getCursor(win) {
      const bounds = win.getBounds(), display = screen.getDisplayMatching(bounds).bounds;
      const { x, y } = screen.getCursorScreenPoint();
      if (x >= display.x && x < display.x + display.width && y >= display.y && y < display.y + display.height) return x - bounds.x;
    },
    record: require("./behavior-log").report,
  });
  runtime.positionMotion = positionMotion;
  runtime.isDirectOperation = () => require("./pet-window").isDirectOperation?.();
  runtime.nest = require("./pet-nest").attachNest({ runtime, getStage: () => api.state.stageWindow });
  runtime.getNest = runtime.nest.target;
  runtime.modelSelfState = roleId => {
    const location = runtime.space?.snapshot(), body = life.snapshot();
    if (!roleId || body?.roleId !== roleId) return null;
    const placement = location?.activeSurface === "wallpaper" ? { inNest: false, held: false }
      : life.getPlacement();
    return { inNest: placement?.inNest ?? null, held: placement?.held ?? null, lastMeal: runtime.tree?.lastMeal?.(roleId) ?? null };
  };
  runtime.food = require("./pet-food").attachFood({
    runtime, getStage: () => api.state.stageWindow, getInput: () => api.state.wallpaperInputWindow,
    getInventory: () => require("./food-inventory").getActive(),
    getArea() {
      const stage = api.state.stageWindow;
      if (stage && !stage.isDestroyed()) return stage.getBounds();
      const wallpaper = getWallpaper();
      return (wallpaper && !wallpaper.isDestroyed() ? screen.getDisplayMatching(wallpaper.getBounds()) : screen.getPrimaryDisplay()).workArea;
    },
    onEaten(item, roleId) {
      const name = t(item.nameKey, undefined, "en");
      runtime.tree?.recordMeal(roleId, name);
      require("./behavior-log").report("ate_food", { reflex: name, space: "desktop" });
      void require("./windows").runChatter("food");
    },
  });
  runtime.moveToPosition = positionMotion.moveToPosition;
  runtime.jumpTo = positionMotion.jumpTo;
  runtime.modelPosition = positionMotion.getPosition;
  runtime.displayNotices = displayNotices;
  runtime.setPack = (pack, settings, replaced) => {
    // Editing a card can change the bound visual without changing its id
    // or going through the resource installer's replacement path.
    const rebound = replaced || routedPack?.resourcePackId !== pack?.resourcePackId ||
      routedPack?.dir !== pack?.dir || routedPack?.version !== pack?.version || routedPack?.kind !== pack?.kind;
    routedPack = pack;
    routedSettings = settings;
    runtime.tree.update(pack, settings, replaced);
    runtime.scriptSchedule.update(pack, settings, replaced);
    runtime.quiet.packChanged(pack, replaced);
    runtime.nest.update(pack, settings);
    runtime.play?.update(pack, rebound);
    runtime.food.update(pack, rebound);
  };
  runtime.setTravelContext = (surface, data) => {
    if (runtime.windowPerch.observe(surface, data) === false) return;
    positionMotion.observe(surface, data);
    const id = life.snapshot(surface);
    if (!id || !["roleId", "generation", "epoch"].every(k => data?.identity?.[k] === id[k]) ||
        !(surface === "pet" ? [data?.travel?.left, data?.travel?.right].every(Number.isFinite)
          : Array.isArray(data?.foot) && data.foot.length === 2 && data.foot.every(Number.isFinite))) { travelContext = null; return; }
    travelContext = { identity: { ...data.identity }, travel: { ...data.travel }, foot: data.foot?.slice(), facing: data.facing };
  };
  runtime.router = require("./pet-action-router").createPetActionRouter({ life, getPack: () => routedPack, getNest: runtime.getNest,
    positionRuntime: runtime,
    preemptTree: () => runtime.tree?.preempt(),
    getSnapshot: () => runtime.space?.snapshot(), getPresentation: () => runtime.presentation(),
    targets: Object.fromEntries([["pet", getWindow, "play-action"], ["wallpaper", getWallpaper, "wallpaper-intent"]].map(([surface, get, channel]) => [surface, {
      currentDirection() {
        return surface === "pet" && getWindow() === api.state.petWindow
          ? require("./pet-window").getPetFacing() : travelContext?.facing;
      },
      prepareMove(move, identity) {
        if (surface === "pet" && getWindow() === api.state.petWindow) {
          const bounds = getWindow().getBounds();
          const work = require("electron").screen.getDisplayMatching(bounds).workArea;
          const plan = require("../lib/behavior").directedPlan({ ...move, win: bounds, work });
          return plan.ok ? { ok: true, move: { ...move, distance: plan.distance } } : { ok: false, errorKey: "pet.move.no_room" };
        }
        if (!travelContext || !["roleId", "generation", "epoch"].every(k => travelContext.identity[k] === identity?.[k]))
          return { ok: false, errorKey: "pet.move.position_not_ready" };
        let distance;
        if (surface === "pet") distance = Math.min(move.distance, Math.max(0, travelContext.travel[move.direction]));
        else {
          const foot = travelContext.foot;
          if (!foot) return { ok: false, errorKey: "pet.move.position_not_ready" };
          const target = require("../lib/scene-ground").targetFrom(routedPack.wallpaper.ground, foot, move);
          distance = Math.hypot(target[0] - foot[0], target[1] - foot[1]);
        }
        return distance >= 8 ? { ok: true, move: { ...move, distance } } : { ok: false, errorKey: "pet.move.no_room" };
      },
      send(payload) { const win = get(); if (!win || win.isDestroyed()) throw Error("unavailable");
        if (surface === "wallpaper" && payload.line) {
          const input = api.state.wallpaperInputWindow;
          if (input && !input.isDestroyed()) input.webContents.send("chat-reply-display", { text: payload.line });
        }
        win.webContents.send(channel, surface === "wallpaper" ? { ...payload, name: payload.action } : payload); },
    }])) });
  runtime.scriptSpeech = require("./script-speech").createScriptSpeech({
    capture: () => require("./reply-service").capturePetPresentation(),
  });
  runtime.tree = require("./pet-behavior-tree").attachPetBehaviorTree({ runtime, life,
    getStage: () => api.state.stageWindow, getObservation: () => require("./wallpaper").getActive()?.snapshot(),
    getSettings: () => routedSettings, record: require("./behavior-log").report,
    chatter: trigger => require("./windows").runChatter(trigger),
    scriptActions: {
      beginTimeline: roleId => require("./script-timeline").beginScriptTimeline(roleId, api),
      say: (step, context) => runtime.scriptSpeech.say(context.text ?? step.text, context),
      emote({ expression }, { signal, applied, witnessExpression }) {
        if (signal.aborted || !require("./pet-expression").show(expression, witnessExpression)) return false;
        applied?.();
        return true;
      },
    },
    userData: api.userData(), reportRecovery: require("../lib/settings").reportDataRecovery,
  });
  runtime.quiet = require("./pet-quiet").createPetQuiet({
    runtime, life, getPack: () => routedPack, powerMonitor: require("electron").powerMonitor,
    getController: () => require("./autonomy").getActiveController(),
    cancelEvents() {
      require("./daily-events").cancel("timed-quiet");
      require("./scheduled-events").cancel("timed-quiet");
    },
    // Space missed reminders out using the same policy as a system resume.
    resumeEvents: () => require("./scheduled-events").onResume(),
    refreshMenu: () => require("./windows").refreshPetMenu(),
  });
  runtime.play = require("./pet-play").attachPlay({ product,
    runtime, life, getStage: () => api.state.stageWindow, directory: api.userData(),
    report: require("../lib/settings").reportDataRecovery,
    refreshMenu: () => require("./windows").refreshPetMenu() });
  runtime.play?.update(routedPack);
  runtime.tree.update(routedPack, routedSettings);
  const behaviorLog = require("./behavior-log");
  runtime.autonomyBudget = require("../lib/autonomy-budget").createAutonomyBudget(api.userData());
  runtime.scriptSchedule = require("./script-schedule-host").createScriptScheduleHost({
    tree: runtime.tree, budget: runtime.autonomyBudget, canStart: () => !runtime.quiet.isActive() && (canShowNotice?.() ?? true),
    record: behaviorLog.report, getRecentEvents: behaviorLog.recentForSchedule,
    getHistory: roleId => require("../lib/agent").getHistory(roleId),
  });
  runtime.scriptSchedule.update(routedPack, routedSettings);
  runtime.nest.update(routedPack, routedSettings);
  runtime.food.update(routedPack);
  return runtime;
}
module.exports = { createPetSpaceRuntime, start, startFromBoot, stop, route, reconcileCurrent, getActive: () => active };
