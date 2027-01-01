"use strict";

const { performance } = require("node:perf_hooks");
const { projectTransition, wallpaperPose, evaluateTransitionVisibility } = require("../lib/wallpaper-transition-geometry");
const { validateTransitionSample, sameTransitionContext } = require("../lib/wallpaper-observer");
const { planWallpaperTransition, SMOKE_COVER_MS } = require("../lib/pet-motion");
const Airborne = require("../lib/pet-airborne");
const Smoke = require("../lib/wallpaper-transition-smoke");
const { validRect, intersectRect } = require("../lib/window-perch");

const MINUTE = 60_000;
const ARRIVAL_TIMEOUT = 8_000;
const spaceErrors = {
  "already-there": "Already in that space.", moving: "Travel is underway. Wait for the character to arrive.",
  disabled: "That space is disabled. Enable it in Settings before trying again.", unavailable: "That space is unavailable. Wait for its view to be ready.",
  fullscreen: "A window is fullscreen. Leave fullscreen before trying again.",
};
function spaceFailure(reason, space) {
  const error = spaceErrors[reason] || (reason === "interrupted" ? undefined
    : "Choose desktop or wallpaper and make sure the space is available.");
  return { ok: false, reason, space, error };
}

function attachTravel({ runtime, api, life, getPack, getWindow, getWallpaper,
  getController = () => require("./wallpaper").getActive(),
  screen = require("electron").screen, timers = globalThis, clock = performance,
  watchPress = require("./desktop-blank-press").watchDesktopPress }) {
  const { state } = api;
  let lastInteraction = performance.now(), lastTravel = -Infinity, occludedAt = null, nextConsideration = 0;
  let completion = null, lastAttempt = null, watch = null, wasFullscreen = false, awakeUntil = 0;
  let treeTravel = null, journey = null;
  const edgeByRole = new Map();
  const now = () => clock.now();
  const wallClock = () => clock.timeOrigin + now();
  const snapshot = () => runtime.space?.snapshot() || {};
  const observation = () => getController()?.snapshot() || {};
  const nonPointerBusy = () => state.voiceBusy || state.composeExpanded || state.updatePreparing;
  const localBusy = () => nonPointerBusy() || require("./stage-window").stageLeaseHeld?.();
  const busy = (local = localBusy()) => local ||
    require("./autonomy").getActiveController()?.getStatus().scheduler?.inFlight;
  const noteInteraction = () => {
    lastInteraction = performance.now(); lastAttempt = null;
    runtime.tree?.noteInteraction();
  };
  const record = (kind, extras) => require("./behavior-log").report(kind, extras);
  const windowFor = location => location === "desktop" ? getWindow() : getWallpaper();
  const live = win => win && !win.isDestroyed() && !win.webContents.isDestroyed?.() && win.webContents.mainFrame;

  function after(ms, callback) {
    const timer = timers.setTimeout(callback, Math.max(0, ms));
    timer?.unref?.();
    return timer;
  }
  function clearPlaybackTimers(row) {
    timers.clearTimeout(row?.swap);
    timers.clearTimeout(row?.startDeadline);
  }
  function clearTimers(row) {
    clearPlaybackTimers(row);
    timers.clearTimeout(completion);
    timers.clearTimeout(row?.deadline);
  }
  function schedule(row, ms, callback) {
    timers.clearTimeout(completion);
    completion = after(ms, () => { if (row === journey) callback(); });
  }
  function send(row, space, type, payload = {}) {
    const host = row.hosts.get(space);
    if (!host || windowFor(space) !== host.win || !live(host.win) || host.win.webContents.mainFrame !== host.frame) return false;
    try {
      host.win.webContents.send("pet-space-travel", { ...row.ticket, sequence: row.sequence, direction: row.direction, type, ...payload });
      return true;
    } catch { return false; }
  }
  function settleTravel(row, outcome, reason) {
    if (row !== journey || row.outcome) return false;
    row.outcome = outcome;
    row.settlementReason = reason;
    return outcome === "canceled" ? runtime.space.cancel(row.ticket.id)
      : runtime.space.arrive(row.ticket.id, { animate: false });
  }
  function finishTravel({ immediate = false, reason = "visibility-interrupted" } = {}) {
    const row = journey, { travel, available } = snapshot();
    if (!travel || !row || row.outcome) return false;
    if (travel.phase === "exit" && !available[travel.to]) return settleTravel(row, "canceled", reason);
    if (immediate || travel.phase === "enter") return settleTravel(row, "fallback", reason);
    return runtime.space.arrive(travel.id);
  }
  function finishWithoutHandoff(row, reason) {
    const { id, from, to } = row.travel;
    require("../lib/error-log").report("pet-space-travel", { name: "HandoffSkipped", message: reason }, {
      level: "warn", context: { request: id, kind: row.direction, reason },
      echo: ["[pet-space-travel] handoff skipped", { id, from, to, reason }],
    });
    finishTravel({ immediate: true, reason });
  }
  function loseHost(row, space, reason = `host-lost-${space}`) {
    if (journey !== row || row.outcome || !row.hosts.has(space)) return;
    if (space === row.travel.to && snapshot().travel?.phase === "exit") {
      settleTravel(row, "canceled", reason);
      return;
    }
    if (space === row.travel.to || row.direction === "return") {
      finishTravel({ immediate: true, reason });
      return;
    }
    // The stage can still complete an exit at the edge, even after ownership moved.
    send(row, space, "clear");
    const host = row.hosts.get(space);
    row.hosts.delete(space);
    runtime.dropTravelWallpaper?.(row.ticket.id, host);
    if (row !== journey) return;
    if (row.execution || row.walk) row.sequence++;
    clearPlaybackTimers(row);
    row.execution = null;
    if (row.stage) execute(row, { ok: false, reason }, "wallpaper-lost");
    else schedule(row, ARRIVAL_TIMEOUT, () => finishTravel({ immediate: true, reason }));
  }
  function prepare(row) {
    if (row.preparing) return;
    row.preparing = true;
    for (const space of ["desktop", "wallpaper"]) {
      const win = windowFor(space);
      if (live(win) && snapshot().available[space]) row.hosts.set(space, { win, frame: win.webContents.mainFrame, ready: false });
    }
    if (!row.hosts.has(row.travel.to)) return finishWithoutHandoff(row, "target-host-unavailable");
    if (!row.hosts.has("desktop")) return finishWithoutHandoff(row, "desktop-host-unavailable");
    waitForReady(row);
    runtime.holdTravel?.(row.ticket.id, false, row.hosts.has("wallpaper"));
    for (const space of row.hosts.keys()) {
      if (!send(row, space, "prepare")) { loseHost(row, space); return; }
    }
  }
  function geometry(row, sample) {
    const wall = getController();
    const scene = wall?.transitionGeometry?.();
    if (!row.stage) return {};
    const { origin, frame, foot, groundY } = row.stage;
    const identity = { ...row.ticket, generation: row.poseGeneration, sceneGeneration: row.poseScene };
    const pose = row.source && { ...row.source, identity };
    const trusted = row.poseScene === scene?.sceneGeneration &&
      row.poseGeneration === row.travelGeneration;
    const home = scene?.home;
    const data = { direction: row.direction, home, pose, identity };
    const body = wallpaperPose({ ...data, pose: trusted ? pose : null });
    const point = projectTransition({ ...data, pose: trusted ? pose : null,
      wallpaper: scene?.wallpaper, display: scene?.display,
      desktopBody: { frame, foot }, groundY });
    return { ...point, scene, body, homeFoot: scene?.wallpaper?.pointToScreen(home?.foot),
      visibility: evaluateTransitionVisibility({ ...point, displayId: row.display.id, snapshot: sample }),
      origin };
  }
  function walkingDeadline(row) {
    const speed = require("../lib/pet-life/motion").speedOf("walk", row.stage.width);
    return Math.max(ARRIVAL_TIMEOUT, Math.ceil((row.stage.origin.width + 2 * row.stage.width) / speed * 1000) + 3500);
  }
  function waitForReady(row) {
    schedule(row, ARRIVAL_TIMEOUT, () => {
      if (row.direction === "exit" && row.stage && row.hosts.has("wallpaper")) loseHost(row, "wallpaper", "prepare-timeout");
      else finishTravel({ immediate: true, reason: "prepare-timeout" });
    });
  }
  function nearestEdge(row, geo) {
    const { bounds } = row.display;
    const x = (row.direction === "return" ? row.stage.foot : geo.appearanceFoot ?? geo.homeFoot)?.x;
    if (!Number.isFinite(x)) return edgeByRole.get(row.ticket.roleId) ?? "left";
    const offset = Math.min(bounds.width, Math.max(0, x - bounds.x));
    return 2 * offset <= bounds.width ? "left" : "right";
  }
  function walk(row, kind, geo, side = nearestEdge(row, geo)) {
    row.edgeRecovery = kind === "approach" && row.walk === "edge";
    row.walk = kind;
    row.side = side;
    row.halfway = false;
    row.sequence++;
    const { x } = row.stage.origin, bounds = row.display.bounds;
    if (!send(row, "desktop", "walk", { kind, side, edge: (side === "left" ? bounds.x : bounds.x + bounds.width) - x,
      ...(kind === "approach" && { targetX: geo.landingFoot.x - x }) })) { loseHost(row, "desktop"); return; }
    schedule(row, walkingDeadline(row), () => finishTravel({ immediate: true, reason: "walk-timeout" }));
  }
  function closeEnough(row, geo) {
    return geo.landingFoot && Math.abs(geo.landingFoot.x - row.stage.foot.x) <= row.stage.width * 1.25;
  }
  const inClient = (p, box) => p && ({ x: p.x - box.x, y: p.y - box.y });
  const moveRect = (rect, dx, dy) => ({ left: rect.left + dx, right: rect.right + dx, top: rect.top + dy, bottom: rect.bottom + dy });
  // The pet's visible body at the handoff point, facing the way it will be drawn, for the
  // wallpaper cloud. The stage sizes its own cloud from the picture it actually holds.
  // Without reported bodies, the stable outline is used.
  function handoffBody(stage, plan, point) {
    const facing = plan.from.x === plan.to.x ? stage.facing : plan.to.x < plan.from.x ? "left" : "right";
    const body = moveRect(stage.bodies?.[facing] ?? stage.frame, point.x - stage.foot.x, point.y - stage.foot.y);
    return Airborne.shapedBounds(body, point, Airborne.handoffShapes(plan.direction, SMOKE_COVER_MS));
  }

  function jumpPlan(row, geo) {
    if (row.halfway || geo.visibility.route !== "jump") return null;
    const { origin, landingFoot, appearanceFoot } = geo;
    const { foot, groundY, minY } = row.stage;
    const plan = planWallpaperTransition({ direction: row.direction, route: "jump",
      from: inClient(row.direction === "return" ? foot : appearanceFoot, origin), to: inClient(landingFoot, origin) });
    if (!plan || plan.to.x < 0 || plan.to.x > origin.width || plan.from.y < minY || plan.to.y < minY ||
        plan.to.y > groundY - origin.y || (plan.flight && plan.flight.apexY < minY)) return null;
    return plan;
  }
  function visibilityReason(geo, sample) {
    if (!sample?.ok) return sample?.reason ?? "read-failed";
    if (sample.fullscreen) return "fullscreen";
    if (sample.fullyOccluded) return "fully-covered";
    if (!validRect(geo.wallpaperFrame)) return "missing-wallpaper-frame";
    if (!geo.visibility.landingClear) return "landing-blocked";
    if (geo.visibility.route === "edge") return "wallpaper-below-half";
    return "jump-unavailable";
  }
  function logRoute(row, phase, route, reason, geo, sample, wallpaperSmoke = geo.visibility.wallpaperSmoke) {
    const previousRoute = row.routeDecision;
    row.routeDecision = route;
    const coveringWindows = sample?.ok ? sample.frames.filter(frame =>
      (geo.wallpaperFrame && intersectRect(frame, geo.wallpaperFrame)) ||
      (geo.landingFrame && intersectRect(frame, geo.landingFrame))).length : undefined;
    const context = { request: row.ticket.id, kind: row.direction, stage: phase, status: route, previousRoute, reason,
      ratio: geo.visibility.ratio, landingClear: geo.visibility.landingClear, wallpaperSmoke,
      coveringWindows, ignoredOwnWindows: sample?.ignoredOwnWindows };
    // Do not put diagnostic disk writes in the gate's 100 ms dispatch budget.
    queueMicrotask(() => require("../lib/error-log").report("pet-space-travel", { name: "RouteDecision" }, { level: "info", context }));
  }
  function logSettlement(row, phase, reason) {
    const status = row.outcome ?? "interrupted";
    const context = { request: row.ticket.id, kind: row.direction, stage: phase, status,
      reason: row.settlementReason ?? reason, elapsedMs: Math.round(now() - row.startedAt) };
    // Keep a separate record for each trip, even when the same timeout repeats.
    queueMicrotask(() => require("../lib/error-log").report("pet-space-travel", { name: "JourneySettlement" }, {
      level: "info", context,
    }));
  }

  function execute(row, sample, phase, gate) {
    const geo = geometry(row, sample);
    const { visibility, scene, body, origin } = geo;
    const stage = row.stage;
    const wall = row.hosts.get("wallpaper")?.win;
    const wallBounds = live(wall) && wall.getContentBounds();
    const returning = row.direction === "return";
    const recheck = () => gate && sample?.ok &&
      validateTransitionSample(sample, getController()?.transitionContext(), { gateStartedAt: gate.at, now: now() });
    let plan = wallBounds && jumpPlan(row, geo);
    const needsApproach = returning && !closeEnough(row, geo);
    if (returning && row.walk !== "edge-done" && stage.canWalk && (!plan || needsApproach)) {
      const checked = recheck();
      if (checked && !checked.ok) return execute(row, checked, phase);
      const approach = plan && needsApproach && phase === "initial";
      const reason = approach ? "jump-clear" : plan ? "takeoff-too-far" : visibilityReason(geo, sample);
      logRoute(row, phase, approach ? "jump" : "edge", reason, geo, sample);
      row.edgeObservation = { at: sample?.sampleStartedAt ?? now(), jump: sample?.ok ? Boolean(plan) : null };
      walk(row, approach ? "approach" : "edge", geo, row.walk === "edge" ? row.side : undefined);
      return;
    }
    if (needsApproach) plan = null;
    const wallRect = wallBounds && scene?.wallpaper?.frameToScreen(body?.frame);
    const projectedPet = plan && handoffBody(stage, plan, returning ? geo.landingFoot : geo.appearanceFoot);
    const toWallpaper = rect => moveRect(rect, -wallBounds.x, -wallBounds.y);
    const wallpaperBounds = wallRect && [toWallpaper(wallRect)];
    const prepared = wallpaperBounds && visibility.wallpaperSmoke && Smoke.prepare({
      wallpaperBounds,
      ...(projectedPet && { petBounds: [moveRect(projectedPet, -origin.x, -origin.y)],
        petInWallpaperBounds: [toWallpaper(projectedPet)] }),
    });
    // Check the elapsed time again just before publishing, including projection and smoke preparation.
    const checked = recheck();
    if (checked && !checked.ok) {
      if (gate.requireFullCover) return;
      return execute(row, checked, phase);
    }
    plan ||= planWallpaperTransition({ direction: row.direction, route: prepared ? "edge" : "hidden" });
    const reason = plan.route === "jump" ? "jump-clear" : visibility.route === "jump" && row.halfway ? "edge-locked"
      : visibility.route === "jump" && needsApproach && !stage.canWalk ? "no-walk" : visibilityReason(geo, sample);
    logRoute(row, phase, plan.route === "jump" ? "jump" : "edge", reason, geo, sample, Boolean(prepared?.wallpaper));
    const side = row.side ?? nearestEdge(row, geo);
    if (plan.route !== "jump") edgeByRole.set(row.ticket.roleId, side);
    const bounds = row.display.bounds;
    const edge = (side === "left" ? bounds.x : bounds.x + bounds.width) - origin.x;
    const startAt = wallClock() + 32;
    const waiting = new Set(row.hosts.keys());
    const swapAt = startAt + plan.swapAt, startBy = startAt + 500;
    // Keep the ready geometry available from the first smoke frame. A play
    // receipt replaces just the pet projection on the same shared clock.
    const refreshExitSmoke = !returning && plan.route === "jump" && prepared?.wallpaper
      ? bounds => {
        const projection = toWallpaper(moveRect(bounds, origin.x, origin.y));
        const updated = Smoke.prepare({ wallpaperBounds, petInWallpaperBounds: [projection] });
        return wallClock() < swapAt && send(row, "wallpaper", "smoke", { smoke: updated.wallpaper });
      } : null;
    const execution = row.execution = { waiting, swapAt, startBy, arrivalAt: startAt + plan.clearAt, refreshExitSmoke };
    const revealStage = plan.route === "jump" || !returning;
    runtime.holdTravel?.(row.ticket.id, revealStage, row.hosts.has("wallpaper"));
    for (const space of row.hosts.keys()) {
      const smoke = prepared?.[space === "desktop" ? "pet" : "wallpaper"] ?? null;
      if (!send(row, space, "play", { plan, startAt, side, edge, smoke })) {
        loseHost(row, space);
        return;
      }
    }
    row.swap = after(swapAt - wallClock(), () => {
      if (row !== journey || snapshot().travel?.phase !== "exit") return;
      if (execution.refreshExitSmoke) {
        queueMicrotask(() => require("../lib/error-log").report("pet-space-travel", { name: "ExitSmokeFallback" }, {
          level: "warn", context: { request: row.ticket.id, reason: "play-outline-unavailable" },
        }));
      }
      finishTravel();
    });
    row.startDeadline = after(startBy - wallClock(), () => {
      if (row === journey && !row.outcome && waiting.size) {
        for (const space of [...waiting]) {
          if (journey !== row) break;
          loseHost(row, space, `start-timeout-${space}`);
        }
      }
    });
    schedule(row, ARRIVAL_TIMEOUT, () => finishTravel({ immediate: true, reason: "arrival-timeout" }));
  }
  function routeGate(row, phase, requireFullCover = false) {
    const wall = row.hosts.has("wallpaper") && getController();
    const identity = wall?.transitionContext?.();
    const at = now();
    let checked = { ok: false, reason: "identity-mismatch" };
    if (identity?.travelId === row.ticket.id && identity.spaceEpoch === row.ticket.epoch &&
        identity.roleId === row.ticket.roleId && identity.generation === row.travelGeneration &&
        identity.sceneGeneration === row.ticket.sceneGeneration) {
      checked = { ok: false, reason: "read-failed" };
      try {
        const read = wall.sampleTransitionAtGate(identity, at);
        if (read?.then) read.catch?.(() => {});
        else if (!sameTransitionContext(identity, wall.transitionContext())) checked = { ok: false, reason: "identity-mismatch" };
        else if (read) checked = read.ok === false ? read : validateTransitionSample(read, identity, { gateStartedAt: at, now: now() });
      } catch { /* An unavailable observation cannot prove full coverage. */ }
    }
    if (requireFullCover && (!checked.ok || checked.fullyOccluded !== true)) return;
    execute(row, checked, phase, { at, requireFullCover });
  }
  function preparingWallpaperExit() {
    return journey?.direction === "exit" && !journey.execution && !journey.outcome &&
      journey.hosts.get("wallpaper")?.ready === false;
  }
  function tryReady(row) {
    if (!row.stage) return;
    if ([...row.hosts.values()].some(host => !host.ready)) {
      // Full cover can suspend the source before it has a picture to report.
      if (row.direction === "exit" && observation().fullyOccluded === true) routeGate(row, "initial", true);
      return;
    }
    // A periodic snapshot can still belong to the space before this trip.
    // Choose the first direction with the same fresh scan as the takeoff gate.
    routeGate(row, "initial");
  }

  function travelChanged({ before, after, reason }) {
    const travel = after.travel;
    if (hand && (before.epoch !== after.epoch || travel)) hand("cancel");
    queueMicrotask(() => { require("./tray").rebuildTrayMenu(); });
    if (before.space !== after.space) {
      if (["settings", "role-switch", "resource-replaced", "characters-changed"].includes(reason)) record("space_moved", { space: after.space });
      else record(after.space === "desktop" ? "leave_wallpaper" : "return_wallpaper", { space: after.space });
    }
    if (!travel) {
      if (!journey) return;
      const row = journey;
      journey = null;
      clearTimers(row);
      logSettlement(row, before.travel?.phase, reason);
      const arrived = row.outcome === "arrived";
      for (const space of row.hosts.keys()) send(row, space, "clear", { arrived });
      runtime.releaseTravel?.(row.ticket.id);
      if (treeTravel && before.travel?.id === treeTravel.id) {
        const run = treeTravel;
        if (arrived && after.space === run.to && reason === "tree") {
          const result = row.execution.arrival.prepared ? "prepared" : true;
          void runtime.settled().then(() => run.finish(result), () => run.finish(false));
        }
        else run.finish(false);
      }
      noteInteraction(); lastTravel = performance.now(); awakeUntil = 0;
      if (before.travel?.reason === "model" && after.space === before.travel.to && after.epoch === before.epoch + Number(before.travel.phase === "exit")) {
        record("space_move_result", { space: after.space, detail: `Arrived in ${after.space}` });
      }
      if (before.travel?.reason === "call-out" && after.space === "desktop" && !runtime.tree?.enabled()) {
        void runtime.settled().then(() => {
          const present = snapshot();
          if (present.epoch !== after.epoch || present.travel || runtime.presentation()?.endpoint !== "pet" || runtime.tree?.enabled()) return;
          const catalog = require("../lib/capability-catalog").surfaceCapabilities(getPack(), { surface: "pet" });
          const actions = ["happy", "meow", "stretch"].filter(action => catalog.performances.includes(action));
          if (actions.length) runtime.router.route({ action: actions[Math.floor(Math.random() * actions.length)] });
          if (Math.random() < 1 / 3) require("./windows").runChatter("poke").catch(() => {});
        });
      }
      return;
    }
    if (journey?.ticket.id === travel.id) {
      if (before.travel?.phase === "exit" && travel.phase === "enter") {
        journey.targetGeneration = life.snapshot(after.activeSurface)?.generation;
      }
      for (const space of [travel.to, travel.from]) {
        if (before.available[space] && !after.available[space] && (space === travel.to || journey.hosts.has(space))) {
          loseHost(journey, space);
          break;
        }
      }
      return;
    }
    const pack = getPack(), controller = getController();
    const stage = getWindow();
    const display = live(stage) && screen.getDisplayMatching(stage.getContentBounds());
    const owner = life.snapshot(after.activeSurface);
    const nativeIdentity = controller?.transitionContext?.();
    const row = journey = { travel, direction: travel.from === "desktop" ? "return" : "exit",
      ticket: { id: travel.id, epoch: after.epoch, roleId: pack?.id, generation: owner?.generation ?? 0,
        sceneGeneration: nativeIdentity?.sceneGeneration ?? 0 }, travelGeneration: owner?.generation,
      display, hosts: new Map(), sequence: 0, startedAt: now() };
    if (state.voiceBusy) require("./voice").cancelVoice(state.voiceSession);
    require("./compose").closeComposeWindow();
    controller?.suspendInput?.();
    queueMicrotask(() => {
      if (row !== journey) return;
      if (!display) return finishWithoutHandoff(row, "missing-display");
      if (!owner) return finishWithoutHandoff(row, "missing-owner");
      if (!pack?.wallpaper) return finishWithoutHandoff(row, "missing-wallpaper");
      row.perch = travel.from === "desktop" && runtime.windowPerch?.busy();
      if (row.perch) runtime.windowPerch.beginTravel();
      prepare(row);
    });
  }
  function moveTo(to, { reason = "tray" } = {}) {
    if (state.hiddenByFullscreen || observation().fullscreen === true) return { ok: false, reason: "fullscreen" };
    if (snapshot().travel) return { ok: false, reason: "moving" };
    return runtime.space.begin(to, { reason });
  }
  function perchTravelLanded() {
    if (!journey?.perch) return;
    const row = journey;
    row.perch = false;
    if (!row.walk && !row.execution) waitForReady(row);
  }
  function perchTravelGesture(type) {
    if (!journey?.perch) return false;
    if (type === "grab" && !journey.grabbed) {
      journey.grabbed = true;
      // A held pet cannot report ground readiness. Resume the deadline after landing.
      timers.clearTimeout(completion);
      return true;
    }
    if (type === "release" && journey.grabbed) { perchTravelLanded(); return true; }
    return false;
  }
  function treeMoveToSpace(to, signal) {
    if (signal.aborted || treeTravel) return Promise.resolve(false);
    const result = moveTo(to, { reason: "tree" });
    if (!result.ok || !result.changed) return Promise.resolve(false);
    if (!result.travel) return runtime.settled().then(() => !signal.aborted, () => false);
    // Report a covered arrival separately so the caller can finish the space
    // step while ordinary body actions still wait for visible presentation.
    return new Promise(resolve => {
      const abort = () => finish(false);
      function finish(ok) {
        if (treeTravel?.finish !== finish) return;
        treeTravel = null;
        signal.removeEventListener("abort", abort);
        resolve(ok);
      }
      treeTravel = { id: result.travel.id, to, finish };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  function moveToSpace({ to } = {}) {
    const { space } = snapshot();
    const result = moveTo(to, { reason: "model" });
    if (result.ok && result.changed) {
      if (!result.travel) record("space_move_result", { space: to, detail: `Arrived in ${to}` });
      return { ok: true, space: to };
    }
    const reason = result.reason || (to === space ? "already-there" : "unavailable");
    return spaceFailure(reason, space);
  }
  function currentTravelHost(space, { win, frame }) {
    return windowFor(space) === win && live(win) && win.webContents.mainFrame === frame &&
      (!runtime.ownsTravelReport || runtime.ownsTravelReport(space === "desktop" ? "pet" : space,
        { sender: win.webContents, senderFrame: frame }));
  }
  function currentPreparedArrival(row, here) {
    const current = getController()?.transitionContext?.();
    return current?.travelId === row.ticket.id && current.spaceEpoch === here.epoch &&
      current.roleId === row.ticket.roleId && current.sceneGeneration === row.ticket.sceneGeneration &&
      current.generation === row.targetGeneration && current.generation === life.snapshot("wallpaper")?.generation;
  }
  function tryArrival(row) {
    const receipt = row?.execution?.arrival;
    if (!receipt || row.outcome) return;
    const here = snapshot();
    if (here.travel?.id !== row.ticket.id || here.travel.phase !== "enter" ||
        here.epoch !== receipt.targetEpoch || !currentTravelHost(receipt.space, receipt.host) ||
        (receipt.prepared && !currentPreparedArrival(row, here))) {
      row.execution.arrival = null;
      return;
    }
    if (receipt.prepared) {
      const obs = observation();
      if (obs.fullyOccluded !== true || obs.fullscreen !== false || state.hiddenByFullscreen) return;
    }
    if (row.execution.waiting.size) return;
    settleTravel(row, "arrived", "painted-arrival");
  }

  function onTravelReport(event, report) {
    const row = journey;
    if (!row || row.outcome) return false;
    const endpoint = [...row.hosts].find(([space, host]) => currentTravelHost(space, host) &&
      event?.sender === host.win.webContents && event.senderFrame === host.frame);
    if (!endpoint) return false;
    const [space, host] = endpoint;
    if (!report || Array.isArray(report) || typeof report !== "object" ||
        !Object.keys(row.ticket).every(key => report[key] === row.ticket[key]) || report.sequence !== row.sequence) return false;
    const here = snapshot();
    if (here.travel?.id !== row.ticket.id || here.epoch !== row.ticket.epoch + Number(here.travel.phase === "enter")) return false;
    const fields = { ready: space === "desktop" ? ["stage"] : ["bounds", "foot", "atHome"],
      gate: ["edge", "stage"], arrived: ["targetEpoch", "prepared"], halfway: [], played: ["petBounds"], started: [], failed: [] };
    if (!Object.hasOwn(fields, report.type) || Object.keys(report).some(key =>
      !Object.hasOwn(row.ticket, key) && key !== "sequence" && key !== "type" && !fields[report.type].includes(key))) return false;
    if (report.type === "failed") { loseHost(row, space); return true; }
    if (report.type === "ready" && !host.ready && !row.execution && row.sequence === 0) {
      if (space === "wallpaper") {
        if (report.bounds != null && (!validRect(report.bounds) ||
            !Object.values(report.bounds).every(n => Number.isFinite(n) && Math.abs(n) <= 100000))) return false;
        if (report.foot != null && (!Array.isArray(report.foot) || report.foot.length !== 2 ||
            !report.foot.every(n => Number.isFinite(n) && Math.abs(n) <= 100000))) return false;
        if (report.atHome != null && typeof report.atHome !== "boolean") return false;
        const hasBounds = validRect(report.bounds);
        const atHome = report.bounds == null && report.atHome === true;
        if (row.direction === "exit" && (hasBounds || atHome)) {
          row.source = { bounds: report.bounds, foot: report.foot, atHome, painted: true };
          row.poseGeneration = row.ticket.generation;
          row.poseScene = row.ticket.sceneGeneration;
        }
      } else if (!updateStage(row, host.win, report.stage)) return false;
      host.ready = true;
      tryReady(row);
      return true;
    }
    if (space === "desktop" && !row.execution && row.walk) {
      if (report.type === "halfway" && (row.walk === "edge" || row.edgeRecovery)) {
        row.halfway = true;
        row.walk = "edge";
        row.edgeRecovery = false;
        return true;
      }
      if (report.type !== "gate" || typeof report.edge !== "boolean" || (report.edge && row.walk !== "edge") || !updateStage(row, host.win, report.stage)) return false;
      if (report.edge === true) { row.walk = "edge-done"; row.halfway = true; }
      routeGate(row, report.edge ? "edge-handoff" : "takeoff");
      return true;
    }
    if (!row.execution) return false;
    if (report.type === "played") {
      const { refreshExitSmoke, swapAt } = row.execution;
      const bounds = report.petBounds;
      if (space !== "desktop" || !refreshExitSmoke || here.travel.phase !== "exit" || wallClock() >= swapAt ||
          !validRect(bounds) || Object.keys(bounds).length !== 4 ||
          !Object.values(bounds).every(value => Number.isFinite(value) && Math.abs(value) <= 100000)) return false;
      if (!refreshExitSmoke(bounds)) return false;
      row.execution.refreshExitSmoke = null;
      return true;
    }
    if (report.type === "started") {
      if (wallClock() >= row.execution.startBy || !row.execution.waiting.delete(space)) return false;
      if (!row.execution.waiting.size) timers.clearTimeout(row.startDeadline);
      tryArrival(row);
      return true;
    }
    if (report.type !== "arrived" || space !== row.travel.to ||
        here.travel.phase !== "enter" || report.targetEpoch !== here.epoch) return false;
    const prepared = Object.hasOwn(report, "prepared");
    if (prepared && (report.prepared !== true || space !== "wallpaper" || !host.ready ||
        row.execution.waiting.has(space) || wallClock() < row.execution.arrivalAt ||
        !currentPreparedArrival(row, here))) return false;
    // Cover can change while the report is in flight. A normal paint takes
    // precedence even if it is still waiting for the other host to start.
    if (!prepared || !row.execution.arrival) {
      row.execution.arrival = { space, host, targetEpoch: report.targetEpoch, prepared };
    }
    tryArrival(row);
    return true;
  }

  function updateStage(row, win, stage) {
    if (!stage || !validRect(stage.frame) || ![stage.foot?.x, stage.foot?.y, stage.width, stage.groundY, stage.minY].every(
      value => Number.isFinite(value) && Math.abs(value) <= 100000) ||
      stage.width <= 0 || typeof stage.canWalk !== "boolean") return false;
    const bodies = stage.bodies;
    if (bodies !== undefined && !(validRect(bodies?.left) && validRect(bodies?.right) &&
      [bodies.left, bodies.right].every(rect => ["left", "top", "right", "bottom"].every(key => Math.abs(rect[key]) <= 100000)))) return false;
    if (stage.facing !== undefined && stage.facing !== "left" && stage.facing !== "right") return false;
    const origin = win.getContentBounds();
    const display = screen.getDisplayMatching(origin);
    if (display.id !== row.display.id || (row.stage && ["x", "y", "width", "height"].some(key => origin[key] !== row.stage.origin[key]))) {
      finishTravel({ immediate: true, reason: "stage-geometry-changed" });
      return false;
    }
    row.stage = { origin, foot: { x: origin.x + stage.foot.x, y: origin.y + stage.foot.y },
      groundY: origin.y + stage.groundY, frame: moveRect(stage.frame, origin.x, origin.y), minY: stage.minY,
      width: stage.width, canWalk: stage.canWalk, facing: stage.facing ?? "right",
      ...(bodies && { bodies: { left: moveRect(bodies.left, origin.x, origin.y), right: moveRect(bodies.right, origin.x, origin.y) } }) };
    // Re-evaluating a walk or replacing a lost source can reset the phase timer.
    row.deadline ??= after(2 * walkingDeadline(row) + ARRIVAL_TIMEOUT, () => {
      if (row === journey) finishTravel({ immediate: true, reason: "journey-timeout" });
    });
    return true;
  }

  function wallpaperBody(here, viewport, size) {
    const pose = state.wallpaperPose;
    if (!pose?.bodyReady || pose.identity?.epoch !== here.epoch || !pose.bounds || !size) return null;
    const scale = Math.min(viewport.width / size.width, viewport.height / size.height);
    const x = (viewport.width - size.width * scale) / 2, y = (viewport.height - size.height * scale) / 2;
    const [left, top, right, bottom] = pose.bounds;
    return { left: x + left * scale, top: y + top * scale, right: x + right * scale, bottom: y + bottom * scale };
  }
  function desktopHit(point) {
    const here = snapshot();
    if (here.space !== "wallpaper" || !here.available.wallpaper || state.hiddenByFullscreen || observation().fullscreen === true) return;
    const controller = getController();
    const viewport = controller?.getDisplay()?.bounds, size = controller?.sceneSize();
    if (!viewport || !size) return;
    const x = point.x - viewport.x, y = point.y - viewport.y;
    if (x < 0 || x >= viewport.width || y < 0 || y >= viewport.height) return;
    const body = wallpaperBody(here, viewport, size);
    return { here, x, y, body: body && x >= body.left && x <= body.right && y >= body.top && y <= body.bottom ? body : null };
  }

  let hand = null;
  function dragTarget(point) {
    const hit = desktopHit(point);
    if (!hit?.body || hit.here.travel || !hit.here.allowed.desktop || !hit.here.available.desktop ||
        runtime.presentation()?.endpoint !== "wallpaper") return;
    const wall = getWallpaper(), source = live(wall), stage = getWindow(), frame = live(stage);
    if (!source || !frame || stage !== state.stageWindow) return;
    return first => {
      const here = snapshot(), controller = getController();
      if (here.epoch !== hit.here.epoch || here.travel || !here.available.desktop || !here.allowed.desktop ||
          state.hiddenByFullscreen || observation().fullscreen === true ||
          runtime.presentation()?.endpoint !== "wallpaper" || wall !== getWallpaper() || live(wall) !== source ||
          stage !== getWindow() || live(stage) !== frame || nonPointerBusy()) return;
      const viewport = controller?.getDisplay()?.bounds;
      const body = viewport && wallpaperBody(here, viewport, controller.sceneSize());
      if (!body) return;
      const smoke = Smoke.prepare({ wallpaperBounds: [body] })?.wallpaper;
      const result = runtime.space.set("desktop", { reason: "wallpaper-grab" });
      if (!result.ok || !result.changed) return;
      noteInteraction();
      lastTravel = performance.now();
      const epoch = here.epoch + 1;
      try { wall.webContents.send("wallpaper-grab", { epoch, smoke }); } catch { /* background closed */ }

      // The stage already samples the cursor for hover. Only transfer the
      // down/up edges, retaining an early release across the clear ACKs.
      let started = false, release = null;
      function deliver(type, dip) {
        if (stage !== getWindow() || live(stage) !== frame) return false;
        try {
          const origin = stage.getContentBounds();
          stage.webContents.send("wallpaper-grab", { epoch, type, x: dip.x - origin.x, y: dip.y - origin.y });
          return true;
        } catch { return false; }
      }
      function finish(type, point) {
        if (hand !== finish) return;
        if (started) deliver(type, point || first);
        else if (type === "release") { release = point; return; }
        hand = null;
      }
      hand = finish;
      void runtime.settled().then(() => {
        if (hand !== finish) return;
        if (snapshot().epoch !== epoch || snapshot().travel || state.hiddenByFullscreen ||
            runtime.presentation()?.endpoint !== "pet") { finish("cancel"); return; }
        started = deliver("start", release || screen.getCursorScreenPoint());
        if (!started) hand = null;
        else if (release) finish("release", release);
      }).catch(() => finish("cancel"));
      return finish;
    };
  }

  function onDesktopPress({ point, double }) {
    const hit = desktopHit(point);
    if (!hit) return;
    const { here, x, y, body } = hit;
    const wallpaper = getWallpaper();
    if (wallpaper && !wallpaper.isDestroyed()) {
      try {
        wallpaper.webContents.send("wallpaper-desktop-press", {
          x, y, epoch: here.epoch, double
        });
      } catch { /* The wallpaper may have closed after the click. */ }
    }
    if (here.travel) return;
    if (body && !double) {
      noteInteraction();
      const asleep = ["asleep", "falling_asleep"].includes(life.snapshot("wallpaper")?.phase);
      const position = runtime.modelPosition?.()?.position;
      record("poke", { asleep, space: "wallpaper", ...(position == null ? {} : { position }) });
      if (runtime.tree?.enabled()) {
        runtime.tree.dispatch("wallpaperPoke");
        return;
      }
      if (asleep) {
        awakeUntil = performance.now() + 10 * MINUTE;
        runtime.router.route({ action: "idle", source: "space-gesture" });
      } else {
        const catalog = require("../lib/capability-catalog").surfaceCapabilities(getPack(), { surface: "wallpaper" });
        const actions = ["happy", "meow", "stretch"].filter(action => catalog.performances.includes(action));
        if (actions.length) runtime.router.route({ action: actions[Math.floor(Math.random() * actions.length)], source: "space-gesture" });
      }
      return;
    }
    if (!double) return;
    const position = runtime.modelPosition?.()?.position;
    if (runtime.tree?.enabled()) {
      if (!here.allowed.desktop || !here.available.desktop || runtime.tree.dispatch("calledOut")) return;
    }
    const result = moveTo("desktop", { reason: "call-out" });
    if (result.ok && result.changed) record("call_out", { space: "wallpaper", ...(position == null ? {} : { position }) });
  }

  function tick() {
    const here = snapshot(), now = performance.now();
    const obs = observation(), fullscreen = state.hiddenByFullscreen || obs.fullscreen === true;
    if (hand && fullscreen) hand("cancel");
    if (fullscreen && here.travel) finishTravel({ immediate: true, reason: "fullscreen" });
    const row = journey;
    if (!fullscreen && preparingWallpaperExit() && row.stage && obs.fullyOccluded === true) {
      routeGate(row, "initial", true);
    }
    if (row && !row.execution && row.walk === "edge" && !row.halfway) {
      const sample = getController()?.transitionSnapshot?.();
      if (sample?.ok && sample.sampleStartedAt > row.edgeObservation.at) {
        const geo = geometry(row, sample);
        const jump = Boolean(jumpPlan(row, geo));
        const becameClear = jump && row.edgeObservation.jump === false;
        row.edgeObservation = { at: sample.sampleStartedAt, jump };
        if (becameClear) {
          logRoute(row, "mid-walk", "jump", "jump-became-clear", geo, sample);
          walk(row, "approach", geo, row.side);
        }
      }
    }
    const cameBack = wasFullscreen && obs.fullscreen === false;
    if (typeof obs.fullscreen === "boolean") wasFullscreen = fullscreen;
    // WindowFromPoint checks ownership at both mouse edges. An exposed desktop
    // should receive its first click even while another window has focus.
    const canObserve = here.space === "wallpaper" && here.available.wallpaper && !fullscreen;
    if (canObserve && !watch) watch = watchPress(onDesktopPress, { dragTarget });
    else if (!canObserve && watch && !hand) { watch(); watch = null; }
    if (runtime.quiet?.isActive() || here.space !== "wallpaper" || obs.fullyOccluded === false) occludedAt = null;
    else if (obs.fullyOccluded === true) occludedAt ??= now;
    const hour = new Date().getHours(), night = hour >= 23 || hour < 7;
    if (runtime.tree?.enabled() || runtime.scriptSchedule) {
      const local = localBusy();
      runtime.tree.tick({ fullscreen, fullscreenExited: cameBack, busy: busy(local), localBusy: local,
        stageOnly: Boolean(local && !nonPointerBusy()),
        systemIdleSeconds: require("./autonomy").getActiveController()?.readSystemIdleSeconds?.(),
        occluded: obs.fullyOccluded === true && here.space === "wallpaper",
        occludedForMs: occludedAt === null ? 0 : now - occludedAt,
        sinceTravelMs: Number.isFinite(lastTravel) ? now - lastTravel : Number.MAX_SAFE_INTEGER });
      if (runtime.tree.enabled() || runtime.scriptSchedule?.ownsIdle()) return;
    }
    if (runtime.quiet?.isActive() || fullscreen || here.travel || busy() || !here.activeSurface) return;
    if (here.space === "desktop") {
      if (now - lastTravel >= MINUTE && now - lastInteraction >= 20 * MINUTE && here.allowed.wallpaper && here.available.wallpaper) {
        const result = moveTo("wallpaper", { reason: "idle-return" });
        if (result.ok) record("long_idle", { space: "desktop" });
      }
      return;
    }
    if (cameBack && !night && here.allowed.desktop) { moveTo("desktop", { reason: "fullscreen-exit" }); return; }
    if (occludedAt !== null && !night && now - occludedAt >= 30 * MINUTE && now >= nextConsideration && here.allowed.desktop) {
      nextConsideration = now + 30 * MINUTE;
      if (Math.random() < 0.5) moveTo("desktop", { reason: "occluded" });
      return;
    }
    if (obs.fullyOccluded === true || !runtime.presentation() || life.snapshot("wallpaper")?.relocating) return;
    const rests = require("../lib/capability-catalog").surfaceCapabilities(getPack(), { surface: "wallpaper" }).rests;
    const posture = night || now - lastInteraction >= 10 * MINUTE ? "sleep" : "lie";
    if (posture === lastAttempt || now < awakeUntil || !rests.includes(posture)) return;
    const result = runtime.router.route({ action: posture });
    if (result.ok) lastAttempt = posture;
  }
  const timer = timers.setInterval(tick, 1000);
  timer?.unref?.();
  Object.assign(runtime, { moveTo, moveToSpace, treeMoveToSpace, finishTravel, travelChanged, noteInteraction,
    perchTravelLanded, perchTravelGesture, onTravelReport, preparingWallpaperExit,
    travelObservationChanged: () => tryArrival(journey), travelHostLost(endpoint) {
      if (endpoint === "pet") hand?.("cancel");
      const space = endpoint === "pet" ? "desktop" : endpoint;
      if (journey?.hosts.has(space)) loseHost(journey, space);
    }, stopTravel() {
    treeTravel?.finish(false);
    if (journey) logSettlement(journey, snapshot().travel?.phase, "shutdown");
    hand?.("cancel");
    timers.clearInterval(timer); clearTimers(journey); watch?.(); journey = null;
  } });
}

module.exports = { attachTravel, spaceFailure };
