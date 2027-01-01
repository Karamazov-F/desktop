"use strict";
const { surfaceCapabilities } = require("../lib/capability-catalog");

const minutes = Object.freeze([15, 30, 60, 120]);

// Session-only. The gate is counted so releasing quiet cannot release chat,
// voice, lock or an unrelated busy flag. The clock includes time spent asleep.
function createPetQuiet({ runtime, life, getPack, getController, powerMonitor, cancelEvents,
  resumeEvents, refreshMenu, now = Date.now, timers = globalThis }) {
  let session, timer, pendingWake, revision = 0;

  function bindController(controller = getController()) {
    if (!session || !controller || session.task) return;
    session.controller = controller;
    session.task = controller.beginUserTask("timed-quiet");
  }

  const sleeping = body => ["asleep", "falling_asleep"].includes(body.phase);
  const sameIntent = (intent, body) => Boolean(intent && body &&
    ["roleId", "generation", "surface", "epoch", "intentId"].every(key => intent[key] === body[key]));

  function rest(current) {
    // Descent interrupts any pose already on the window. Join the host's
    // single landing, including when a previous script is already coming down.
    if (!runtime.windowPerch?.busy()) return pose(current, false);
    if (current.waitingForGround) return;
    const body = life.snapshot();
    if (body?.roleId !== current.roleId || body.relocating || life.getPlacement()?.held || runtime.isDirectOperation?.()) return;
    const alreadySleeping = sleeping(body) && !sameIntent(current.intent, body);
    // Descending cancels the previous pose in stage-life. Revoke that request
    // first so its late interruption cannot look like a new user action.
    if (!life.cancelRequest(body)) return;
    const intent = life.snapshot();
    current.waitingForGround = true;
    void Promise.resolve(runtime.windowPerch.ensureGround()).then(landed => {
      current.waitingForGround = false;
      if (!landed || current !== session || now() >= current.until || !sameIntent(intent, life.snapshot()) ||
          runtime.windowPerch.busy() || runtime.isDirectOperation?.()) return;
      pose(current, false);
      // Restoring sleep that predates this session does not grant us a wake.
      if (alreadySleeping) current.intent = null;
    }).catch(error => require("../lib/error-log").report("pet-quiet", error));
  }

  function pose(current, wake) {
    const body = life.snapshot(), pack = getPack();
    if (body?.roleId !== current.roleId || pack?.id !== current.roleId || body.relocating) return;
    if (wake) {
      if (!sameIntent(current.intent, body)) return;
    } else if (sleeping(body)) return;
    const placement = body.surface === "pet" && life.getPlacement();
    if (placement?.held || placement?.airborne) return;
    const nest = placement?.inNest && runtime.getNest();
    if (placement?.inNest && (!nest || !pack.behaviorTree)) return;
    const rests = surfaceCapabilities(pack, body).rests;
    const action = wake ? (nest ? "lie" : "idle") : (rests.includes("sleep") ? "sleep" : "lie");
    if (!rests.includes(action) || (nest && action === "lie" && !wake)) return;
    const result = runtime.router.route({ action, identity: body,
      ...(nest && { source: "tree", nestAnchor: { x: nest.anchorX, y: nest.anchorY } }),
      onDispatched: intent => { current.intent = intent; } });
    // Fullscreen can suspend presentation without changing the sleeping body.
    // On return, check the exact same intent again before sending anything.
    if (wake && result.reason === "unavailable") pendingWake = { roleId: current.roleId, intent: current.intent };
  }

  function end(wake) {
    const previous = session;
    if (!previous) return;
    timers.clearTimeout(timer);
    powerMonitor.removeListener("resume", reconcile);
    session = null;
    try {
      if (wake) {
        pose(previous, true);
        runtime.noteInteraction();
        previous.controller?.clock.resetQuietTime("timed-quiet-end");
        resumeEvents();
      }
      runtime.tree?.onQuietChanged?.(false);
    } finally {
      if (previous.task) previous.controller.endUserTask(previous.task);
    }
    if (wake) refreshMenu();
  }

  function reconcile() {
    if (!session) return;
    timers.clearTimeout(timer);
    const remaining = session.until - now();
    if (remaining <= 0) return end(true);
    timer = timers.setTimeout(reconcile, Math.min(remaining, 120 * 60000));
    timer.unref?.();
  }

  function start(roleId, duration) {
    if (!roleId || roleId !== getPack()?.id || !minutes.includes(duration)) return false;
    if (!session) {
      session = { roleId, intent: pendingWake?.intent };
      pendingWake = null;
      revision++;
      powerMonitor.on("resume", reconcile);
      bindController();
      runtime.tree?.onQuietChanged?.(true);
      runtime.tree?.preempt();
      cancelEvents();
    }
    session.until = now() + duration * 60000;
    reconcile();
    rest(session);
    return true;
  }

  return {
    start, minutes, bindController,
    isActive: () => Boolean(session),
    revision: () => revision,
    until: () => session?.until,
    finish(roleId) {
      if (!session || roleId !== session.roleId) return false;
      end(true);
      return true;
    },
    presentationChanged() {
      if (!pendingWake) return;
      const previous = pendingWake;
      pendingWake = null;
      pose(previous, true);
    },
    packChanged(pack, replaced) {
      if (replaced || pack?.id !== pendingWake?.roleId) pendingWake = null;
      if (session && (replaced || pack?.id !== session.roleId)) end(false);
    },
    stop() { pendingWake = null; end(false); },
  };
}

module.exports = { createPetQuiet };
