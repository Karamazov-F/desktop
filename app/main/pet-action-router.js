"use strict";
const { surfaceCapabilities, resolveBehavior, behaviorTypes } = require("../lib/capability-catalog");
const { DISTANCE } = require("../lib/capability-table");
const { isAutonomousMove } = require("../lib/pet-life/autonomous-move");
const { t } = require("../lib/i18n");
const { walkToNest } = require("./pet-position-motion");

function gait(pack, surface, capabilities, run) {
  const data = surface === "wallpaper" ? pack.wallpaper : pack;
  const canRun = data?.states?.run?.frames?.length && (surface === "pet" || data.ground?.states?.includes("run"));
  return run && canRun ? "run" : capabilities.gait;
}

const specialRoutes = {
  nest: {},
  positionMove: { resolve({ positionMove, source, permission, surface, pack, capabilities, fail }) {
    const { id, position, run, followFood } = positionMove;
    const fromTree = source === "tree" && permission === "tree";
    const home = position === "home" && fromTree && surface === "wallpaper" && Boolean(pack?.wallpaper?.ground?.home);
    if (!Number.isSafeInteger(id) || id < 1 || (!home && (!Number.isFinite(position) || position < 0 || position > 1)) ||
        typeof run !== "boolean") return fail("invalid-target");
    if (followFood !== undefined && (!fromTree || surface !== "pet" ||
        pack?.kind !== "pet" || !Number.isSafeInteger(followFood) || followFood < 1)) return fail("invalid-target");
    if (!capabilities.directions.length) return fail("unsupported-action", "pet.action.unsupported");
    return { ok: true, name: gait(pack, surface, capabilities, run) };
  } },
  treeClip: { resolve({ surface, pack, action, fail }) {
    const data = surface === "wallpaper" ? pack.wallpaper : pack;
    if (typeof action !== "string" || !Object.hasOwn(data?.states || {}, action) ||
        !data.states[action]?.frames?.length || ["walk", "run", "trot"].includes(action)) return fail("unsupported-action");
    return { ok: true, name: action };
  } },
  line: {},
};
const specialKinds = Object.keys(specialRoutes);
const routeKinds = Object.freeze([...behaviorTypes, ...specialKinds]);

// Legacy action+move is accepted only at this main-process compatibility edge.
function createPetActionRouter({ getSnapshot, getPresentation, getPack, getNest, life, targets, preemptTree, positionRuntime }) {
  function dispatch({ behavior, action = null, line = null, move = null, positionMove, nestAnchor, identity: expected, source = "user", permission = source, ownedByTree = false, witnessMoment = false, onDispatched, menuFeedback = false } = {}, nestCommand = false) {
    const language = source === "model" ? "en" : undefined;
    const fail = (reason, reasonKey = "pet.action.rejected", reasonText = t(reasonKey, undefined, language)) => {
      const errorKey = "pet.action.not_executed";
      return { ok: false, reason, error: t(errorKey, { reason: reasonText }, language),
        ...(menuFeedback && reasonKey && { errorKey, errorReasonKey: reasonKey }) };
    };
    if (!behavior && !action && !line && !move && !positionMove) return fail("empty");
    const snapshot = getSnapshot(), surface = snapshot?.activeSurface;
    if (snapshot?.travel) return fail("moving", "pet.travel.in_progress");
    if (!surface) return fail("inactive", "pet.action.inactive");
    const visible = getPresentation(), target = targets[surface];
    if (!snapshot.available[snapshot.space] || !target || visible?.endpoint !== surface || visible.epoch !== snapshot.epoch ||
        (visible.isCurrent && !visible.isCurrent())) return fail("unavailable", "pet.action.unavailable");
    const current = life.snapshot(surface);
    if (expected && !["roleId", "surface", "generation", "epoch", ...(expected.intentId === undefined ? [] : ["intentId"])].every(k => expected[k] === current?.[k])) return fail("stale", "pet.action.stale");
    const pack = getPack?.();
    if (pack?.id && pack.id !== current?.roleId) return fail("stale");
    const capabilities = surfaceCapabilities(pack, { surface });
    if ((!behavior && move?.direction === "current") || (behavior?.type === "move" && behavior.direction === "current")) {
      const direction = target.currentDirection?.();
      if (!capabilities.directions.includes(direction)) return fail("missing-facing", "pet.action.missing_facing");
      if (behavior) behavior = { ...behavior, direction };
      else move = { ...move, direction };
    }
    const treeClip = source === "tree" && permission === "tree" && Boolean(pack?.behaviorTree) && !nestCommand && !behavior && !move && !positionMove;
    const candidates = { nest: nestCommand, positionMove, treeClip, line };
    const kind = specialKinds.find(key => candidates[key]);
    if (nestAnchor && (!(treeClip || nestCommand) || surface !== "pet" || pack?.kind !== "pet" ||
        !["lie", "sleep"].includes(action) || ![nestAnchor.x, nestAnchor.y].every(Number.isFinite))) return fail("invalid-target");
    if (!treeClip && !behavior && (action || move)) behavior = move ? { type: "move", ...move }
      : capabilities.rests.includes(action) ? { type: "rest", posture: action } : { type: "perform", action };
    let name = null, rejected = null;
    const resolve = specialRoutes[kind]?.resolve;
    if (resolve) {
      const result = resolve({ positionMove, source, permission, surface, pack, capabilities, action, fail });
      if (!result.ok) return result;
      name = result.name;
    } else if (behavior) {
      const treeRun = source === "tree" && permission === "tree" && ownedByTree && behavior.run === true;
      const result = resolveBehavior(behavior, capabilities, { language });
      if (!result.ok) {
        rejected = { ...result, reason: "unsupported-action" };
        if (!line || behavior.type !== "perform") return rejected;
        behavior = null; move = null;
      } else ({ action: name, move, behavior } = result);
      if (move) {
        if (treeRun) name = gait(pack, surface, capabilities, true);
        if (!isAutonomousMove(source) && move.distance < 8) return fail("short-distance", "pet.action.short_distance");
        // Autonomous travel chooses its side using the executing renderer's live
        // geometry. Clamping the requested side here would discard that choice.
        const prepared = isAutonomousMove(source) ? null : target.prepareMove?.(move, current);
        if (prepared?.ok === false) {
          const { errorKey, error } = prepared;
          return errorKey || error === undefined ? fail("no-room", errorKey) : fail("no-room", null, error);
        }
        if (prepared?.move) move = prepared.move;
      }
    }
    if (name && source !== "tree" && !ownedByTree) preemptTree?.();
    const identity = name ? life.request(name, { surface, source, permission, dispatch: false, move,
      ...(source === "tree" && witnessMoment ? { witnessMoment: true } : {}) }) : current;
    if (!identity || identity.surface !== surface || !identity.roleId ||
        !Number.isSafeInteger(identity.generation) || !Number.isSafeInteger(identity.intentId)) return fail("inactive-life");
    if (kind === "nest") onDispatched?.(identity);
    try {
      target.send({ behavior, action: name, line, move, ...(positionMove ? { positionMove } : {}),
        ...(nestAnchor ? { nestAnchor } : {}), ...(kind === "nest" ? { modelNest: true } : {}),
        source, permission, ...identity, epoch: snapshot.epoch });
    } catch {
      if (name) life.cancelRequest?.(identity);
      return fail("send-failed");
    }
    if (kind !== "nest" && name && !positionMove && (!move || ownedByTree)) onDispatched?.(identity);
    return rejected ? { ...rejected, lineSent: true } : { ok: true, surface, epoch: snapshot.epoch, ...(move ? { distance: move.distance } : {}) };
  }
  async function setNest({ to, signal } = {}, { source = "model", applied, ownedByTree } = {}) {
    const language = source === "model" ? "en" : undefined;
    const failure = (reason, key) => ({ ok: false, reason,
      error: t("pet.action.not_executed", { reason: t(key, undefined, language) }, language) });
    if (to !== "inside" && to !== "outside") return failure("invalid-target", "pet.nest.invalid_target");
    if (signal?.aborted) return failure("stale", "pet.action.stale");
    const snapshot = getSnapshot();
    if (snapshot?.travel) return failure("moving", "pet.travel.in_progress");
    if (snapshot?.space === "wallpaper") return failure("wallpaper", "pet.nest.wallpaper");
    if (snapshot?.activeSurface !== "pet") return failure("inactive", "pet.action.inactive");
    if (positionRuntime?.windowPerch?.busy()) {
      if (!await positionRuntime.windowPerch.ensureGround(signal))
        return failure("interrupted", "pet.nest.interrupted");
      const current = getSnapshot();
      if (signal?.aborted || current?.epoch !== snapshot.epoch || current.travel)
        return failure("stale", "pet.action.stale");
    }
    const placement = life.getPlacement();
    if (placement?.held) return failure("held", "pet.nest.held");
    if (placement?.airborne) return failure("airborne", "pet.nest.airborne");
    const nest = getNest?.();
    if (!nest) return failure("hidden", "pet.nest.hidden");
    if (!placement) return failure("unavailable", "pet.action.unavailable");
    const inside = to === "inside";
    if (source === "tree" && placement.inNest === inside) return { ok: true, to };
    if (placement.inNest === inside) return inside ? failure("already-inside", "pet.nest.already_inside")
      : failure("already-outside", "pet.nest.already_outside");
    if (inside && nest.moving) return failure("nest-moving", "pet.nest.moving");
    const capabilities = surfaceCapabilities(getPack?.(), { surface: "pet" });
    const action = inside ? "lie" : "idle";
    if (!capabilities.rests.includes(action)) return failure("unsupported-action", "pet.action.unsupported");
    let identity;
    if (inside) {
      // Movement changes the action intent, so retain only the body identity.
      const { roleId, surface, generation, epoch } = life.snapshot("pet");
      identity = { roleId, surface, generation, epoch };
      const movement = await walkToNest(positionRuntime, nest, getNest, { source, identity, signal, ownedByTree });
      if (movement === "nest-moving") return failure("nest-moving", "pet.nest.moving");
      const current = life.getPlacement();
      if (movement || !current || current.held || current.airborne)
        return failure("interrupted", "pet.nest.interrupted");
      if (current.inNest) return failure("already-inside", "pet.nest.already_inside");
    }
    let receipt;
    const result = dispatch({ action, source, identity, ownedByTree,
      ...(inside ? { nestAnchor: { x: nest.anchorX, y: nest.anchorY } } : {}),
      onDispatched: intent => { receipt = life.waitForPlacement(intent, inside, signal); },
    }, true);
    if (!result.ok) return result;
    if (!await receipt) return failure("interrupted", "pet.nest.interrupted");
    applied?.();
    return { ok: true, to, text: inside ? t("pet.nest.entered", undefined, language) : t("pet.nest.left", undefined, language) };
  }
  // Query the same live clamp as dispatch without starting a life intent.
  // Missing or stale travel data cannot prove a walk is blocked.
  function blockedDesktopWalk(direction) {
    const current = life.snapshot();
    if (current?.surface !== "pet") return false;
    const plan = targets.pet?.prepareMove?.({ direction, distance: DISTANCE.minimum }, current);
    return plan?.ok === false && plan.errorKey === "pet.move.no_room";
  }
  return { route: payload => dispatch(payload), setNest, blockedDesktopWalk };
}
module.exports = { createPetActionRouter, routeKinds };
