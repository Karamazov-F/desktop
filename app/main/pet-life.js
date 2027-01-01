"use strict";
// One current body; host availability never chooses ownership.
const { isMochi, product } = require("../lib/independent");
let active = null;
const TYPES = ["started", "settled", "completed", "interrupted", "failed", "painted_sleep", "painted_awake", "painted_idle", "placement", "observed", "fishing"];
function createPetLife({ independent = product, now = () => performance.now(), getSnapshot = () => ({ activeSurface: "pet", epoch: 0 }), dispatchAction, record, canPaint = () => true, onPaint = () => {}, onOwnerChanged = () => {} }) {
  let serial = 0, generation = 0, roleId = null, stopped = false;
  const hosts = new Map(), writes = new WeakMap();
  let fact = null, transfer = false, paintToken = null, actionStart = null, treeAction = null;
  const activeSurface = () => getSnapshot()?.activeSurface;
  const snapshot = (surface = activeSurface()) => !stopped && activeSurface() && fact?.current.surface === surface && surface === activeSurface() ? { ...fact.current } : null;
  function publish() {
    for (const [surface, { win }] of hosts) if (!win.isDestroyed()) {
      try { win.webContents.send("pet-life-snapshot", snapshot(surface)); }
      catch { /* Native loss is reconciled by host lifecycle; action transport returns its own failure. */ }
    }
  }
  function reset(sleeping = false, relocating = false, sleepingPokeGeneration) {
    actionStart?.finish(null);
    treeAction?.finish(false);
    paintToken = null; transfer = relocating;
    fact = { current: { roleId, phase: sleeping ? "waking" : "awake", surface: activeSurface(),
      epoch: getSnapshot()?.epoch, generation: ++generation, intentId: ++serial, relocating },
      target: null, sleeping, called: false, sleepingPokeGeneration };
    publish(); onOwnerChanged();
  }
  function rebuild(surface = activeSurface()) { if (surface === activeSurface()) reset(); }
  function bootstrap(surface = activeSurface()) {
    if (transfer) publish();
    else if (surface === activeSurface()) {
      const current = snapshot(surface);
      // The old sleeping frame can still be clicked while the replacement decodes.
      const sleepingPokeGeneration = surface === "pet" && current && current.epoch === getSnapshot()?.epoch
        ? (fact.sleeping ? current.generation : fact.sleepingPokeGeneration) : undefined;
      reset(false, false, sleepingPokeGeneration);
    }
    return snapshot(surface);
  }
  function relocate(event) {
    const sameBody = event.before && !["resource-replaced", "role-switch"].includes(event.reason);
    const confirmedSleeping = Boolean(sameBody && fact?.sleeping && fact.current.roleId === roleId);
    reset(confirmedSleeping, true); return { confirmedSleeping };
  }
  function present(token) { if (token.epoch === getSnapshot()?.epoch && token.endpoint === activeSurface()) { paintToken = token; publish(); } }
  function paintedAwake({ token, space, wakeOnPaint }) {
    if (token !== paintToken || !token.isCurrent() || token.epoch !== getSnapshot()?.epoch || !transfer) return false;
    transfer = false; fact.current.relocating = false;
    if (wakeOnPaint && fact.sleeping) record("wake_up", { asleep: false, space, reflex: "slowly opened your eyes" });
    fact.sleeping = false; fact.current.phase = "awake"; onPaint(activeSurface(), "idle"); publish();
    if (treeAction?.type === "painted_awake") treeAction.finish(true);
    return true;
  }
  function setRole(id) { if (id !== roleId) { roleId = id; reset(); } }
  function attach(surface, win) {
    if (!win || hosts.get(surface)?.win === win) return;
    const previous = hosts.get(surface); previous?.detach();
    const wc = win.webContents;
    const revoke = () => { if (surface === activeSurface() && !transfer) rebuild(surface); };
    const destroyed = () => { if (surface === activeSurface()) rebuild(surface); hosts.delete(surface); detach(); };
    const detach = () => { wc.removeListener?.("did-start-loading", revoke); wc.removeListener?.("destroyed", destroyed); };
    wc.on?.("did-start-loading", revoke); wc.on?.("destroyed", destroyed);
    hosts.set(surface, { win, detach });
    if (previous && !transfer) rebuild(surface); else publish();
  }
  function request(action, { surface = activeSurface(), source = "user", permission = source, dispatch = false, move, witnessMoment = false } = {}) {
    if (dispatch) return dispatchAction?.({ action, source, permission, move }) || null;
    if (stopped || !roleId || !fact || surface !== activeSurface() || fact.current.surface !== surface) return null;
    const host = hosts.get(surface)?.win;
    if (!host || host.isDestroyed()) return null;
    actionStart?.finish(null);
    treeAction?.finish(false);
    delete fact.current.treeCanceled;
    fact.observed = false;
    // Only the script currently owning this request can ask for a visible frame.
    if (witnessMoment) fact.current.observe = true;
    else delete fact.current.observe;
    fact.target = action; fact.called = false;
    fact.current = { ...fact.current, intentId: ++serial, phase: action === "sleep" ? (fact.sleeping ? "asleep" : "falling_asleep")
      : fact.sleeping ? "waking" : "awake" };
    publish(surface);
    const identity = snapshot(surface);
    return identity;
  }
  // Main's failed transport must revoke the intent even after the native host dies.
  function cancelRequest(identity, { treeCanceled = false } = {}) {
    if (!matches(identity)) return false;
    actionStart?.finish(null);
    treeAction?.finish(false);
    fact.current.intentId = ++serial; fact.target = null; fact.called = false;
    if (treeCanceled) fact.current.treeCanceled = true;
    fact.current.phase = fact.sleeping ? "waking" : "awake"; publish(); return true;
  }
  function matches(payload) {
    const current = snapshot(payload.surface);
    return !stopped && current && payload.surface === activeSurface() &&
      ["roleId", "surface", "generation", "intentId", "epoch"].every(key => payload[key] === current[key]);
  }
  function waitForActionStart(identity, signal) {
    if (!matches(identity) || signal?.aborted) return Promise.resolve(null);
    actionStart?.finish(null);
    return new Promise(resolve => {
      const abort = () => finish(null);
      const timer = setTimeout(abort, 1500);
      function finish(at) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        actionStart = null;
        resolve(at);
      }
      actionStart = { finish };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  function waitForTreeAction(identity, type, signal, { transport = false, inNest } = {}) {
    if (!matches(identity) || signal?.aborted) return Promise.resolve(false);
    treeAction?.finish(false);
    return new Promise(resolve => {
      function finish(ok) {
        if (treeAction?.finish !== finish) return;
        treeAction = null;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(ok);
      }
      function abort() {
        finish(false);
        if (!transport) cancelRequest(identity, { treeCanceled: true });
      }
      const timer = setTimeout(abort, transport ? 4000 : 30_000);
      timer.unref?.();
      treeAction = { type, finish, inNest };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  function waitForPlacement(identity, inNest, signal) {
    return waitForTreeAction(identity, "placement", signal, { transport: true, inNest });
  }
  function getPlacement() {
    const current = snapshot("pet");
    return current && !current.relocating && canPaint("pet") && fact.placement ? { ...fact.placement } : null;
  }
  function acceptsIdentity(payload, sender, allowSleepingPoke = false) {
    if (stopped) return false;
    const surface = [...hosts].find(([, { win }]) => !win.isDestroyed() && win.webContents === sender)?.[0];
    const current = snapshot(surface);
    const generationMatches = current && (payload.generation === current.generation ||
      (allowSleepingPoke && fact.sleepingPokeGeneration !== undefined && payload.generation === fact.sleepingPokeGeneration));
    return Boolean(generationMatches && payload.roleId === roleId &&
      surface === activeSurface() && payload.epoch === current.epoch);
  }
  function onProgress(event, payload) {
    // Authenticate the native host/main frame before touching untrusted data.
    const surface = [...hosts].find(([, { win }]) => !win.isDestroyed() && win.webContents === event?.sender)?.[0];
    if (!surface || !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame) return { ok: false, reason: "sender" };
    const at = now(), bucket = (writes.get(event.sender) || []).filter(t => at - t < 1000);
    writes.set(event.sender, bucket);
    if (bucket.length >= 60) return { ok: false, reason: "rate" };
    bucket.push(at);
    if (!payload || ![Object.prototype, null].includes(Object.getPrototypeOf(payload)) || !TYPES.includes(payload.type) ||
        typeof payload.roleId !== "string" || !["pet", "wallpaper"].includes(payload.surface) ||
        !Number.isSafeInteger(payload.generation) || payload.generation < 1 ||
        !Number.isSafeInteger(payload.intentId) || payload.intentId < 1 ||
        (payload.reason !== undefined && !["interaction", "cancel"].includes(payload.reason))) return { ok: false, reason: "type" };
    if (payload.type === "placement") {
      const current = snapshot("pet");
      const { inNest, held, airborne, confirmed } = payload;
      if (surface !== "pet" || payload.surface !== surface ||
          ![inNest, held, airborne, confirmed].every(value => typeof value === "boolean") ||
          Number(inNest) + Number(held) + Number(airborne) > 1) return { ok: false, reason: "type" };
      // Placement belongs to the body across action changes. A tool receipt
      // must additionally match the exact action that changed the placement.
      if (!current || !["roleId", "generation", "epoch"].every(key => current[key] === payload[key]) ||
          (confirmed && !matches(payload))) return { ok: false, reason: "stale" };
      // Current-generation placement closes the stage's bootstrap handoff.
      fact.sleepingPokeGeneration = undefined;
      fact.placement = { inNest, held, airborne };
      if (confirmed && treeAction?.type === "placement") {
        treeAction.finish(treeAction.inNest === inNest && !held && !airborne && canPaint(surface));
      }
      return { ok: true };
    }
    if (surface !== payload.surface || !matches(payload)) return { ok: false, reason: "stale" };
    // Completing a one-shot confirms its last frame, not the subsequent idle.
    if (payload.type === "completed") fact.completedIntent = payload.intentId;
    if (payload.type === "painted_idle") {
      if (fact.completedIntent !== payload.intentId || !canPaint(surface) ||
          fact.current.phase !== "awake" || fact.current.relocating) return { ok: false, reason: "presentation" };
      fact.idleIntent = payload.intentId;
      return { ok: true };
    }
    if (payload.type === "fishing") {
      if (!isMochi(independent) || roleId !== "cat-niangao" || surface !== "pet" ||
          typeof payload.active !== "boolean" || (payload.active && (!canPaint(surface) || fact.current.phase !== "awake")))
        return { ok: false, reason: "presentation" };
      fact.fishingUntil = payload.active ? at + 2500 : 0;
      fact.fishingIntent = payload.intentId;
      return { ok: true };
    }
    // Only the current live host can witness a frame. The action name always
    // comes from main's original request, never a renderer-supplied identifier.
    if (payload.type === "observed") {
      if (!fact.current.observe || fact.observed || !fact.target || !canPaint(surface))
        return { ok: false, reason: "presentation" };
      fact.observed = true;
      return { ok: true };
    }
    if (["painted_sleep", "painted_awake"].includes(payload.type) && !canPaint(surface)) return { ok: false, reason: "presentation" };
    if (actionStart && payload.type === "started" && canPaint(surface)) actionStart.finish(at);
    if (treeAction && ["failed", "interrupted"].includes(payload.type)) treeAction.finish(false);
    if (actionStart && ["failed", "interrupted", "completed"].includes(payload.type)) actionStart.finish(null);
    const current = fact.current;
    if (payload.type === "settled" && ["sit", "lie"].includes(fact.target) && current.phase === "awake") {
      current.phase = "resting"; publish(surface);
    }
    if (["interrupted", "failed"].includes(payload.type)) {
      fact.target = null; fact.called = fact.sleeping && payload.reason === "interaction";
      fact.current = { ...current, intentId: ++serial, phase: fact.sleeping ? "waking" : "awake" };
      // A fall cancels the painted pose before the landing receipt. Only the
      // exact resulting wake can be continued, never a later user request.
      if (payload.type === "interrupted" && payload.reason === "cancel" && current.phase === "asleep") {
        fact.canceledSleep = { from: current.intentId, to: fact.current.intentId };
      }
      publish(surface);
    } else if (payload.type === "painted_sleep" && fact.target === "sleep" && current.phase === "falling_asleep") {
      fact.sleeping = true; current.phase = "asleep"; onPaint(surface, "sleep");
      record("fall_asleep", { asleep: true, space: surface === "pet" ? "desktop" : "wallpaper", reflex: "closed your eyes and fell asleep" });
      publish(surface);
    } else if (payload.type === "painted_awake" && (current.phase === "waking" || transfer)) {
      if (transfer) { paintToken?.paintedAwake(); return { ok: true, snapshot: snapshot(surface) }; }
      fact.sleeping = false; current.phase = "awake"; onPaint(surface, fact.target || "idle");
      record("wake_up", { asleep: false, space: surface === "pet" ? "desktop" : "wallpaper",
        reflex: fact.called ? "opened your eyes when called" : "slowly opened your eyes" });
      fact.called = false; publish(surface);
    }
    if (treeAction?.type === payload.type && canPaint(surface) &&
        (payload.type !== "painted_sleep" || fact.current.phase === "asleep") &&
        (payload.type !== "painted_awake" || fact.current.phase === "awake")) treeAction.finish(true);
    if (treeAction && payload.type === "completed") treeAction.finish(false);
    return { ok: true, snapshot: snapshot(surface) };
  }
  function stop() { actionStart?.finish(null); treeAction?.finish(false); stopped = true; fact = null; paintToken = null; for (const { detach } of hosts.values()) detach(); hosts.clear(); }
  // Keep the requested clip private. An awake body may still be holding a different pose.
  function atIdle() {
    const current = snapshot();
    return current?.phase === "awake" && !current.relocating &&
      (!fact.target || fact.target === "idle" || fact.idleIntent === current.intentId);
  }
  // Transient only. Navigation resets fact; a lost exit expires within 2.5 s.
  function isFishing() {
    return Boolean(fact?.fishingUntil && fact.fishingIntent === fact.current.intentId &&
      now() < fact.fishingUntil && snapshot("pet") && canPaint("pet"));
  }
  return { isFishing, setRole, attach, rebuild, bootstrap, relocate, present, paintedAwake, request, cancelRequest, atIdle,
    wasSleepCanceled: identity => Boolean(fact?.canceledSleep && fact.current.phase === "waking" &&
      identity?.intentId === fact.canceledSleep.from && matches({ ...identity, intentId: fact.canceledSleep.to })),
    wasObserved: (action, identity) => Boolean(fact?.observed && fact.target === action && identity && matches(identity)),
    waitForActionStart, waitForTreeAction, waitForPlacement, getPlacement, onProgress, snapshot, acceptsIdentity, stop };
}
function start() {
  if (active) return active;
  const { state, currentPack } = require("./state");
  active = createPetLife({
    onPaint: (surface, action) => { if (surface === "wallpaper") state.wallpaperCurrentState = action; }, record: (...args) => require("./behavior-log").report(...args),
    getSnapshot: () => require("./pet-space-runtime").getActive()?.space?.snapshot(),
    onOwnerChanged: () => require("./pet-space-runtime").getActive()?.tree?.ownerChanged(),
    dispatchAction: payload => require("./pet-space-runtime").route(payload),
    canPaint: surface => {
      const runtime = require("./pet-space-runtime").getActive(), location = runtime?.space?.snapshot(), shown = runtime?.presentation();
      return location?.available[surface === "pet" ? "desktop" : "wallpaper"] === true &&
        shown?.endpoint === surface && shown.epoch === location.epoch;
    } });
  active.setRole(currentPack()?.id || null);
  active.attach("pet", state.stageWindow || state.petWindow);
  return active;
}
function stop() { active?.stop(); active = null; }
module.exports = { createPetLife, start, stop, getActive: () => active };
