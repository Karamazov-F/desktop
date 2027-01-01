"use strict";
const { isDeepStrictEqual } = require("node:util");
const { createBehaviorRunner } = require("../lib/behavior-tree");
const { surfaceCapabilities, MOVE_IDS } = require("../lib/capability-catalog");
const { getLanguage, t } = require("../lib/i18n");
const { nestContains } = require("../lib/pet-nest-geometry");
const { capabilityTable, DISTANCE } = require("../lib/capability-table");
const { createClockService, formatLocalTimestamp } = require("../lib/clock-service");
const { playScript, playbackLines } = require("../lib/script-player");
const { isFallback, WINDOW_BUCKETS } = require("../lib/script-library");
const { pickScript, ACTIVITY_INTERVAL_MS, SPEECH_GAP_MS } = require("../lib/script-picker");
const { analyzeSteps, conditionsMatch } = require("../lib/script-steps");
const { createSystemIdle } = require("../lib/system-idle");
const { bindGenericScripts, defaultBehavior, legacyGreeting } = require("../lib/generic-scripts");
const { openScriptState } = require("../lib/script-state");
const { modelAvailability } = require("../lib/model-availability");
const { walkToNest } = require("./pet-position-motion");
const { createModelReact } = require("./model-react");
const { createInteractionRound } = require("./script-interaction-round");
const { sameOwner } = require("../lib/freshness");
const { applySpacePolicy, spacePolicyFacts, supportsWindowNap, withNightReturn } = require("./pet-space-policy");
const { strollWindow } = require("./pet-window-stroll");
const diagnostics = require("./behavior-diagnostics");

// Look only as far as the first certain movement. Once position may
// change or a branch can be taken, only playback can decide.
function openingWalk(steps) {
  for (const step of steps) {
    if (step.op === "walk") return step.onFail === "skip" ? undefined : step.dir;
    if (step.op === "repeat") {
      // The first round is guaranteed. Only a stationary round can be skipped over.
      if (step.steps.every(stationary)) continue;
      return openingWalk(step.steps);
    }
    if (step.op === "together") {
      const walk = step.steps.find(child => child.op === "walk");
      if (walk) return walk.onFail === "skip" ? undefined : walk.dir;
      if (step.steps.every(stationary)) continue;
    }
    if (!stationary(step)) break;
  }
}

function stationary(step) {
  return ["pose", "act", "emote", "wait", "say", "face"].includes(step.op);
}

const STAGE_EVENTS = new Set(["desktopPoke", "desktopPetStart", "desktopPetEnd", "grab", "release"]);
const PROPOSAL_EVENTS = new Map([
  ["perform", "autonomyPerform"], ["rest", "autonomyPerform"], ["move", "autonomyMove"],
  ["move_to", "autonomyMove"], ["move_to_space", "autonomySwitchSpace"],
]);
const PROPOSAL_REJECTED = Object.freeze({ ok: false, reason: "behavior-tree-rejected" });
const PLAY_RECEIPTS = new Set(["started", "settled", "completed", "painted_sleep", "painted_awake"]);
const NAP = { minMs: 45_000, maxMs: 90_000 };
const WELCOME_EXPRESSION_MS = 3000; // Default lifetime in renderer/expression-view.js.
const GREET_WINDOW_MS = 5 * 60_000;
const LEGACY_GREETING = { type: "guard", when: { event: "appeared" },
  child: { type: "action", name: "runScript", args: { bucket: "greet" } } };
const returnScene = ({ when }) => when.returned === true ||
  when.previousIdleMinutesMin !== undefined || when.previousIdleMinutesMax !== undefined;

const ratio = n => Number.isFinite(n) && n >= 0 && n <= 1;
const clipExists = (data, clip) => typeof clip === "string" && Object.hasOwn(data?.states || {}, clip) &&
  Boolean(data.states[clip]?.frames?.length) && !MOVE_IDS.has(clip);

function attachPetBehaviorTree({ runtime, life, getStage, getObservation, chatter, record, getSettings,
    now = () => performance.now(), random = Math.random, timers = globalThis,
    userData, reportRecovery, scriptClock, scriptActions = {}, handbook = require("./handbook").getActive() }) {
  let pack = null, runner = null, held = false, petting = false, handoff = null, activityLevel = "balanced";
  let clipHintId = 0;
  let scriptStore, activeScript, greeting, hiddenNap, scriptNap;
  let scriptGrab, pickup, scriptPetting = false, pendingChat, scriptPoke;
  let openingGreetingSpoken = false, hasPickup = false;
  const lastSpoke = new Map(), lastWelcome = new Map();
  const readClock = scriptClock ?? createClockService().now;
  let lastInteraction = now(), nextScriptIdle = 0;
  const systemIdle = createSystemIdle(now);
  let idleEpoch = 0, powerPaused = false;
  let policy = {};
  let nestAction = null;
  let localGateClosed = false;
  let eventFallback, reactionProposal;
  const memory = new Map(), marks = new Map(), limits = new WeakMap(), nestAnchors = new WeakMap();
  const caughtFood = new WeakMap();
  const here = () => runtime.space?.snapshot();
  const owner = () => life.snapshot();
  const visible = () => {
    const location = here(), token = runtime.presentation();
    return Boolean(token && location?.activeSurface) && token.endpoint === location.activeSurface && token?.epoch === location?.epoch &&
      (!token.isCurrent || token.isCurrent()) && token.window?.isVisible?.() !== false;
  };
  const enabled = () => Boolean(runner);
  const canAct = () => {
    const body = owner();
    return body?.roleId === pack?.id && visible() && !here()?.travel && !body?.relocating && !held;
  };
  function canComeOutFromOcclusion(bucket, event) {
    if (bucket !== "comeOut" || event !== "spacePolicy" || policy.occluded !== true) return false;
    const location = here(), body = owner();
    return location?.space === "wallpaper" && location.activeSurface === "wallpaper" && !location.travel &&
      body?.roleId === pack?.id && body?.surface === "wallpaper" && body.epoch === location.epoch && !body.relocating && !held;
  }
  const scriptsEnabled = enabled;
  const isQuiet = () => runtime.quiet?.isActive() === true;
  const gateClosed = () => isQuiet() || localGateClosed || policy.busy || policy.localBusy || policy.fullscreen;
  const scriptPlaying = () => Boolean(activeScript && !activeScript.signal.aborted);
  const schedule = () => runtime.scriptSchedule;
  const windowResident = () => runtime.windowPerch?.resident?.() === true;
  const wakeSchedule = () => schedule()?.wake();
  const bodyBusy = () => runtime.play?.active() || held || petting || Boolean(life.getPlacement?.()?.held || life.getPlacement?.()?.airborne ||
    runtime.isDirectOperation?.());
  // The bundled idle branch waits before starting a script. A schedule can take that slot.
  const strolling = () => runner?.currentAction() === "windowStroll";
  const treeBlocksSchedule = () => strolling() || runner?.isBusy(pack?.behaviorTree === defaultBehavior ? "idle" : undefined);
  const canSchedule = () => canAct() && !gateClosed() && !bodyBusy() && !policy.occluded &&
    !pendingChat && !runtime.food?.active() && !handoff && !scriptPlaying() && !reactions.busy() && !treeBlocksSchedule();
  function cancelScript() {
    if (activeScript?.controller) activeScript.controller.abort();
    else if (eventFallback && activeScript?.branchSignal === eventFallback.signal) eventFallback.abort();
    else if (activeScript) runner?.cancelEvent(activeScript.event);
  }
  const needsGround = () => runtime.windowPerch?.busy() === true;
  const ensureGround = signal => runtime.windowPerch?.ensureGround(signal) ?? true;
  // A stationary pointer may own the mouse lease while Mochi hides the fish.
  // The idle branch's own wait is free time; even a silent running scene is not.
  function fishingLevel() {
    if (pack?.id !== "cat-niangao" || !enabled() || getSettings()?.autonomyEnabled !== true ||
        localGateClosed || isQuiet() || policy.fullscreen || policy.occluded ||
        ((policy.busy || policy.localBusy) && !policy.stageOnly) || scriptPlaying() ||
        pendingChat || handoff || nestAction || reactions.busy() || treeBlocksSchedule() ||
        needsGround() || bodyBusy() || runtime.food?.active() || here()?.space !== "desktop" ||
        !canAct() || owner()?.phase !== "awake" || life.getPlacement?.()?.inNest) return null;
    return activityLevel;
  }
  function syncPerchIdle() {
    // A canceled stroll may still be on the sill. The next idle countdown
    // must not suppress the existing five-second return for a temporary visit.
    runtime.windowPerch?.updateIdle(() => canAct() && !petting &&
      (!runner?.isBusy() || (supportsWindowNap(pack) && !treeBlocksSchedule())) &&
      !scriptPlaying() && !reactions.busy() && !runtime.isDirectOperation?.());
  }
  const reactions = createModelReact({ owner, now, timers, record, facts: () => facts(), gateClosed,
    bodyBusy,
    transfer: () => Boolean(handoff || here()?.travel),
    currentScript: () => scriptPlaying() ? activeScript.player : null,
    waitForStoppedMotion: () => runtime.positionMotion?.whenStopped?.(),
  });
  const dataFor = surface => surface === "wallpaper" ? pack?.wallpaper : pack;
  const nest = () => pack?.kind === "pet" && here()?.allowed.desktop && here()?.available.desktop
    ? runtime.getNest?.() : null;
  const facts = (clock = readClock()) => {
    const location = here(), body = owner(), time = now(), obs = getObservation() || {};
    const data = dataFor(body?.surface);
    const bed = nest();
    const seated = nestAction?.seated && runner?.isActive(nestAction.signal);
    const meal = scriptStore?.state.facts.lastMeal;
    const position = runtime.modelPosition?.()?.position ?? null;
    const cursor = pack?.behaviorTree?.version === 2 ? runtime.positionMotion?.cursorPosition?.() ?? null : null;
    return Object.fromEntries([
      ...memory, ...Array.from(marks, ([key, markedAt]) => ["elapsed." + key, time - markedAt]),
      ...Object.keys(data?.states || {}).map(clip => ["canPlay." + clip, clipExists(data, clip)]),
      ["space", location?.space], ["asleep", ["asleep", "waking", "falling_asleep"].includes(body?.phase)],
      ["held", held], ["petting", petting], ["activityLevel", activityLevel],
      ["scriptLibrary", scriptsEnabled()],
      ["modelReady", modelAvailability(getSettings()) === "ready"],
      ["desktopAvailable", location?.allowed.desktop === true && location.available.desktop === true],
      ["wallpaperAvailable", location?.allowed.wallpaper === true && location.available.wallpaper === true],
      ["nestAvailable", Boolean(bed && (!bed.moving || seated)) && clipExists(pack, "lie")],
      ["foodAvailable", runtime.food?.available() === true],
      ["windowAvailable", runtime.windowPerch?.windowAvailable() === true],
      ["onWindow", runtime.windowPerch?.onWindow() === true],
      ["windowResident", windowResident()],
      ["idleForMs", time - lastInteraction], ["sinceTravelMs", policy.sinceTravelMs ?? Number.MAX_SAFE_INTEGER],
      ["systemIdleMs", systemIdle.currentMs()],
      ["companionDays", scriptStore?.state.facts.companion?.days ?? 0],
      ...spacePolicyFacts(policy, obs, clock.localHour), ["localHour", clock.localHour],
      ["weekday", clock.weekday == null ? null : clock.weekday || 7], ["localDate", clock.localDate],
      ["mealAgoMs", meal ? Math.max(0, clock.utcMs - meal.at) : null],
      ["inNest", body?.surface === "pet" && life.getPlacement?.()?.inNest === true],
      ["position", position], ["cursorAvailable", cursor !== null],
      ["cursorNear", position !== null && cursor !== null && Math.abs(position - cursor) <= 1 / 12],
      ["resting", body?.phase === "resting"], ["occluded", location?.space === "wallpaper" && obs.fullyOccluded === true],
      ["fullscreenExited", policy.fullscreenExited === true],
      ["canWalk", surfaceCapabilities(pack, { surface: body?.surface }).directions.length > 0 && position !== null],
    ]);
  };

  function wait({ minMs, maxMs = minMs, floorMs = 0 }, { signal, event }) {
    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || minMs < 0 || maxMs < minMs || maxMs > 600_000 || !Number.isFinite(floorMs) || floorMs < 0 || floorMs > 600_000 || signal.aborted) return false;
    return new Promise(resolve => {
      function finish(ok) {
        timers.clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve(ok);
      }
      const abort = () => finish(false);
      // Keep the original abortable wait; select once from current facts after
      // the visual ends. Scheduled scenes and returns can still take this slot.
      function due() {
        if (event?.type === "idle" && pack?.behaviorTree === defaultBehavior && life.isFishing?.()) {
          timer = timers.setTimeout(due, 200);
        } else finish(true);
      }
      let timer = timers.setTimeout(due, Math.max(floorMs, minMs + random() * (maxMs - minMs)));
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  async function play({ clip, until = "settled", atNest = false }, { signal, branchSignal = signal, moment, sleepScene }) {
    if (atNest && needsGround() && !await ensureGround(signal)) return false;
    const identity = owner();
    if (!canAct() || !identity || !clipExists(dataFor(identity.surface), clip) || !PLAY_RECEIPTS.has(until)) return false;
    const target = atNest === true && identity.surface === "pet" ? nest() : null;
    if (atNest && (!target || !["lie", "sleep"].includes(clip))) return false;
    if (target && clip === "lie") {
      if (target.moving && !nestAnchors.has(branchSignal)) return false;
      nestAnchors.set(branchSignal, target);
      nestAction = { signal: branchSignal, target, seated: true };
    }
    if (target && clip === "sleep") {
      const previous = nestAnchors.get(branchSignal);
      if (life.getPlacement?.()?.inNest !== true &&
          (previous?.anchorX !== target.anchorX || previous.anchorY !== target.anchorY)) return false;
      nestAnchors.set(branchSignal, target);
      nestAction = { signal: branchSignal, target, seated: true };
    }
    if (until === "painted_sleep" && clip === "sleep" && identity.phase === "asleep") return true;
    // If there is no sleep to wake from, the responsive loop receipt suffices.
    const receipt = until === "painted_awake" && identity.phase !== "asleep" && identity.phase !== "waking" ? "settled" : until;
    let watched = null, dispatched;
    const result = runtime.router.route({ action: clip, source: "tree", permission: "tree", identity,
      ...(moment ? { witnessMoment: true } : {}),
      ...(target ? { nestAnchor: { x: target.anchorX, y: target.anchorY } } : {}),
      onDispatched: intent => { dispatched = intent; watched = life.waitForTreeAction(intent, receipt, signal); } });
    if (sleepScene && dispatched && ["awake", "resting"].includes(identity.phase)) {
      const nap = sleepScene.nap = { intent: dispatched, sill: runtime.windowPerch?.lossSignal?.() };
      if (nap.sill) runtime.windowPerch.landing().then(landed => { nap.landed = landed; });
    }
    if (moment && result.ok && watched) {
      const ok = await watched;
      moment.action(ok && life.wasObserved(clip, dispatched));
      return ok;
    }
    return Boolean(result.ok) && (watched || false);
  }

  const canStartNap = () => canAct() && !gateClosed() && !bodyBusy() && !runtime.food?.active() &&
    !pendingChat && !handoff && ["awake", "resting"].includes(owner()?.phase);

  // The regular policy tick leaves the player free for later scenes. On
  // support loss only a confirmed landing can finish the canceled sleep.
  function sameScriptSleep(nap, body = owner()) {
    return (body?.phase === "asleep" && sameOwner(nap.intent, body) && body.intentId === nap.intent.intentId) ||
      (nap.sill && life.wasSleepCanceled(nap.intent));
  }
  function wakeScriptNap() {
    const nap = scriptNap;
    if (!nap) return false;
    const body = owner(), descending = nap.sill && nap.sill !== runtime.windowPerch.lossSignal();
    if (!sameScriptSleep(nap, body) || nap.landed === false) { scriptNap = null; return false; }
    if (descending) {
      if (!nap.landed || needsGround()) return false;
    } else if (now() < nap.until || body.phase !== "asleep") return false;
    if (isQuiet() || powerPaused || policy.fullscreen || !canAct() || bodyBusy() ||
        handoff || scriptPlaying() || reactions.busy() || runtime.food?.active() || treeBlocksSchedule()) return false;
    const bed = body.surface === "pet" && life.getPlacement()?.inNest && nest();
    const result = runtime.router.route({ source: "tree", permission: "tree", identity: body,
      action: bed ? "lie" : "idle", ...(bed && { nestAnchor: { x: bed.anchorX, y: bed.anchorY } }) });
    if (!result.ok) return false;
    scriptNap = null;
    if (body.surface === "wallpaper") markTime({ key: "wallpaperWake" });
    return true;
  }

  async function windowStroll(_args, { signal }) {
    const body = owner(), perch = runtime.windowPerch;
    const ready = () => sameOwner(body, owner()) && canStartNap() && owner().phase === "awake" &&
      here()?.space === "desktop" && !scriptPlaying() && !reactions.busy();
    // Reserve the four existing 30s receipt budgets (up, two walks, down) and the pause.
    if (schedule()?.ownsIdle() || systemIdle.hasReturn() || schedule()?.idleWindowMs?.() < 4 * 30_000 + 2000) return false;
    const completed = await strollWindow({ perch, signal, random, ready, moveTo, wait,
      position: () => runtime.modelPosition?.()?.position });
    if (signal.aborted || !sameOwner(body, owner())) return false;
    if (completed) return markTime({ key: "windowStroll" });
    // Use the normal scene only when it can safely begin on the ground.
    return !ready() || needsGround();
  }

  async function windowNap(_args, { signal }) {
    const perch = runtime.windowPerch, body = owner();
    if (!perch?.onWindow()) {
      if (!perch?.windowAvailable() || life.getPlacement()?.inNest || random() >= 0.7) return false;
      if (!await perch.perch("window", signal)) {
        // Never run a second destination after a takeover or an unresolved fall.
        return signal.aborted || !sameOwner(body, owner()) || !canStartNap() || perch.busy();
      }
    }
    const loss = perch.lossSignal();
    if (!loss || signal.aborted || loss.aborted || !sameOwner(body, owner()) || !canStartNap()) return true;
    // The stage can report both loss and landing before our wait resumes.
    // Keep this binding's receipt even after the host clears the binding.
    const landing = perch.landing();
    const standing = AbortSignal.any([signal, loss]);
    if (await play({ clip: "sleep", until: "painted_sleep" }, { signal: standing })) {
      if (await wait(NAP, { signal: standing })) {
        await play({ clip: "idle", until: "painted_awake" }, { signal: standing });
      }
    }
    // The perch host owns the only descent. Losing the sleep frame
    // interrupts the pose, but life still needs a painted wake after landing.
    // A new visit also returns after waking. A script's existing residence
    // survives a normal nap and remains available to the next window scene.
    if (signal.aborted || (!loss.aborted && windowResident())) return true;
    if (await (loss.aborted ? landing : ensureGround(signal)) &&
        !signal.aborted && sameOwner(body, owner()) && canAct() && !bodyBusy() &&
        ["asleep", "waking"].includes(owner().phase)) {
      await play({ clip: "idle", until: "painted_awake" }, { signal });
    }
    return true;
  }

  async function move({ to, run = false }, context) {
    return ratio(to) && moveTo({ to, run }, context);
  }

  async function moveTo({ to, run }, { signal, resolvedMotion }) {
    const identity = owner();
    if (!canAct() || !identity || signal.aborted || typeof run !== "boolean") return false;
    const result = await runtime.moveToPosition({ to, run, signal, identity, source: "tree", onDirection: resolvedMotion });
    return result.ok === true && sameOwner(identity, owner());
  }

  function scriptWalk({ to, toRatio, dir, distance = DISTANCE.default, run = false }, context) {
    if (dir === undefined) {
      if (to === "window") return canAct() && (runtime.windowPerch?.walkToWindow({ run, identity: owner(),
        signal: context.signal, onDirection: context.resolvedMotion }) ?? false);
      if (to === "food") return followFood(run, context).then(Boolean);
      if (to === "nest") return walkToCurrentNest({ run, exact: true }, context);
      if (to === "door") {
        if (!pack?.wallpaper) return false;
        const side = pack.wallpaper.door || "right";
        to = here()?.space === "wallpaper" ? Number(side === "right") : runtime.positionMotion?.desktopDoorPosition(side);
        if (!ratio(to)) return false;
      }
      return moveTo({ to: toRatio ?? to, run }, context);
    }
    const identity = owner(), { signal } = context;
    if (!canAct() || !identity || signal.aborted || distance < DISTANCE.minimum || distance > DISTANCE.maximum) return false;
    let watched;
    const result = runtime.router.route({ behavior: { type: "move", direction: dir, distance, run }, source: "tree",
      permission: "tree", ownedByTree: true, identity,
      onDispatched: intent => { watched = life.waitForTreeAction(intent, "completed", signal); } });
    return result.ok === true && (watched ?? false);
  }

  async function moveToNest(_args, context) {
    return walkToCurrentNest({}, context);
  }

  async function walkToCurrentNest({ run = false, exact = false }, context) {
    const target = nest(), identity = owner();
    if (!target || target.moving || !identity || !canAct()) return false;
    if (needsGround() && (!await ensureGround(context.signal) || !sameOwner(identity, owner()))) return false;
    nestAction = { signal: context.branchSignal ?? context.signal, target };
    const failure = await walkToNest(runtime, target, nest, { source: "tree", identity, signal: context.signal, run,
      onDirection: context.resolvedMotion }, { exact });
    return !failure && sameOwner(identity, owner());
  }

  async function followFood(run, { signal, resolvedMotion }) {
    const identity = owner();
    if (identity?.surface !== "pet" || pack?.kind !== "pet" || signal.aborted || !canAct() || !runtime.food?.target()) return null;
    if (needsGround() && (!await ensureGround(signal) || !sameOwner(identity, owner()))) return null;
    const target = runtime.food?.target();
    const to = target && runtime.positionMotion?.desktopPositionAt(target.x);
    if (!ratio(to)) return null;
    const result = await runtime.moveToPosition({ to, run, followFood: target.id, source: "tree", identity, signal,
      onDirection: resolvedMotion });
    if (!result.ok || signal.aborted || !sameOwner(identity, owner())) return null;
    const latest = runtime.food?.target();
    return latest?.id === target.id && latest.version === target.version ? target : null;
  }

  async function chaseFood(_args, context) {
    const target = await followFood(false, context);
    if (!target) return false;
    const { signal } = context;
    caughtFood.set(signal, target);
    return true;
  }

  function consumeFood(target, signal) {
    return Boolean(target && !signal.aborted && canAct() && !needsGround() && runtime.food?.consume(target));
  }

  async function eat(_args, context) {
    const target = await followFood(false, context);
    if (!consumeFood(target, context.signal)) return false;
    if (activeScript?.event === "food") activeScript.foodConsumed = true;
    context.applied?.();
    return true;
  }

  async function setNest({ toNest }, { signal, applied }) {
    if (!canAct() || owner()?.surface !== "pet" || !nest()) return false;
    const result = await runtime.router.setNest({ to: toNest, signal }, { source: "tree", applied });
    return result.ok && !signal.aborted;
  }

  function roam({ minRatio, maxRatio = minRatio, run = false }, context, strict = false) {
    if (!ratio(minRatio) || !ratio(maxRatio) || minRatio <= 0 || maxRatio < minRatio) return false;
    const position = runtime.modelPosition()?.position;
    if (!ratio(position)) return false;
    const sides = [[-1, position], [1, 1 - position]];
    const choices = sides.filter(([, reach]) => reach >= minRatio);
    if (strict && !choices.length) return false;
    const [direction, reach] = choices.length ? choices[Math.floor(random() * choices.length)] : sides[position > 0.5 ? 0 : 1];
    const distance = choices.length ? minRatio + random() * (Math.min(maxRatio, reach) - minRatio) : Math.min(maxRatio, reach);
    const to = Math.min(1, Math.max(0, position + direction * distance));
    const observed = context.resolvedMotion ? { ...context, resolvedMotion: dir => context.resolvedMotion(dir, to) } : context;
    return distance >= Math.min(minRatio, 0.1) && move({ to, run }, observed);
  }

  function switchSpace({ to }, { signal, event }, eventType = event?.type) {
    return completeSpaceMove(to, signal, { eventType, allowPreparedArrival: true });
  }

  async function completeSpaceMove(to, signal, { eventType, allowPreparedArrival = false } = {}) {
    const location = here();
    if (signal.aborted || held || !["desktop", "wallpaper"].includes(to) || !location || location.travel ||
        !location.allowed[to] || !location.available[to] || handoff) return false;
    if (location.space === to) return canAct();
    const script = activeScript;
    const transfer = handoff = { to, fromEpoch: location.epoch, owner: null };
    try {
      const arrived = await withNightReturn({ to, event: eventType, signal, space: runtime.space, readClock, marks },
        () => runtime.treeMoveToSpace(to, signal));
      if (!arrived || handoff !== transfer || signal.aborted) return false;
      const identity = owner();
      if (here()?.space !== to || here()?.travel || !sameOwner(identity, transfer.owner)) return false;
      // Space steps can finish on the covered host's paint. A model proposal
      // also needs the destination to be ready for the next body action.
      if (allowPreparedArrival && arrived === "prepared") return !held;
      if (!visible()) return false;
      if (identity.relocating && !await life.waitForTreeAction(identity, "painted_awake", signal, { transport: true })) return false;
      return !signal.aborted && sameOwner(identity, owner()) && canAct();
    } finally {
      if (handoff === transfer) handoff = null;
      if (script?.cancelAfterHandoff && activeScript === script) cancelScript();
      wakeSchedule();
    }
  }

  async function runModelBehavior(behavior, signal) {
    const identity = owner();
    if (behavior.type === "move_to_space") {
      const ok = await completeSpaceMove(behavior.to, signal);
      if (!ok) return PROPOSAL_REJECTED;
      if (here()?.epoch !== identity.epoch) {
        const detail = t(behavior.to === "desktop" ? "pet.travel.arrived_desktop" : "pet.travel.arrived_wallpaper");
        record("space_move_result", { space: behavior.to, detail });
      }
      return { ok, space: behavior.to };
    }
    if (behavior.type === "move_to") {
      return runtime.moveToPosition({ ...behavior, identity, signal, source: "autonomy", ownedByTree: true });
    }
    let painted;
    const result = runtime.router.route({ behavior, identity, source: "model", ownedByTree: true,
      onDispatched: intent => { painted = life.waitForTreeAction(intent, "started", signal); } });
    return result.ok && !await painted ? PROPOSAL_REJECTED : result;
  }

  async function propose(behavior, { signal, canProceed, pausedScript } = {}) {
    const type = PROPOSAL_EVENTS.get(behavior?.type);
    const ready = () => (pausedScript || !scriptPlaying()) && !signal?.aborted && canProceed?.() && canAct() && !petting;
    if (!runner || !type || !ready()) return PROPOSAL_REJECTED;
    // Apply the same proposal branches without replacing the parked run.
    const dispatcher = pausedScript ? createBehaviorRunner(pack.behaviorTree, { actions, facts, random }) : runner;
    if (pausedScript) reactionProposal = dispatcher;
    const cancel = () => dispatcher.cancelEvent(type);
    if (pausedScript) signal?.addEventListener("abort", cancel, { once: true });
    let execution, result;
    try {
      const accepted = await dispatcher.dispatch({ type, async execute(treeSignal) {
        if (!ready()) return false;
        const activeSignal = signal ? AbortSignal.any([treeSignal, signal]) : treeSignal;
        // One model request can be admitted at most once, even in a repeated branch.
        execution ??= runModelBehavior(behavior, activeSignal);
        result = await execution;
        return result.ok && !activeSignal.aborted;
      } });
      if (!result || (!accepted && result.ok)) return PROPOSAL_REJECTED;
      return result;
    } finally {
      if (pausedScript) signal?.removeEventListener("abort", cancel);
      if (reactionProposal === dispatcher) reactionProposal = null;
    }
  }

  function proposePlay(action, move, lease) {
    if (move) return propose({ ...move, type: "move" }, lease);
    const capabilities = surfaceCapabilities(pack, { surface: owner()?.surface });
    const behavior = capabilities.rests.includes(action) ? { type: "rest", posture: action } : { type: "perform", action };
    return propose(behavior, lease);
  }

  const validKey = key => typeof key === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(key);
  function remember({ key, value }) {
    if (!validKey(key) ||
        !(value === null || typeof value === "boolean" || typeof value === "string" && value.length <= 64 || Number.isFinite(value))) return false;
    const name = "memory." + key;
    if (!memory.has(name) && memory.size >= 32) return false;
    memory.set(name, value);
    return true;
  }

  function markTime({ key }) {
    if (!validKey(key) || !marks.has(key) && marks.size >= 32) return false;
    marks.set(key, now());
    return true;
  }

  function performScriptStep(step, context, eventType) {
    switch (step.op) {
      case "act":
      case "pose": {
        const clip = step.performance ?? step.posture;
        const identity = owner();
        const data = dataFor(identity?.surface);
        const loop = (clip === "idle" && identity?.surface === "pet") || data?.states?.[clip]?.loop;
        const until = step.posture === "sleep" ? "painted_sleep"
          : step.op === "pose" && ["asleep", "waking"].includes(identity?.phase) ? "painted_awake"
          : loop ? "settled" : "completed";
        const atNest = step.op === "pose" && ["lie", "sleep"].includes(clip) && life.getPlacement?.()?.inNest === true;
        return play({ clip, until, atNest }, context);
      }
      case "walk": return scriptWalk(step, context);
      case "perch": return canAct() && (runtime.windowPerch?.perch(step.toPerch, context.signal) ?? false);
      case "face": return canAct() && (runtime.positionMotion?.face({ direction: step.direction,
        identity: owner(), signal: context.signal, onDirection: context.resolvedMotion }) ?? false);
      case "space": return (canAct() || (step.toSpace === "desktop" &&
        canComeOutFromOcclusion(activeScript?.bucket, activeScript?.event))) &&
        switchSpace({ to: step.toSpace }, context, eventType);
      case "nest": return setNest(step, context);
      case "eat": return eat(step, context);
      case "roam": return roam(step, context, true);
      default: return scriptActions[capabilityTable.capabilities[step.op].host]?.(step, context) ?? false;
    }
  }

  function noteSpeech(roleId) {
    if (scriptsEnabled() && pack.id === roleId) lastSpoke.set(roleId, now());
  }

  // A pointer over the pet is expected during a click, stroke or touchdown.
  const pickupLanding = (event, bucket) => hasPickup &&
    ((event === "release" && bucket === "dropped") || (event === "nestDrop" && bucket === "nestDrop"));
  const blockedForPointer = () => isQuiet() || localGateClosed || policy.fullscreen || (gateClosed() && !policy.stageOnly);
  const pointerResponse = (event, bucket) => pickupLanding(event, bucket) ||
    (event === "desktopPoke" && bucket === "poke") ||
    (event === "desktopPetEnd" && bucket === "petted") ||
    (event === "food" && bucket === "fed");

  // The mouse owns the body. Play only the validated speech step, without
  // replacing an invitation's player or waiting for speech before landing.
  function speakGrab(parentSignal, round) {
    const data = pack?.scriptData, store = scriptStore, current = pickup;
    const override = round?.step.grabLine;
    if (!data || !store || !held || !current || current.tried || parentSignal.aborted ||
        blockedForPointer() || (!override && !hasPickup)) return true;
    current.tried = true;
    const { library, durations } = data;
    const started = readClock(), snapshot = facts(started);
    if (snapshot.space !== "desktop") return true;
    const script = override
      ? { when: { event: "grabbed" }, steps: [{ op: "say", line: override }] }
      : pickScript({ library, bucket: "grabbed", facts: snapshot, state: store.state, now: started.utcMs, random });
    if (!script || script.steps.length !== 1 || script.steps[0].op !== "say") return true;
    const signal = AbortSignal.any([parentSignal, current.controller.signal]);
    const roleId = pack.id;
    const journal = round ? null : handbook?.beginScene(roleId, script);
    let displayed = false;
    const player = playScript({ script, library, durations, signal, random, timers, now, locale: getLanguage(),
      journal, onIncomplete: journal?.miss,
      // The invitation owns the whole playback, even if it borrows a generic pickup line.
      onPresented: round ? (...args) => { displayed = true; round.onPresented?.(...args); } : scriptActions.beginTimeline?.(roleId),
      facts: () => snapshot, wallNow: () => readClock().utcMs, speechRecent: store.speechRecent,
      execute: (step, context) => scriptActions.say?.(step, { ...context, grabId: current.id,
        invitationSignal: round?.invitationSignal }) ?? false,
      onSpeech(pool, id, at) {
        if (signal.aborted || current !== pickup || store !== scriptStore) return;
        if (displayed && round?.journal) round.journal.pickup(playbackLines(library, getLanguage()).lines.get(id));
        if (!override) {
          store.start(script, started.utcMs);
          store.finish(script, started.localDate, true);
        }
        store.speech(pool, id, at);
        noteSpeech(roleId);
      },
    });
    return player.done.then(result => {
      journal?.finish(result.completed && !signal.aborted && current === pickup && store === scriptStore && pack?.id === roleId);
      return true;
    }, () => false);
  }

  function runScript({ bucket }, { signal, event, controller }) {
    if (bucket === "grabbed") return event.type === "grab" && speakGrab(signal);
    const welcome = event.returnFacts?.returned === true;
    if (bucket === "idle" && !welcome && (schedule()?.ownsIdle() || systemIdle.hasReturn())) return true;
    if (bucket === "fed" && !event.localReaction && modelAvailability(getSettings()) === "ready") return true;
    const store = scriptStore;
    const blocked = pointerResponse(event.type, bucket) ? blockedForPointer() : gateClosed();
    if (!scriptsEnabled() || !store || blocked || signal.aborted || scriptPlaying()) return false;
    if (!canAct() && !canComeOutFromOcclusion(bucket, event.type)) return false;
    const started = readClock();
    // Branches continue to see this return even after a new system sample.
    const returnFacts = event.returnFacts ?? (bucket === "idle" ? systemIdle.takeReturn() : null);
    const selectionFacts = { ...facts(started), ...returnFacts };
    const { space } = selectionFacts;
    const resident = selectionFacts.windowResident && WINDOW_BUCKETS.includes(bucket);
    if (resident && !selectionFacts.onWindow) return true;
    const bindGeneric = () => bindGenericScripts(pack, { space, random });
    const primary = pack.scriptData ?? bindGeneric();
    const checkWalk = bucket === "idle" && space === "desktop" && !selectionFacts.onWindow && !selectionFacts.inNest;
    const blockedSides = new Map();
    function fits(script) {
      const dir = openingWalk(script.steps);
      if (!dir) return true;
      if (!blockedSides.has(dir)) blockedSides.set(dir, runtime.router.blockedDesktopWalk(dir));
      return !blockedSides.get(dir);
    }
    let selection;
    const select = (library, accept, onSelection = info => { selection = info; }) => pickScript({
      library, bucket, facts: selectionFacts, onSelection,
      accept: checkWalk ? script => (!accept || accept(script)) && fits(script) : accept,
      state: store.state, now: started.utcMs, random,
      lastSpokeAt: lastSpoke.has(pack.id) ? started.utcMs - (now() - lastSpoke.get(pack.id)) : undefined });
    const needsFallback = !resident && !welcome && primary.missingFallbacks?.some(entry => entry.bucket === bucket && entry.space === space);
    let data = needsFallback ? bindGeneric() : primary;
    let script = select(data.library, welcome ? returnScene : undefined);
    if (!script && welcome && pack.scriptData) {
      // Some existing packs check the return in their branch, not in when.
      const snapshot = scriptFacts(started, store, returnFacts);
      script = select(data.library, candidate => candidate.steps.some(step => step.op === "branch" &&
        step.if.some(({ fact }) => fact === "returned" || fact === "previousIdleMinutes") &&
        conditionsMatch(step.if, snapshot)));
      if (!script && !resident) {
        data = bindGeneric();
        script = select(data.library, returnScene);
      }
    }
    // A missing continuation is a valid rest. Don't run ground fallback actions.
    if (!script) return resident;
    // Vary a repeated no-op only. Never borrow a pack performance, travel,
    // move the pet, consume an authored ID or override a real pose change.
    if (data === pack.scriptData && !welcome && !selectionFacts.onWindow && !selectionFacts.inNest &&
        selection.reason === "only-rest" && store.state.recent.idle?.[0] === script.id && life.atIdle?.()) {
      const generic = bindGeneric();
      const quietGesture = candidate => isFallback(candidate) &&
        !data.library.scripts.some(row => row.id === candidate.id) &&
        candidate.steps.every(step => ["emote", "pose", "wait"].includes(step.op)) &&
        candidate.steps.some(step => step.op === "emote" || ["sit", "lie"].includes(step.posture));
      const alternative = select(generic.library, quietGesture, info => { selection.alternatives = info.candidates; });
      if (alternative) {
        data = generic;
        script = alternative;
        selection.reason = "rest-variety";
      }
    }
    const { library, durations } = data;
    const locale = getLanguage();
    // Leave a confirmed scene room to start. Never cut a running script or a user interaction short.
    const windowMs = bucket === "idle" && !welcome ? schedule()?.idleWindowMs?.() : undefined;
    if (Number.isFinite(windowMs)) {
      const { seconds } = analyzeSteps(script.steps, {
        vocabulary: library.liveVocabulary ?? library.vocabulary, space, onWindow: selectionFacts.onWindow,
        durations, caller: "script", texts: playbackLines(library, locale).texts, checkRepeatTiming: false,
      });
      if (seconds * 1000 >= windowMs) return true;
    }
    const source = data === pack.scriptData ? "local" : "generic";
    const report = diagnostics.recordSchedule(pack, {
      source, status: "accepted", trigger: event.type, reason: "selected", selection,
      at: started.utcMs, startsAt: started.utcMs, entries: [{ startMinute: 0, kind: bucket, steps: script.steps }],
    }, playbackLines(library, locale));
    const reportPlayback = report && ((result, spoken) => report(0, result, spoken));
    return startScript(script, { bucket, signal, controller, event: event.type, store, started, library, durations, locale, reportPlayback, returnFacts }).done;
  }

  function fallbackReaction(trigger) {
    const bucket = trigger === "food" ? "fed" : "poke";
    if (!scriptsEnabled() || !canAct() || gateClosed()) return false;
    pauseAutonomous();
    if (activeScript?.controller) cancelScript();
    eventFallback?.abort();
    if (bucket === "fed" && activeScript?.event === "food" && activeScript.foodConsumed) runner.cancelEvent("food");
    const controller = eventFallback = new AbortController();
    const result = runScript({ bucket }, { signal: controller.signal, event: { type: bucket, localReaction: true } });
    void Promise.resolve(result).finally(() => { if (eventFallback === controller) eventFallback = null; });
    return result;
  }

  function scriptFacts(clock, store = scriptStore, returnFacts) {
    const current = facts(clock);
    return { ...current, atIdle: life.atIdle?.(), activity: current.activityLevel, idleMinutes: current.idleForMs / 60_000,
      systemIdleMinutes: current.systemIdleMs == null ? null : current.systemIdleMs / 60_000,
      previousIdleMinutes: returnFacts?.previousIdleMs == null ? null : returnFacts.previousIdleMs / 60_000,
      returned: returnFacts?.returned ?? null,
      weekday: current.weekday == null ? null : String(current.weekday),
      mealAgoMinutes: current.mealAgoMs == null ? null : current.mealAgoMs / 60_000,
      playedToday: store?.state.tagsPlayed[current.localDate] ?? [] };
  }

  function prepareClip(clip) {
    const identity = owner();
    if (identity?.surface !== "pet" || !canAct() || !clipExists(dataFor("pet"), clip)) return;
    const wc = getStage()?.webContents;
    if (!wc || wc.isDestroyed?.()) return;
    const { roleId, generation, epoch, intentId, surface } = identity;
    const hint = { id: ++clipHintId, roleId, generation, epoch, intentId, surface };
    wc.send("pet-clip-hint", { ...hint, clip });
    return () => {
      if (!wc.isDestroyed?.()) wc.send("pet-clip-hint", { ...hint, clip: null });
    };
  }

  // Reserve the player while the existing perch host completes a single
  // descent. No script step can run or be resumed before the landing receipt.
  function afterLanding(signal, start) {
    let handle;
    const done = Promise.resolve(ensureGround(signal)).then(landed => {
      if (!landed || signal.aborted) return { ok: false, completed: false };
      handle = start();
      return handle.done;
    });
    return { done, handingOff: () => handle?.handingOff() ?? false,
      pause: options => handle?.pause(options) ?? Promise.resolve(false),
      resume: () => handle?.resume() ?? false };
  }

  function startScript(script, { bucket, signal, event, store, started, library, durations, progress, controller,
    reportPlayback, returnFacts, locale = getLanguage() }) {
    discardPendingChat();
    const roleId = pack.id;
    const greetingAttempt = bucket === "greet" ? greeting : null;
    const journal = store && library === pack.scriptData?.library ? handbook?.beginScene(roleId, script) : null;
    const execution = activeScript = { bucket, branchSignal: signal, event, controller };
    const perchLost = new AbortController();
    const stopOnLoss = () => perchLost.abort();
    let perchSignal;
    function watchPerch() {
      perchSignal?.removeEventListener("abort", stopOnLoss);
      perchSignal = runtime.windowPerch?.lossSignal();
      if (!perchSignal || perchSignal.aborted) stopOnLoss();
      else perchSignal.addEventListener("abort", stopOnLoss, { once: true });
    }
    // A settings refresh may replace the library with an equivalent copy mid-scene.
    const canStay = store && script.stayOnWindow === true && library === pack.scriptData?.library && library.schemaVersion === 2;
    const visiting = !store && windowResident();
    if (visiting || script.when.onWindow === true) watchPerch();
    let expressionOnly = returnFacts?.returned === true, expressionUntil = 0;
    const playingSignal = AbortSignal.any([signal, perchLost.signal]);
    execution.signal = playingSignal;
    const spoken = reportPlayback && store ? [] : undefined;
    let onPresented;
    function openRound(step, signal, displayedLine) {
      execution.interactive = true;
      const round = createInteractionRound(step, signal, { timers, now });
      round.onPresented = onPresented;
      round.journal = journal;
      if (step.accept.includes("grab")) round.onPerch = () => {
        watchPerch();
        execution.dropSupport = perchSignal;
      };
      if (displayedLine) round.invitationSignal = signal;
      if (step.accept.includes("chat") && displayedLine) {
        round.invitation = { text: displayedLine, owner: owner(), version: require("../lib/agent").sessionVersion(roleId) };
      }
      execution.round = round;
    }
    reportPlayback?.("playing");
    let player;
    try {
      store?.start(script, started.utcMs);
      onPresented = scriptActions.beginTimeline?.(roleId);
      const start = () => playScript({ script, library, durations,
        onPresented, prepareClip, journal, onIncomplete: journal?.miss,
        signal: playingSignal, random, timers, now, locale, onStep: progress, caller: store ? "script" : "schedule",
        waitInteraction(step, context) {
          if (execution.round?.step !== context.sourceStep) {
            openRound(context.sourceStep, context.signal);
          }
          const round = execution.round;
          return round.wait(step.seconds, context).then(result => {
            if (result && execution.round === round) execution.round = null;
            return result;
          });
        },
        async execute(step, context) {
          if (step.op === "waitWindowClose") {
            return canAct() && (runtime.windowPerch?.waitWindowClose(step.seconds, context.signal, perchSignal) ?? false);
          }
          const ok = await performScriptStep(step, { ...context, branchSignal: signal,
            sleepScene: store && step.posture === "sleep" && supportsWindowNap(pack) ? execution : null,
            moment: step.op === "act" || step.op === "pose" ? journal : null,
            witnessExpression: step.op === "emote" ? journal?.expression : undefined }, event);
          if (expressionOnly && ok) {
            if (step.op === "emote") expressionUntil = now() + WELCOME_EXPRESSION_MS;
            else expressionOnly = false;
          }
          if (ok && step.op === "perch" && step.toPerch === "window") watchPerch();
          return ok;
        },
        facts: () => scriptFacts(undefined, store, returnFacts),
        wallNow: () => readClock().utcMs,
        speechRecent: store?.speechRecent,
        onSpeech(pool, id, at, text, invite, saySignal) {
          if (invite) openRound(invite, saySignal, text);
          if (bucket === "greet" && pack?.id === roleId) openingGreetingSpoken = true;
          spoken?.push(text);
          store?.speech(pool, id, at);
          noteSpeech(pack?.id);
          if (greetingAttempt && greeting === greetingAttempt) clearGreeting();
        },
      });
      const groundFirst = visiting && analyzeSteps(script.steps, { vocabulary: library.liveVocabulary ?? library.vocabulary,
        space: "desktop", onWindow: true, caller: "schedule", checkRepeatTiming: false }).problems
        .some(problem => problem.code === "not-on-ground");
      player = execution.player = groundFirst ? afterLanding(playingSignal, start) : start();
    } catch (error) {
      reportPlayback?.("failed", spoken);
      cleanup(false);
      throw error;
    }
    function cleanup(completed) {
      perchSignal?.removeEventListener("abort", stopOnLoss);
      if (activeScript === execution) {
        activeScript = null;
        if (execution.nap && sameScriptSleep(execution.nap)) {
          scriptNap = execution.nap;
          scriptNap.until = now() + NAP.minMs + random() * (NAP.maxMs - NAP.minMs);
        }
      }
      if (store && store === scriptStore) store.finish(script, readClock().localDate, completed);
      syncPerchIdle();
      wakeSchedule();
    }
    let completed = false;
    let resultCode = "failed";
    const done = player.done.then(async result => {
      // An emote returns on dispatch. Keep the slot until the welcome has been
      // visible, counting any waits the author already supplied. A gesture can abort it.
      if (result.completed && expressionOnly) {
        const remaining = expressionUntil - now();
        if (remaining > 0) await wait({ minMs: remaining }, { signal: playingSignal });
      }
      if (!playingSignal.aborted && needsGround()) {
        const stay = result.completed && canStay && store === scriptStore && runtime.windowPerch.stay(perchSignal);
        // A reservation can borrow the original sill but cannot claim a new one.
        // The person chose this landing while responding to the invitation.
        // Do not turn that completed gesture into the scene's own descent.
        const placed = execution.dropSupport && execution.dropSupport === runtime.windowPerch.lossSignal();
        if (!stay && !((visiting || placed) && windowResident()) && !await ensureGround(playingSignal)) return false;
      }
      completed = result.completed && !playingSignal.aborted;
      journal?.finish(completed && activeScript === execution, () => store === scriptStore && pack?.id === roleId);
      resultCode = completed ? "completed" : result.reason ?? "failed";
      return result.ok && !playingSignal.aborted;
    }).finally(() => {
      reportPlayback?.(playingSignal.aborted ? "canceled" : resultCode, spoken);
      cleanup(completed);
    });
    return { ...player, done };
  }

  const actions = { wait, play, move, moveToNest, chaseFood, roam, switchSpace, remember, markTime, runScript,
    say(args, context) { return scriptActions.say?.(args, context) ?? false; },
    emote(args, context) { return scriptActions.emote?.(args, context) ?? false; },
    nest: setNest, eat,
    eatFood(_args, { signal }) {
      const ticket = caughtFood.get(signal);
      caughtFood.delete(signal);
      return consumeFood(ticket, signal);
    },
    runProposal(_args, { event, signal }) { return event.execute?.(signal) ?? false; },
    chatter({ trigger }) {
      if (trigger !== "poke" || !canAct()) return false;
      void Promise.resolve(chatter(trigger)).catch(() => {});
      return true;
    } };
  function forgetScriptNap() {
    scriptNap = null;
    if (activeScript) activeScript.nap = null;
  }
  function reset({ keepScriptNap = false } = {}) {
    if (!keepScriptNap) forgetScriptNap();
    hiddenNap = null;
    pickup?.controller.abort();
    pickup = null;
    discardPendingChat();
    if (activeScript?.controller) cancelScript();
    runner?.reset();
    reactionProposal?.reset();
    reactions.cancel({ preserveSpace: true });
    eventFallback?.abort();
    held = petting = false;
    scriptGrab = null;
    scriptPoke = null;
    scriptPetting = false;
    handoff = null;
    wakeSchedule();
  }
  function update(next, settings, replaced = false) {
    const level = settings?.petIdleActivity ?? getSettings()?.petIdleActivity;
    activityLevel = ["active", "balanced", "calm"].includes(level) ? level : "balanced";
    if (!replaced && ["id", "version", "dir", "resourcePackId"].every(key => next?.[key] === pack?.[key]) &&
        supportsWindowNap(next) === supportsWindowNap(pack) &&
        isDeepStrictEqual(next?.behaviorTree, pack?.behaviorTree) &&
        isDeepStrictEqual(next?.scriptData, pack?.scriptData)) { pack = next; return; }
    reset();
    systemIdle.reset({ discardPriorIdle: Boolean(pack) });
    const roleChanged = next?.id !== pack?.id;
    if (roleChanged) scriptStore?.flush();
    pack = next;
    hasPickup = Boolean(pack?.scriptData?.library.scripts.some(script => script.when.event === "grabbed"));
    const tree = next?.behaviorTree;
    const legacyOpening = tree?.version === 1 && !next.scriptData && legacyGreeting(next);
    if (roleChanged) {
      scriptStore = null;
      nextScriptIdle = 0;
      openingGreetingSpoken = false;
      clearGreeting();
      if (tree && (next.scriptData || tree.version === 2 || legacyOpening)) greeting = { until: null, attempt: null };
    }
    if (next?.id && !scriptStore) {
      scriptStore = openScriptState({ userData, roleId: next.id, currentRoleId: () => pack?.id,
        currentLibrary: () => pack?.scriptData?.library, report: reportRecovery, timers });
    }
    memory.clear();
    lastInteraction = now();
    marks.clear();
    const graph = legacyOpening
      ? { ...tree, root: { ...tree.root, children: [LEGACY_GREETING, ...tree.root.children] } }
      : applySpacePolicy(next);
    // These visits are private to the bundled policy, never authored tree actions.
    const runtimeActions = supportsWindowNap(next) ? { ...actions, windowNap, windowStroll } : actions;
    runner = graph ? createBehaviorRunner(graph, { actions: runtimeActions, facts, random,
      onError(error, { action }) { console.warn("pet behavior tree", pack?.id, action, error.message); } }) : null;
  }
  function onGesture(event, payload) {
    const stage = getStage(), wc = stage?.webContents;
    if (!enabled() || !wc?.mainFrame || stage.isDestroyed() || event?.sender !== wc || event.senderFrame !== wc.mainFrame) return false;
    const { type, identity, pokeId, grabId } = payload || {};
    if (!STAGE_EVENTS.has(type) || identity?.surface !== "pet") return false;
    if (pokeId !== undefined && (type !== "desktopPoke" || !Number.isSafeInteger(pokeId) || pokeId < 1)) return false;
    if (grabId !== undefined && (!["grab", "release"].includes(type) || !Number.isSafeInteger(grabId) || grabId < 1)) return false;
    const body = owner();
    if (!sameOwner(identity, body) || !visible()) return false;
    const at = now(), previous = limits.get(wc);
    const row = previous && at - previous.at < 1000 ? previous : { at, count: 0 };
    if (!["release", "desktopPetEnd"].includes(type) && ++row.count > 25) {
      // Picking up mid-flight supersedes the previous landing. Even if the
      // new reaction is throttled, its release must end the existing hold.
      if (type === "grab" && held && pickup && grabId > pickup.id) {
        pickup.controller.abort();
        pickup.id = grabId;
      }
      return false;
    }
    limits.set(wc, row);
    if (here()?.travel && !runtime.perchTravelGesture?.(type)) return false;
    if (["desktopPoke", "desktopPetStart"].includes(type)) runtime.play?.reward("interact");
    if (type === "desktopPoke") scriptPoke = null;
    return dispatch(type, type === "release" && nestContains(nest(), payload.point),
      pokeId && { pokeId, identity: body, frame: event.senderFrame, sender: wc }, grabId);
  }
  // The stage sends the tree gesture and its behavior record in order. Only
  // the paired report may skip waking the model, even if playback has ended.
  function takeScriptPoke(event, { pokeId, roleId, generation, epoch }) {
    if (!scriptPoke || scriptPoke.pokeId !== pokeId || scriptPoke.sender !== event.sender ||
        scriptPoke.frame !== event.senderFrame || !sameOwner(scriptPoke.identity, { roleId, generation, epoch, surface: "pet" })) return false;
    scriptPoke = null;
    return true;
  }
  function claimPerchDrop(grabId) {
    if (!held || !Number.isSafeInteger(grabId) || grabId < 1 || pickup?.id !== grabId ||
        pickup.probed || !supportsWindowNap(pack)) return false;
    pickup.probed = true;
    return true;
  }
  function completePerchDrop(grabId) {
    if (!held || !pickup?.probed || pickup.id !== grabId) return false;
    return dispatch("release", false, undefined, grabId, true);
  }
  function dispatch(type, droppedInNest = false, poke, grabId, droppedOnWindow = false) {
    if (runtime.play?.active()) {
      if (["idle", "spacePolicy", "appeared"].includes(type)) return false;
      runtime.play.stop();
    }
    if (isQuiet() && ["idle", "spacePolicy", "food", "appeared"].includes(type)) return false;
    if ((type === "idle" || type === "spacePolicy") && (scriptPlaying() || reactions.busy())) return false;
    if (type === "spacePolicy") {
      if (supportsWindowNap(pack) && here()?.space === "desktop") {
        // A temporary walk is not an existing sleep perch. Preserve the 70% draw
        // by letting the next tick check rest after the walk has landed.
        if (strolling() || !canStartNap() || (needsGround() && !runtime.windowPerch.onWindow())) return false;
      } else if (windowResident()) return false;
    }
    if (type === "idle" && schedule()?.ownsIdle()) return false;
    if (!enabled() || (!canAct() && !["grab", "release", "spacePolicy"].includes(type))) return false;
    if (held && type !== "release" && type !== "grab") return false;
    if (type === "grab") {
      if (pickup && pickup.id === grabId) return true;
      if (pickup && grabId < pickup.id) return false;
      pickup?.controller.abort();
      forgetScriptNap();
      pickup = { id: grabId, controller: new AbortController() };
    } else if (type === "release") {
      if (grabId !== undefined && pickup?.id !== grabId) return false;
      pickup?.controller.abort();
      pickup = null;
    }
    if (["grab", "release", "desktopPoke", "desktopPetStart", "desktopPetEnd", "wallpaperPoke", "calledOut"].includes(type)) {
      lastInteraction = now();
    }
    // The physical gesture outlives its first event. Do not send its trailing
    // edge to another round or the ordinary petted/dropped branch.
    if (type === "desktopPetEnd" && scriptPetting) {
      scriptPetting = petting = false;
      syncPerchIdle();
      wakeSchedule();
      return true;
    }
    if (type === "release" && (scriptGrab || droppedOnWindow)) {
      held = false;
      if (scriptGrab) {
        if (droppedOnWindow) scriptGrab.onPerch?.();
        scriptGrab.release();
        scriptGrab = null;
      } else runner.reset();
      syncPerchIdle();
      wakeSchedule();
      return true;
    }
    if ((type === "grab" && scriptGrab) || (type === "desktopPetStart" && scriptPetting)) return true;
    const round = scriptPlaying() && activeScript.round;
    if (round && type === "desktopPoke" && round.claim("poke")) {
      scriptPoke = poke;
      return true;
    }
    if (round && type === "desktopPetStart" && round.claim("pet")) {
      scriptPetting = petting = true;
      return true;
    }
    if (round && type === "grab" && round.claim("grab")) {
      held = true;
      scriptGrab = round;
      reactions.cancel({ preserveSpace: true });
      void speakGrab(activeScript.signal, round);
      return true;
    }
    // The page reports the poke separately to wake the model. Keep the
    // autonomous script available for modelReact to pause and resume.
    if ((type === "desktopPoke" || (type === "wallpaperPoke" && activeScript?.controller)) &&
        scriptPlaying() && ["idle", "spacePolicy"].includes(activeScript.event) &&
        !["asleep", "waking", "falling_asleep"].includes(owner()?.phase) &&
        modelAvailability(getSettings()) === "ready") return true;
    if (type === "grab") {
      if (activeScript?.controller) cancelScript();
      runner.reset(); reactions.cancel({ preserveSpace: true }); held = true; petting = false;
    }
    if (type === "release") { runner.reset(); held = false; }
    if (type === "desktopPetStart") petting = true;
    if (type === "desktopPetEnd") petting = false;
    if (type === "calledOut") {
      const position = runtime.modelPosition()?.position;
      record("call_out", { space: "wallpaper", ...(position == null ? {} : { position }) });
    }
    if (type === "desktopPoke") runtime.windowPerch?.updateIdle(() => false);
    const event = type === "release" && droppedInNest && !runtime.food?.available() ? "nestDrop" : type;
    const expected = runner;
    const done = runner.dispatch({ type: event }, {
      onStart() { if (activeScript?.controller) cancelScript(); },
    });
    syncPerchIdle();
    void done.then(() => {
      if (expected !== runner) return;
      if (event === "release" && !petting && runtime.food?.available()) dispatch("food");
      if (event === "release" || event === "nestDrop") tryGreeting();
      syncPerchIdle();
      wakeSchedule();
    });
    return true;
  }
  const napping = () => runner?.currentAction() === "windowNap" && ["asleep", "waking"].includes(owner()?.phase);
  function pauseAutonomous() {
    runner?.cancelEvent("idle");
    // A passive pointer/busy gate must not orphan the wake timer. Gestures,
    // food, quiet mode and owner replacement still preempt the whole branch.
    if (napping()) return;
    // Keep a dispatched transfer attached until its destination is visible.
    if (!handoff) runner?.cancelEvent("spacePolicy");
  }
  function discardPendingChat() {
    if (pendingChat) timers.clearTimeout(pendingChat.timer);
    pendingChat = null;
  }
  function clearInteractionChat(roleId = pack?.id) {
    if (roleId !== pack?.id) return;
    discardPendingChat();
    if (scriptPlaying() && activeScript.round?.step.accept.includes("chat")) cancelScript();
  }
  function chatRound() {
    const round = scriptPlaying() && activeScript.round;
    return round && round.accepts("chat") ? round : null;
  }
  function takeInteractionChat(roleId) {
    if (!roleId || roleId !== pack?.id) return null;
    const round = chatRound();
    const invitation = round ? round.invitation : pendingChat;
    discardPendingChat();
    if (round) cancelScript();
    if (!invitation || (invitation.until != null && now() >= invitation.until) ||
        !sameOwner(invitation.owner, owner()) || !require("../lib/agent").isSessionCurrent(roleId, invitation.version)) return null;
    return invitation.text;
  }
  function setLocalGate({ busy, blocked, powerBlocked, inputOnly, browsing, idleEpoch: nextEpoch = idleEpoch }) {
    if (powerPaused !== Boolean(powerBlocked) || nextEpoch !== idleEpoch) systemIdle.reset({ discardPriorIdle: true });
    if (powerBlocked) runtime.play?.stop();
    powerPaused = Boolean(powerBlocked);
    idleEpoch = nextEpoch;
    localGateClosed = Boolean(powerBlocked || (!browsing && (busy || blocked)));
    // Opening the editor cancels playback before the real send. Keep just
    // the visible line until its original deadline, never renew it on focus.
    if (localGateClosed && inputOnly && !powerBlocked) {
      const round = chatRound();
      if (round?.invitation && !pendingChat) {
        const until = round.deadline();
        pendingChat = { ...round.invitation, until, timer: timers.setTimeout(discardPendingChat, until - now()) };
      }
    } else if (localGateClosed) discardPendingChat();
    if (localGateClosed) closeGate();
    else tryGreeting();
    wakeSchedule();
  }
  function onQuietChanged(active) {
    if (active) runtime.play?.stop();
    systemIdle.reset({ discardPriorIdle: true });
    if (active) {
      clearGreeting();
      discardPendingChat();
      schedule()?.enterQuiet();
      closeGate();
      runner?.cancelEvent("appeared");
      runner?.cancelEvent("food");
    }
    wakeSchedule();
  }
  function closeGate() {
    pickup?.controller.abort();
    reactions.cancel({ preserveSpace: true, preserveChat: true });
    eventFallback?.abort();
    if (scriptPlaying() && handoff) { activeScript.cancelAfterHandoff = true; return; }
    if (scriptPlaying()) cancelScript();
    pauseAutonomous();
  }
  function presentationBlocked() {
    if (handoff && scriptPlaying()) closeGate();
    else resetForHide();
  }
  function resetForHide() {
    runtime.play?.stop();
    // Clearing the stage removes the sill. Keep only the interrupted nap's
    // exact intent (including a cancelled wake), across repeated hide events.
    const asleep = napping(), previous = hiddenNap;
    reset({ keepScriptNap: true });
    hiddenNap = asleep ? owner() : previous;
  }
  function clearGreeting() {
    if (greeting?.timer !== undefined) timers.clearTimeout(greeting.timer);
    greeting = null;
  }
  function expireGreeting() {
    clearGreeting();
    if (scriptPlaying() && activeScript.event === "appeared") runner.cancelEvent("appeared");
  }
  function tryGreeting(signal) {
    if (!greeting || !scriptsEnabled()) return;
    if (greeting.until === null) {
      if (owner()?.roleId !== pack.id || (!visible() && !here()?.activeSurface && !policy.fullscreen)) return;
      greeting.until = now() + GREET_WINDOW_MS;
      greeting.timer = timers.setTimeout(expireGreeting, GREET_WINDOW_MS);
      greeting.timer?.unref?.();
    }
    if (now() >= greeting.until) {
      expireGreeting();
      return;
    }
    // The schedule client approves the local greeting once per appearance.
    if (schedule() && !greeting.approved) return;
    if (signal?.aborted || greeting.attempt || gateClosed() || !canAct() || petting || policy.occluded || windowResident() ||
        scriptPlaying() || reactions.busy() || (schedule() && treeBlocksSchedule())) return;
    const pending = greeting;
    const expected = runner;
    const cancel = () => expected.cancelEvent("appeared");
    signal?.addEventListener("abort", cancel, { once: true });
    pending.attempt = expected.dispatch({ type: "appeared" }).then(completed => {
      if (completed && greeting === pending && pack.behaviorTree === defaultBehavior) clearGreeting();
      return completed;
    }).finally(() => {
      pending.attempt = null;
      signal?.removeEventListener("abort", cancel);
    });
    return pending.attempt;
  }
  function deferIdle() {
    const [min, max] = ACTIVITY_INTERVAL_MS[activityLevel];
    nextScriptIdle = now() + min + random() * (max - min);
  }
  async function tryWelcome() {
    if (!enabled() || !systemIdle.hasReturn()) return;
    if (lastWelcome.has(pack.id) && now() - lastWelcome.get(pack.id) < SPEECH_GAP_MS[activityLevel]) {
      systemIdle.takeReturn();
      return;
    }
    if (!canSchedule()) return;
    // Only the built-in idle timer is interruptible. A pack's own branch may
    // still be acting, so canSchedule waits for it to finish.
    const event = { type: "idle", returnFacts: systemIdle.takeReturn() };
    if (!event.returnFacts.returned) return;
    if (pack.behaviorTree === defaultBehavior) runner.cancelEvent("idle");
    const controller = new AbortController();
    lastWelcome.set(pack.id, now());
    if (pack.behaviorTree !== defaultBehavior) deferIdle();
    return runScript({ bucket: "idle" }, { controller, signal: controller.signal, event });
  }
  function observeInput(seconds) {
    const maxAge = systemIdle.sample(seconds);
    if (!maxAge || !scriptStore) return;
    const body = owner();
    if (body && body.roleId !== pack?.id) return;
    const { utcMs, timezone, localDate } = readClock();
    const previous = scriptStore.state.facts.companion;
    if (previous && localDate <= previous.lastDate) return;
    // A first sample just past midnight may still describe yesterday's input.
    const earliest = formatLocalTimestamp({ utcMs: utcMs - maxAge, timezone });
    if (earliest.slice(0, 10) === localDate) scriptStore.recordCompanionDay(localDate);
  }
  function tick(next) {
    if (next.fullscreen) runtime.play?.stop();
    observeInput(powerPaused ? undefined : next.systemIdleSeconds);
    if (runtime.play?.active()) { policy = next; return; }
    if (!enabled() && !schedule()) return;
    policy = next;
    if (next.fullscreen) discardPendingChat();
    syncPerchIdle();
    // Moving onto the pet takes the mouse lease. It must not cancel the
    // invitation or its reply while the pointer is still touching the pet.
    const responding = next.stageOnly && ((held && hasPickup) || (scriptPlaying() &&
      (activeScript.interactive || activeScript.event === "appeared" || pointerResponse(activeScript.event, activeScript.bucket))));
    if (isQuiet() || localGateClosed || next.fullscreen || (next.localBusy && !responding)) closeGate();
    else if (next.busy && !scriptPlaying()) pauseAutonomous();
    if (!isQuiet() && !next.fullscreen && !handoff && !petting && runtime.food?.available()) dispatch("food");
    void tryWelcome().catch(error => console.warn("pet behavior tree", pack?.id, "welcome", error.message));
    if (schedule()) schedule().tick();
    if (wakeScriptNap()) return;
    tryGreeting();
    if (!enabled()) return;
    if (gateClosed() || scriptPlaying() || reactions.busy()) return;
    if (handoff || held || petting || here()?.travel || !here()?.activeSurface) return;
    const scheduled = schedule()?.ownsIdle();
    if ((!scheduled || !next.fullscreenExited) && !runtime.food?.active() &&
        (canAct() || next.occluded || next.fullscreenExited)) dispatch("spacePolicy");
    if (scheduled || systemIdle.hasReturn()) return;
    // The bundled tree already waits in its idle branch.
    const hostCadence = pack.behaviorTree !== defaultBehavior && (pack.scriptData || pack.behaviorTree.version === 2);
    if (!canAct() || next.occluded || (hostCadence && now() < nextScriptIdle)) return;
    dispatch("idle");
    if (hostCadence) deferIdle();
  }
  function spaceChanged({ before, after, reason }) {
    if (before.epoch !== after.epoch || after.travel || !after.available[after.space]) runtime.play?.stop();
    if (!before.travel && after.travel) reactions.transferStarted();
    wakeSchedule();
    if (handoff && reason === "tree" && (after.travel?.to === handoff.to || after.space === handoff.to)) return;
    if (before.epoch !== after.epoch || !after.available[after.space] || Boolean(after.travel)) reset();
  }
  function presentationChanged() {
    wakeSchedule();
    if (handoff) return;
    if (!visible()) return resetForHide();
    const pending = hiddenNap;
    hiddenNap = null;
    if (pending && canAct() && !bodyBusy() && !isQuiet() && !scriptPlaying() && !reactions.busy() &&
        ["asleep", "waking"].includes(owner().phase)) {
      if (runtime.router.route({ action: "idle", source: "tree", permission: "tree", identity: pending }).ok) return;
    }
    tryGreeting();
  }
  function nestChanged(next) {
    const current = nestAction;
    if (!current || !(runner?.isActive(current.signal) ||
        (activeScript?.controller && activeScript.branchSignal === current.signal && scriptPlaying()))) return;
    if (next && current.seated && (next.moving || current.target.moving)) {
      current.target = next;
      nestAnchors.set(current.signal, next);
      return;
    }
    if (next && !next.moving && current.target.anchorX === next.anchorX && current.target.anchorY === next.anchorY) return;
    nestAction = null;
    if (activeScript?.controller) cancelScript();
    if (canAct() && !runtime.play?.active()) void runner.dispatch({ type: "nestChanged" });
  }
  function ownerChanged() {
    runtime.play?.stop();
    runtime.play?.publish();
    runtime.windowPerch?.invalidate();
    reactions.ownerChanged();
    // A tree-controlled handoff may acquire exactly one body in the next
    // epoch. Reloading or replacing that body still revokes the old run.
    const body = owner();
    if (handoff && !handoff.owner && body?.relocating && body.roleId === pack?.id &&
        body.epoch === handoff.fromEpoch + 1 && here()?.space === handoff.to) {
      handoff.owner = body;
      return;
    }
    reset();
  }
  function modelReact(fragment, options) {
    const done = reactions.play(fragment, { ...options,
      execute: options.execute ?? performScriptStep,
    });
    syncPerchIdle();
    return done.finally(() => { syncPerchIdle(); wakeSchedule(); });
  }
  return { update, enabled, fishingLevel, dispatch, propose, proposePlay, onGesture, setLocalGate, onQuietChanged, tick, spaceChanged, presentationChanged, presentationBlocked, nestChanged,
    modelReact, issueModelTicket: reactions.issue, fallbackReaction, scriptsEnabled, syncPerchIdle, claimPerchDrop, completePerchDrop,
    takeInteractionChat, clearInteractionChat, takeScriptPoke,
    playSurface: () => visible() && !policy.fullscreen && !powerPaused && !here()?.travel && !owner()?.relocating,
    isHeld: () => held || life.getPlacement?.()?.held,
    isAirborne: () => life.getPlacement?.()?.airborne,
    actionNames: () => Object.keys(actions),
    reset, ownerChanged, noteSpeech, flushScriptState() { scriptStore?.flush(); },
    scheduleContext: () => {
      const body = owner();
      return { owner: body?.roleId === pack?.id ? body : null,
        visible: Boolean(body && body.roleId === pack?.id && visible() && !handoff && !here()?.travel),
        canPlay: canSchedule() && (!windowResident() || runtime.windowPerch.onWindow()) &&
          !(enabled() && systemIdle.hasReturn()), quiet: isQuiet(), openingGreetingSpoken };
    },
    scheduleFacts: scriptFacts,
    diagnosticState: () => ({ bucket: activeScript?.bucket ?? null,
      node: runner?.currentAction() ?? (activeScript ? "runScript" : null) }),
    playSchedule({ script, library, durations }, { signal, progress, locale, reportPlayback }) {
      if (pack.behaviorTree === defaultBehavior) runner.cancelEvent("idle");
      const controller = new AbortController();
      const runSignal = AbortSignal.any([signal, controller.signal]);
      const player = startScript(script, { bucket: script.when.event, event: "idle", signal: runSignal,
        library, durations, progress, controller, locale, reportPlayback });
      syncPerchIdle();
      return player;
    },
    playScheduleLocalGreet({ signal }) {
      if (!runner || !greeting || signal.aborted) return false;
      greeting.approved = true;
      // A privacy reset can approve a new attempt before the canceled one has settled.
      if (greeting.attempt) return greeting.attempt.then(() => tryGreeting(signal));
      return tryGreeting(signal);
    },
    lastMeal: roleId => roleId && roleId === pack?.id ? scriptStore?.state.facts.lastMeal ?? null : null,
    recordMeal: (roleId, name) => roleId && roleId === pack?.id && scriptStore?.recordMeal(name, readClock().utcMs),
    pauseScript: () => activeScript?.player?.pause() ?? Promise.resolve(false),
    resumeScript: () => activeScript?.player?.resume() ?? false,
    cancelFood() {
      if (!(activeScript?.event === "food" && activeScript.foodConsumed && scriptPlaying())) runner?.cancelEvent("food");
    },
    noteInteraction() { lastInteraction = now(); },
    preempt() {
      runtime.play?.stop();
      discardPendingChat();
      if (activeScript?.controller) cancelScript();
      runner?.reset(); reactionProposal?.reset();
    } };
}
module.exports = { attachPetBehaviorTree };
