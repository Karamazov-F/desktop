"use strict";
const { doorEntryX } = require("../lib/pet-life/motion");

const { isPoint, wallpaperJumpPoint } = require("../lib/pet-motion");

const LIMIT = 30_000;
const STOP_GRACE = 300;
const NAMED = { left: 0, center: 0.5, right: 1 };
const validPosition = n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
const identityKeys = ["roleId", "surface", "generation", "epoch"];
const sameOwner = (a, b) => Boolean(a && b && identityKeys.every(key => a[key] === b[key]));
const errors = {
  "invalid-target": "Choose 0–1, left, center, right, or cursor.",
  "wallpaper-cursor": "In the wallpaper, choose 0–1, left, center, or right.",
  "cursor-unavailable": "Cursor position is unavailable. Choose 0–1, left, center, or right.",
  "unavailable": "The character's position isn't ready. Try again later.",
  "moving": "The character is walking elsewhere. Wait for arrival.",
  "stale": "The character or space changed.",
  "timeout": "Movement timed out.",
  "interrupted": "Movement interrupted. The character stopped at the current position.",
};
const positionFailure = (reason, position) => ({ ok: false, reason, position, error: errors[reason] });

function attachPositionMotion({ runtime, life, getHost, getJumpHost = () => getHost("pet"),
    getObservation, getCursor, getWallpaperGeometry, ipcMain,
    timers = { setTimeout, clearTimeout }, record = () => {} }) {
  let sequence = 0, pending = null, latest = null;
  const current = () => {
    const space = runtime.space?.snapshot();
    return { space, owner: space?.activeSurface && life.snapshot(space.activeSurface) };
  };
  const positionOf = owner => sameOwner(owner, latest?.owner) ? latest.position : null;
  const getPosition = () => {
    const { space, owner } = current();
    return { space: space?.space || null, position: positionOf(owner),
      wallpaperOccluded: space?.space === "wallpaper" && getObservation()?.fullyOccluded === true };
  };
  function observe(surface, data) {
    if (data === null && latest?.owner.surface === surface) latest = null;
    const owner = life.snapshot(surface);
    if (!sameOwner(owner, data?.identity) || !sameOwner(owner, current().owner)) return;
    latest = validPosition(data.position) ? { owner, position: data.position, range: data.positionRange } : null;
  }
  function settle(motion, ok, reason, position = positionOf(motion.owner), pickedUp = false, point) {
    if (pending !== motion) return;
    pending = null;
    timers.clearTimeout(motion.timer);
    if (motion.abort) motion.signal?.removeEventListener("abort", motion.abort);
    const answer = { ok, position, ...(reason ? { reason, error: errors[reason] } : {}) };
    if (motion.jump && ok) answer.point = point;
    if (!motion.jump && !motion.followFood && !motion.facing && reason !== "stale") record(ok ? "move_done" : pickedUp ? "interrupted_by_pickup" : "interrupted_other",
      { space: motion.space, ...(position === null ? {} : { position }) });
    // Only pass the direction to the journal. The destination alone cannot
    // tell which side we approached from, or whether we moved at all.
    if (ok && typeof motion.onDirection === "function" && validPosition(position)) {
      const delta = position - motion.startPosition;
      motion.onDirection(Math.abs(delta) < 1e-6 ? "still" : delta < 0 ? "left" : "right");
    }
    motion.resolve(answer);
  }
  function stopMotion(motion, reason) {
    if (pending !== motion || motion.stopping) return;
    motion.stopping = reason;
    timers.clearTimeout(motion.timer);
    try { motion.host.webContents.send("pet-position-stop", { id: motion.id, owner: motion.owner }); }
    catch { settle(motion, false, reason); return; }
    motion.timer = timers.setTimeout(() => settle(motion, false, reason), STOP_GRACE);
  }
  function ended(event, report) {
    const motion = pending;
    if (!motion || event?.sender !== motion.host.webContents || event.senderFrame !== motion.frame ||
        report?.id !== motion.id || !sameOwner(report.owner, motion.owner) || !sameOwner(motion.owner, current().owner)) return;
    const position = validPosition(report.position) ? report.position : positionOf(motion.owner);
    if (position !== null) latest = { ...latest, owner: motion.owner, position };
    const point = report.point;
    const reached = !motion.jump || (isPoint(point) && Math.hypot(point.x - motion.jump.x, point.y - motion.jump.y) < 0.01);
    const ok = report.arrived === true && reached && !motion.stopping;
    settle(motion, ok, ok ? undefined : motion.stopping || "interrupted", position, report.pickedUp === true, point);
  }
  ipcMain.on("pet-position-ended", ended);
  function moveToPosition({ to, run = false, source = "model", signal, identity, ownedByTree = false, followFood, onDirection } = {}) {
    const { space, owner } = current(), surface = space?.activeSurface;
    const position = positionOf(owner);
    const fail = (reason, error = errors[reason]) => Promise.resolve({ ok: false, reason, position, error });
    const host = surface && getHost(surface);
    if (space?.travel || runtime.play?.active()) return fail("moving");
    if (identity && !sameOwner(identity, owner)) return fail("stale");
    if (!host || host.isDestroyed() || !host.webContents.mainFrame || position === null) return fail("unavailable");
    if (signal?.aborted) return fail("interrupted");
    if (pending) return fail("moving", "The character is moving. Wait for it to stop.");
    let target = typeof to === "string" && Object.hasOwn(NAMED, to) ? NAMED[to] : to;
    if (target === "cursor") {
      if (surface === "wallpaper") return fail("wallpaper-cursor");
      target = desktopPositionAt(getCursor(host));
      if (target === null) return fail("cursor-unavailable");
    }
    const home = target === "home" && source === "tree" && surface === "wallpaper";
    if ((!home && !validPosition(target)) || typeof run !== "boolean") return fail("invalid-target");
    return start({ owner, host, signal, space: space.space, followFood, onDirection, startPosition: position }, id =>
      runtime.router.route({ identity: identity || owner, source, permission: source === "tree" ? "tree" : "model",
        ownedByTree, positionMove: { id, position: target, run, ...(followFood ? { followFood } : {}) } }));
  }
  // Main-process primitive for future tree callers. Feet and returns use desktop stage DIP.
  // Wallpaper destinations accept normalized picture coordinates or {space: "wallpaper", anchor: "home"}.
  function jumpTo(request) {
    const { space, owner } = current();
    const fail = reason => Promise.resolve(positionFailure(reason, positionOf(owner)));
    if (request?.to == null) return fail("invalid-target");
    const { from, to, gravity, apexHeight, takeoffSpeed, takeoffAcceleration, takeoffDuration, identity, signal } = request;
    const host = getJumpHost();
    if (space?.travel || runtime.play?.active() || pending) return fail("moving");
    if (identity && !sameOwner(identity, owner)) return fail("stale");
    if (owner?.surface !== "pet" || !host || host.isDestroyed() || !host.webContents.mainFrame) return fail("unavailable");
    if (signal?.aborted) return fail("interrupted");
    let target = to;
    if (to?.space === "wallpaper") {
      const stage = host.getContentBounds();
      const geometry = getWallpaperGeometry?.();
      target = wallpaperJumpPoint(to, geometry?.scene, geometry?.bounds, stage);
    }
    if (!isPoint(target) || (to.space !== undefined && !["desktop", "wallpaper"].includes(to.space)) ||
        (from !== undefined && !isPoint(from))) return fail("invalid-target");
    return start({ owner, host, signal, space: space.space, jump: target }, id => {
      host.webContents.send("play-action", { ...owner, positionMove: { id, jump: {
        from, to: target, gravity, apexHeight, takeoffSpeed, takeoffAcceleration, takeoffDuration,
      } } });
      return { ok: true };
    });
  }
  function start(request, send) {
    const id = ++sequence;
    let motion;
    const done = new Promise(resolve => {
      const { owner, host, signal } = request;
      motion = pending = { ...request, id, frame: host.webContents.mainFrame, resolve };
      let routed;
      try { routed = send(id); }
      catch { routed = { ok: false, reason: "unavailable", error: errors.unavailable }; }
      if (!routed.ok) { pending = null; resolve({ ...routed, position: positionOf(owner) }); return; }
      motion.abort = () => stopMotion(motion, "interrupted");
      signal?.addEventListener("abort", motion.abort, { once: true });
      motion.timer = timers.setTimeout(() => stopMotion(motion, "timeout"), LIMIT - STOP_GRACE);
      if (signal?.aborted) motion.abort();
    });
    motion.done = done;
    return done;
  }
  function invalidate(surface) {
    if (pending && (!surface || pending.owner.surface === surface) && !sameOwner(pending.owner, current().owner)) {
      settle(pending, false, "stale", null);
    }
  }
  function desktopPositionAt(x, { clamp = true } = {}) {
    const { owner } = current(), range = latest?.range;
    if (owner?.surface !== "pet" || !sameOwner(owner, latest?.owner) ||
        ![x, range?.minX, range?.maxX].every(Number.isFinite) || range.maxX <= range.minX) return null;
    const position = (x - range.minX) / (range.maxX - range.minX);
    return clamp ? Math.max(0, Math.min(1, position)) : validPosition(position) ? position : null;
  }
  function desktopDoorPosition(side) {
    const range = latest?.range;
    return Number.isFinite(range?.entryInset) ? desktopPositionAt(doorEntryX(side, range)) : null;
  }
  function cursorPosition() {
    const { owner } = current();
    if (owner?.surface !== "pet" || !sameOwner(owner, latest?.owner)) return null;
    const host = getHost("pet");
    if (!host || host.isDestroyed()) return null;
    return desktopPositionAt(getCursor(host));
  }
  async function face({ direction, identity, signal, onDirection }) {
    const { space, owner } = current(), host = getHost("pet");
    if (space?.travel || runtime.play?.active() || owner?.surface !== "pet" || !sameOwner(identity, owner) ||
        !host || host.isDestroyed() || !host.webContents.mainFrame || pending || signal.aborted) return false;
    if (direction === "cursor") {
      const cursor = getCursor(host), range = latest?.range, position = positionOf(owner);
      if (position === null || ![cursor, range?.minX, range?.maxX].every(Number.isFinite)) return false;
      const x = range.minX + position * (range.maxX - range.minX);
      direction = cursor < x ? "left" : "right";
    }
    if (!["left", "right"].includes(direction)) return false;
    onDirection?.(direction);
    const result = await start({ owner, host, signal, space: space.space, facing: true }, id => {
      host.webContents.send("facing", { ...owner, direction, positionMove: { id } });
      return { ok: true };
    });
    return result.ok && !signal.aborted;
  }
  return { moveToPosition, jumpTo, face, getPosition, desktopPositionAt, desktopDoorPosition, cursorPosition, observe, invalidate,
    interrupt() { if (pending) stopMotion(pending, "interrupted"); },
    whenStopped: () => pending?.stopping ? pending.done : undefined, hostLost(surface) {
    if (latest?.owner.surface === surface) latest = null;
    if (pending?.owner.surface === surface) settle(pending, false, "stale", null);
  }, stop() {
    ipcMain.removeListener("pet-position-ended", ended);
    if (pending) {
      stopMotion(pending, "stale");
      if (pending) settle(pending, false, "stale", null);
    }
  } };
}

async function walkToNest(runtime, target, getNest, request, { exact = false } = {}) {
  const to = runtime.positionMotion?.desktopPositionAt(target.anchorX, { clamp: !exact });
  if (!validPosition(to)) return "interrupted";
  // Snapshot the coordinates before handing control to the stage.
  const { anchorX, anchorY } = target;
  const result = await runtime.moveToPosition({ run: false, ...request, to });
  const latest = getNest();
  if (!latest || latest.moving || latest.anchorX !== anchorX || latest.anchorY !== anchorY) return "nest-moving";
  return result.ok && !request.signal?.aborted ? null : "interrupted";
}

module.exports = { attachPositionMotion, walkToNest, positionFailure };
