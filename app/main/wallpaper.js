"use strict";
const { tOr } = require("../lib/i18n");
const { performance } = require("node:perf_hooks");
const { fileURLToPath } = require("node:url");
const { windowHandle } = require("../lib/wallpaper-win32");
const { sameTransitionContext, validateTransitionSample } = require("../lib/wallpaper-observer");
const { prepareWallpaperHome, createWallpaperProjection, createDisplayProjection,
  readWallpaperImageBounds } = require("../lib/wallpaper-transition-geometry");
const { petHostOf } = require("./pet-host");
let active = null;
const loadFailureText = () => tOr("wallpaper.load_failed", undefined, "Wallpaper couldn't load. Check assets or display settings.");

function createWallpaperController({ state, loadSettings, currentPack, host, observer, closeCompose, onError, input, screen, life = () => null, presentationChanged = () => {}, runtime = () => require("./pet-space-runtime").getActive(), now = () => performance.now() }) {
  let settings = loadSettings(), pack = null, key = null, parent = null, epoch = 0, stopped = false;
  let observation = {}, paused = null, lastFullscreen = null, lastOccluded = null;
  let starting = false, failedScene = null;
  let inputStarting = null, inputRecoveryFailed = false;
  let petSuppressed = false;
  let sceneGeometry = null, periodicSample = null, batch = null, lastGate = null;
  const displayEvents = ["display-added", "display-removed", "display-metrics-changed"];
  // A display returning can fix an attach failure. A crashed renderer
  // still requires the user's explicit refresh or off/on toggle.
  const displayChanged = () => refresh({ force: !failedScene?.crashed }).catch(onError);
  for (const name of displayEvents) screen?.on(name, displayChanged);
  const usable = win => win && !win.isDestroyed() && win.isVisible();
  const handle = win => win && !win.isDestroyed() ? windowHandle(win.getNativeWindowHandle()) : 0;
  const hasInputWindow = () => {
    const win = input?.getWindow();
    return win && !win.isDestroyed();
  };

  function transitionContext() {
    const wall = host.getWindow(), stage = petHostOf(state), display = host.getDisplay?.();
    if (stopped || !parent || !wall || wall.isDestroyed() || !stage || display?.id == null) return null;
    const location = runtime()?.space?.snapshot(), body = life()?.snapshot(location?.activeSurface);
    if (!body || body.roleId !== pack?.id || body.epoch !== location?.epoch) return null;
    const current = screen?.getDisplayMatching?.(stage.getContentBounds?.() ?? stage.getBounds?.());
    if (current?.id == null) return null;
    return { travelId: location.travel?.id ?? null, spaceEpoch: location.epoch, displayId: current.id,
      wallpaperDisplayId: display.id, roleId: body.roleId, generation: body.generation, sceneGeneration: epoch };
  }

  function capture() {
    const identity = transitionContext(), sampleStartedAt = now();
    const wallpaperHwnd = handle(host.getWindow()), inputHwnd = handle(state.wallpaperInputWindow);
    const geometry = sceneGeometry, bounds = inputHwnd && state.wallpaperPose?.bounds;
    const inputFrame = bounds && geometry?.display.frameToPhysical(geometry.wallpaper.frameToScreen({
      left: bounds[0], top: bounds[1], right: bounds[2], bottom: bounds[3],
    }));
    const { occlusion, inputBlockers, ...policy } = observer.observe({ wallpaperHwnd, desktopHwnd: parent,
      inputHwnd, inputFrame, stageHwnd: identity || inputFrame ? handle(petHostOf(state)) : 0, transition: Boolean(identity) });
    const pointerAllowed = (cursor, checkGesture) => {
      const point = geometry?.display.pointToPhysical(cursor);
      const containsPoint = frame => point.x >= frame.left && point.x < frame.right &&
        point.y >= frame.top && point.y < frame.bottom;
      if (!point || !inputBlockers || inputBlockers.some(containsPoint)) return false;
      // Cursor samples use the current Z-order snapshot. Probe the native hit
      // and capture only when the renderer requests interactive controls.
      return !checkGesture || observer.pointerOnDesktop({ point, inputHwnd, wallpaperHwnd, checkGesture });
    };
    const sample = { ...(occlusion || { ok: false, reason: "read-failed" }), identity, sampleStartedAt,
      displayId: identity?.wallpaperDisplayId, fullyOccluded: policy.fullyOccluded };
    const monitor = sceneGeometry?.display.monitor;
    if (sample.ok && monitor && Object.keys(monitor).some(edge => monitor[edge] !== sample.monitor[edge])) {
      return { policy, pointerAllowed, sample: { ...sample, ok: false, reason: "different-display" } };
    }
    return { policy, pointerAllowed, sample };
  }

  function observationBatch() {
    if (batch) return batch;
    const pending = { periodic: false, gate: null };
    batch = pending;
    // Flush after already-due timers. A gate in an I/O callback can run
    // before the periodic timer, even though that timer has already expired.
    setTimeout(() => {
      if (batch !== pending) return;
      batch = null;
      if (stopped || !pending.periodic) return;
      const gate = pending.gate;
      poll(sameTransitionContext(gate?.sample.identity, transitionContext()) ? gate : null);
    }, 0);
    return pending;
  }

  // The caller opens the gate after preparing both renderers. Recheck age at dispatch with the same clock.
  function sampleTransitionAtGate(identity, gateStartedAt) {
    const current = transitionContext();
    if (current?.travelId == null || !sameTransitionContext(current, identity)) return { ok: false, reason: "identity-mismatch" };
    if (current.displayId !== current.wallpaperDisplayId) return { ok: false, reason: "different-display" };
    if (!Number.isFinite(gateStartedAt) || gateStartedAt > now()) return { ok: false, reason: "stale-sample" };
    const sameContext = sameTransitionContext(lastGate?.capture.sample.identity, current);
    if (sameContext && lastGate.startedAt > gateStartedAt) return { ok: false, reason: "stale-sample" };
    if (!sameContext || lastGate.startedAt !== gateStartedAt) {
      const pending = observationBatch(), previous = pending.gate;
      pending.gate = previous?.sample.sampleStartedAt >= gateStartedAt && sameTransitionContext(previous.sample.identity, current)
        ? previous : capture();
      lastGate = { startedAt: gateStartedAt, capture: pending.gate };
    }
    return validateTransitionSample(lastGate.capture.sample, transitionContext(), { gateStartedAt, now: now() });
  }

  function pollPeriodic() {
    if (!stopped) observationBatch().periodic = true;
  }
  function syncPetVisibility() {
    // Unknown observations retain the last fullscreen policy. An explicit
    // setting change may still remove its hide rule without a fresh sample.
    if (lastFullscreen !== null || settings.hideOnFullscreen === false) {
      state.hiddenByFullscreen = lastFullscreen === true && settings.hideOnFullscreen !== false;
    }
    const suppress = Boolean(settings.hidden || state.hiddenByFullscreen);
    const pet = petHostOf(state), visible = usable(pet);
    if (suppress) {
      if (visible) pet.hide();
      // hide emits lifecycle events on Windows even for an already hidden
      // window. Repeated close also destroys the replacement prewarmed input.
      // Reapply only on entry or an externally visible pet/input window.
      if (!petSuppressed || visible || usable(state.composeWindow)) closeCompose();
    }
    petSuppressed = suppress;
  }
  function presentationPolicy(space) {
    const fullscreen = lastFullscreen === true, hideDesktop = Boolean(state.hiddenByFullscreen);
    return { fullscreen, hideDesktop, blocked: hideDesktop || space === "wallpaper" && (fullscreen || lastOccluded === true) };
  }
  // Side effects: updates runtime visibility policy, pauses/resumes
  // the wallpaper renderer, syncs pet/input visibility, and reports fullscreen transitions.
  function poll(shared) {
    if (stopped) return observation;
    // Explorer may destroy its child HWNDs. Restart only an existing desired
    // layer; a failed restart clears key and does not retry on every tick.
    if (key && !starting && !host.getWindow()) {
      refresh().catch(onError);
      return observation;
    }
    if (input && parent && !starting && !inputStarting && !inputRecoveryFailed && !hasInputWindow()) {
      const ticket = epoch;
      startInput().catch(error => {
        if (ticket !== epoch) return;
        inputRecoveryFailed = true;
        onError(error);
      });
    }
    const read = shared || capture();
    observation = read.policy;
    periodicSample = read.sample;
    if (typeof observation.fullscreen === "boolean") {
      if (lastFullscreen !== null && lastFullscreen !== observation.fullscreen) {
        try { require("./behavior-log").report(observation.fullscreen ? "fullscreen_enter" : "fullscreen_exit"); } catch (_) {}
      }
      lastFullscreen = observation.fullscreen;
    }
    syncPetVisibility();
    if (typeof observation.fullyOccluded === "boolean") lastOccluded = observation.fullyOccluded;
    const nextPause = lastFullscreen === true || lastOccluded === true;
    const currentRuntime = runtime(), location = currentRuntime?.space?.snapshot();
    currentRuntime?.wallpaperObserved(presentationPolicy(location?.space).blocked);
    if (typeof observation.fullscreen === "boolean" || typeof observation.fullyOccluded === "boolean") {
      if (paused !== nextPause) { paused = nextPause; host.setPaused(paused, currentState()); }
    }
    input?.setVisible(Boolean(!location?.travel && runtime()?.presentation()?.endpoint === "wallpaper" && settings.wallpaperEnabled && host.getWindow() &&
      observation.inputRegionClear === true && observation.inputPointerBusy !== true &&
      observation.fullscreen === false && lastOccluded !== true), read.pointerAllowed);
    // A fallback first clears both hosts. Wait for the current desktop body
    // to be painted before sending its one notice, including after unhide.
    if (failedScene?.notice && !petSuppressed && !location?.travel && currentPack()?.id === pack?.id) {
      const body = currentRuntime?.presentation();
      if (body?.endpoint === "pet" && body.isCurrent() && usable(body.window)) {
        body.window.webContents.send("float-text", loadFailureText());
        failedScene.notice = false;
      }
    }
    presentationChanged();
    return observation;
  }
  function startInput() {
    const ready = input.start(host.getDisplay(), {
      size: pack.wallpaper.size, roleId: pack.id, identity: life()?.snapshot("wallpaper"),
    });
    state.wallpaperInputWindow = input.getWindow();
    const pending = ready.finally(() => { if (inputStarting === pending) inputStarting = null; });
    inputStarting = pending;
    return pending;
  }
  function clearScene({ destroyInput }) {
    ++epoch;
    parent = paused = lastOccluded = null;
    starting = inputRecoveryFailed = false;
    inputStarting = null;
    sceneGeometry = periodicSample = batch = lastGate = null;
    state.wallpaperPose = state.wallpaperExpressionSlot = null;
    state.wallpaperWindow = null;
    try {
      if (destroyInput) {
        state.wallpaperInputWindow = null;
        input?.stop();
      } else input?.setVisible(false);
    } finally {
      try { host.stop(); }
      finally { runtime()?.hostChanged("wallpaper"); }
    }
  }
  async function refresh({ force = false } = {}) {
    if (stopped) return;
    settings = loadSettings(); pack = currentPack();
    syncPetVisibility();
    const next = settings.wallpaperEnabled && pack?.wallpaper
      ? `${pack.id}:${pack.dir}:${pack.version}:${settings.wallpaperDisplayId || "primary"}` : null;
    if (failedScene && next === failedScene.key && !force) { poll(); return; }
    if (failedScene) runtime()?.reconcile({ failedWallpaperRole: null });
    failedScene = null;
    if (next === key && !force && (!next || host.getWindow() || starting)) { poll(); return; }
    key = next;
    const roleChanged = state.wallpaperCurrentRole !== pack?.id;
    clearScene({ destroyInput: !next || roleChanged });
    const ticket = epoch;
    starting = Boolean(next);
    if (roleChanged) state.wallpaperCurrentState = "idle";
    state.wallpaperCurrentRole = pack?.id;
    if (!next) {
      poll();
      return;
    }
    try {
      const scene = { ...pack.wallpaper, roleId: pack.id, ...(pack.behaviorTree ? { behaviorTreeEnabled: true } : {}) };
      const pending = host.start({ scene,
        ...(scene.mode === "transparent" ? {} : { imagePath: fileURLToPath(scene.background) }),
        displayId: settings.wallpaperDisplayId || undefined, hidden: true });
      state.wallpaperWindow = host.getWindow();
      life()?.setRole(pack?.id || null);
      life()?.attach("wallpaper", state.wallpaperWindow);
      runtime()?.hostChanged("wallpaper");
      const result = await pending;
      if (ticket !== epoch || stopped) return;
      parent = result.parent;
      const wall = host.getWindow(), display = host.getDisplay?.();
      const displayProjection = createDisplayProjection(display, result.physicalBounds);
      const projection = displayProjection && createWallpaperProjection(scene.size, wall?.getContentBounds?.());
      if (projection) {
        sceneGeometry = { wallpaper: projection, display: displayProjection, home: null, sceneGeneration: ticket };
        prepareWallpaperHome(scene, files => readWallpaperImageBounds(wall.webContents, files)).then(home => {
          if (ticket === epoch && wall === host.getWindow()) sceneGeometry = { ...sceneGeometry, home };
        }).catch(() => {}); // The loaded scene remains usable if its optional geometry cannot be prepared.
      }
      host.setPaused(false, currentState());
      if (input) {
        await startInput();
        if (ticket !== epoch || stopped) return;
      }
    } catch (error) {
      if (ticket === epoch && !stopped) {
        failScene(false);
        onError(error, { deferred: true });
      }
      return;
    } finally {
      if (ticket === epoch) starting = false;
    }
    // A disappearing layer during input startup is retried on the next
    // periodic check, never recursively from this completion.
    if (host.getWindow()) poll();
  }
  function currentState() {
    const fact = life()?.snapshot("wallpaper");
    return fact ? (["asleep", "falling_asleep"].includes(fact.phase) ? "sleep" : "idle") : "idle";
  }
  function endpoint() { return lastFullscreen === true ? null : runtime()?.presentation()?.endpoint || null; }
  function play(name, move) { return host.play(name, move); }
  function failScene(crashed) {
    if (stopped || !key) return;
    failedScene = { key, crashed, notice: !crashed };
    key = null;
    try { clearScene({ destroyInput: true }); }
    finally {
      runtime()?.reconcile({ failedWallpaperRole: pack.id, reason: "wallpaper-failed" });
      poll();
    }
  }
  function stop() {
    stopped = true;
    if (failedScene) runtime()?.reconcile({ failedWallpaperRole: null });
    key = null;
    for (const name of displayEvents) screen?.removeListener(name, displayChanged);
    clearScene({ destroyInput: true });
    presentationChanged();
  }
  function presentation() {
    const selected = endpoint();
    const window = selected === "pet" ? petHostOf(state) : state.wallpaperInputWindow;
    const body = runtime()?.presentation();
    return selected && usable(window) && body?.isCurrent() ? { ...body, window } : null;
  }
  function openInput() {
    inputRecoveryFailed = false;
    poll();
    if (endpoint() !== "wallpaper") return false;
    const sendOpen = () => {
      if (!presentation() || endpoint() !== "wallpaper") return false;
      input?.send("wallpaper-input-open", {}); return true;
    };
    if (!inputStarting) return sendOpen();
    const ticket = epoch;
    inputStarting.then(() => { if (ticket === epoch) { poll(); sendOpen(); } }, () => {});
    return true;
  }
  return { refresh, poll, endpoint, presentation, openInput, setInputEditor: on => input?.setEditor(on), getDisplay: () => host.getDisplay(),
    setInputPassthrough: pass => input?.setPassthrough(pass),
    suspendInput: () => input?.setVisible(false), sceneSize: () => pack?.wallpaper?.size, play, stop,
    rendererFailed: () => failScene(true),
    snapshot: () => ({ ...observation }), presentationPolicy,
    transitionContext, transitionGeometry: () => sceneGeometry, pollPeriodic, sampleTransitionAtGate,
    transitionSnapshot: () => validateTransitionSample(periodicSample, transitionContext()),
    interact: () => {} };
}

function start() {
  if (active) return active;
  const api = require("./state");
  let quitEvent;
  active = createWallpaperController({ ...api,
    life: () => require("./pet-life").getActive(),
    screen: require("electron").screen,
    host: require("./wallpaper-host").createWallpaperHost(),
    input: require("./wallpaper-input").createWallpaperInput({ isQuitting: () => Boolean(quitEvent && !quitEvent.defaultPrevented) }),
    observer: require("../lib/wallpaper-observer").createWallpaperObserver(),
    closeCompose: () => require("./compose").closeComposeWindow(),
    presentationChanged: () => require("./autonomy").getActiveController()?.notifyPresentationChanged(),
    onError: (error, { deferred } = {}) => {
      console.warn("wallpaper start failed", error);
      if (!deferred) require("./pet-window").floatText(loadFailureText());
    } });
  active.refresh().catch(error => console.warn("wallpaper refresh failed", error));
  const timer = setInterval(() => active?.pollPeriodic(), 1000);
  const controller = active;
  const { app } = require("electron");
  const stop = () => {
    if (active !== controller) return;
    clearInterval(timer);
    active = null;
    controller.stop();
  };
  app.on("before-quit", event => {
    quitEvent = event;
    // Let the workspace finish saving if it defers this quit attempt.
    queueMicrotask(() => { if (!event.defaultPrevented) stop(); });
  });
  app.once("will-quit", stop);
  return active;
}
function notifySettingsSaved(options) {
  active?.refresh(options).catch(error => console.warn("wallpaper refresh failed", error));
}
module.exports = { createWallpaperController, start, getActive: () => active, notifySettingsSaved };
