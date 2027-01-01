"use strict";
const { bindWindowPerch, qualifyWindow, windowPerchRange, windowWalkTarget } = require("../lib/window-perch");
const { createWindowPerchObserver, PERCH_POLL_MS } = require("./window-perch-observer");

const RECEIPT_TIMEOUT = 30_000;
const IDLE_LIMIT = 5000;
const EPS = 1e-6;
const OWNER_KEYS = ["roleId", "surface", "generation", "epoch"];
const RECEIPT_TYPES = new Set(["started", "standing", "falling", "landed", "interrupted", "rejected"]);
const sameOwner = (a, b) => Boolean(a && b && OWNER_KEYS.every(key => a[key] === b[key]));
const edges = ({ x, y, width, height }) => ({ left: x, top: y, right: x + width, bottom: y + height });
// On fractional displays a work area can gain one DIP at the far edge
// after SetBounds -> GetContentBounds. Never enlarge the support screen.
function fitsStage(content, display) {
  const bounds = edges(content), monitor = edges(display.bounds);
  if (bounds.left < monitor.left || bounds.top < monitor.top) return false;
  if (bounds.right <= monitor.right && bounds.bottom <= monitor.bottom) return true;
  const work = display.workArea;
  return work && Number.isFinite(display.scaleFactor) && display.scaleFactor > 1 &&
    !Number.isInteger(display.scaleFactor) && content.x === work.x && content.y === work.y &&
    Math.abs(content.width - work.width) <= 1 && Math.abs(content.height - work.height) <= 1 &&
    bounds.right <= monitor.right + 1 && bounds.bottom <= monitor.bottom + 1;
}

function clampReceiptCoordinate(value, min, max) {
  if (!Number.isFinite(value) || value < min - EPS || value > max + EPS) return undefined;
  return Math.max(min, Math.min(max, value));
}

function attachWindowPerch({ runtime, life, getStage, getSettings, screen, ipcMain, timers = globalThis, now = () => performance.now(),
    getWorkspace, observer = createWindowPerchObserver({ timers, getWorkspace }), follow = false }) {
  let geometry, bound, idleTimer;
  let sequence = 0;
  const current = () => runtime.space?.snapshot()?.activeSurface === "pet" ? life.snapshot("pet") : null;
  const onWindow = () => Boolean(bound?.phase === "standing" && sameOwner(bound.owner, current()));
  const busy = () => Boolean(bound && sameOwner(bound.owner, current()));
  // Keep ground idle scripts out until the painted landing releases the binding.
  const resident = () => bound?.resident === true && busy();

  function stay(signal) {
    if (!onWindow() || bound.lost.signal !== signal || signal.aborted || bound.travelling || bound.step) return false;
    bound.resident = true;
    timers.clearTimeout(idleTimer);
    idleTimer = undefined;
    return true;
  }

  // Use this clearance only for a hand release and its support, including
  // painted receipts and subsequent window moves. A jump needs the full box.
  function supportGeometry(dropMinY) {
    return geometry?.owner.roleId === "cat-niangao" && Number.isFinite(dropMinY) &&
      dropMinY > 0 && dropMinY < geometry.minY ? { ...geometry, minY: dropMinY } : geometry;
  }

  function readStage(dropMinY) {
    const win = getStage();
    if (!win || win.isDestroyed() || !win.isVisible() || !sameOwner(geometry?.owner, current())) return null;
    try {
      const content = win.getContentBounds(), display = screen.getDisplayMatching(content);
      if (!fitsStage(content, display) || content.height !== geometry.groundY) return null;
      const physical = screen.dipToScreenRect(win, display.bounds);
      const origin = screen.dipToScreenRect(win, content);
      if (![physical.width, physical.height, origin.width, origin.height].every(value => value > 0)) return null;
      return { ...supportGeometry(dropMinY), alwaysOnTop: getSettings()?.alwaysOnTop === true, screenBounds: edges(physical),
        originPx: { x: origin.x, y: origin.y }, scaleFactor: display.scaleFactor };
    } catch {
      return null;
    }
  }

  function observe(surface, data) {
    if (surface !== "pet") return;
    if (data === null) { geometry = null; return; }
    if (!sameOwner(data?.identity, current())) return;
    const { minX, maxX, minY, groundY, edgeInset, controlsInset = 0, footX, footY, watchX, bindingId } = data.windowPerch || {};
    if (![minX, maxX, minY, groundY, edgeInset, controlsInset, footX, footY].every(Number.isFinite) ||
        maxX < minX || minY < 0 || groundY <= minY || edgeInset < 0 || controlsInset < 0) return;
    // A queued pre-translation rectangle must not restore an old watch
    // position or overwrite the position controller's new walking range.
    if (bound?.frameId && bound.phase === "standing" &&
        (bindingId !== bound.bindingId || data.windowPerch.frameId !== bound.frameId)) return false;
    const entryInset = data.positionRange?.entryInset;
    geometry = { owner: data.identity, minX, maxX, minY, groundY, edgeInset, controlsInset, footX, footY, entryInset };
    if (bound && bound.bindingId === bindingId && Number.isFinite(watchX)) {
      const support = windowPerchRange(bound.windowFrame, supportGeometry(bound.dropMinY));
      bound.watchX = support.ok ? clampReceiptCoordinate(watchX, support.minX, support.maxX) ?? watchX : watchX;
    }
  }

  function foreground(dropMinY) {
    const stage = readStage(dropMinY);
    if (!stage?.alwaysOnTop) return null;
    return { stage, snapshot: observer.foregroundSnapshot() };
  }

  async function walkToWindow({ run, signal, identity, onDirection }) {
    if (busy() || signal.aborted || !sameOwner(identity, current())) return false;
    const sample = foreground();
    const placement = life.getPlacement();
    if (!sample || !placement || placement.inNest || placement.held || placement.airborne) return false;
    const { snapshot, stage } = sample, qualified = qualifyWindow(snapshot, stage);
    if (!qualified.ok) return false;
    const target = windowWalkTarget(qualified.frame, stage, stage.footX);
    const to = target.ok && runtime.positionMotion.desktopPositionAt(target.point.x, { clamp: false });
    if (!Number.isFinite(to)) return false;
    const stopped = new AbortController();
    function recheck() {
      const currentStage = readStage();
      if (!currentStage?.alwaysOnTop || !sameOwner(identity, current()) || runtime.space.snapshot().travel) return false;
      const latest = qualifyWindow(observer.recheck(snapshot.hwnd, snapshot.identity), currentStage);
      const next = latest.ok && windowWalkTarget(latest.frame, currentStage, stage.footX);
      return next?.ok === true && next.point.x === target.point.x && next.point.y === target.point.y;
    }
    const timer = timers.setInterval(() => { if (!recheck()) stopped.abort(); }, PERCH_POLL_MS);
    try {
      const moveSignal = AbortSignal.any([signal, stopped.signal]);
      const result = await runtime.moveToPosition({ to, run, signal: moveSignal, identity, source: "tree", onDirection });
      return result.ok && !moveSignal.aborted && recheck();
    } finally {
      timers.clearInterval(timer);
    }
  }

  function send(row, type, fields = {}) {
    const win = getStage(), wc = win?.webContents;
    if (!win || win.isDestroyed() || wc !== row.wc || wc.mainFrame !== row.frame || !sameOwner(row.owner, current())) return false;
    try {
      wc.send("pet-window-perch", { type, bindingId: row.bindingId, identity: row.owner, ...fields });
      return true;
    } catch {
      return false;
    }
  }

  function settle(row, ok) {
    const step = row.step;
    if (!step) return;
    row.step = null;
    timers.clearTimeout(step.timer);
    step.signal?.removeEventListener("abort", step.abort);
    step.resolve(ok);
  }

  function clear(row, grounded = false) {
    if (bound !== row) return;
    bound = null;
    row.stopWatch?.();
    timers.clearTimeout(row.dropTimer);
    timers.clearTimeout(idleTimer);
    idleTimer = undefined;
    if (!grounded) row.lost.abort();
    settle(row, false);
    row.resolveGround(grounded);
  }

  function drop(row, reason, { stageFalling = false } = {}) {
    if (bound !== row || row.invalidated) return;
    // A delayed observer or receipt can run before an already-due timeout callback.
    const waiting = row.step?.type === "waitWindowClose" ? row.step : null;
    const observedAt = waiting && now();
    const close = !stageFalling && waiting && observedAt < waiting.closeDeadline && reason === "closed" && onWindow() && !row.travelling;
    row.invalidated = true;
    row.phase = "descending";
    if (close) {
      // Only the native watcher may open this gate. Landing has its own receipt deadline.
      waiting.landingDeadline = observedAt + RECEIPT_TIMEOUT;
      timers.clearTimeout(waiting.timer);
    } else {
      if (waiting) settle(row, false);
      row.lost.abort();
    }
    row.stopWatch?.();
    if (!stageFalling && !send(row, "invalidate", { id: row.commandId, reason })) { clear(row); return; }
    row.dropTimer = timers.setTimeout(() => clear(row), RECEIPT_TIMEOUT);
  }

  function request(row, type, signal, fields) {
    return new Promise(resolve => {
      const id = row.commandId = ++sequence;
      const abort = () => {
        if (type === "window" && row.phase === "ascending") drop(row, "cancelled");
        else settle(row, false);
      };
      row.step = { id, type, signal, resolve, abort, timer: timers.setTimeout(() => {
        if (row.invalidated) { settle(row, false); return; }
        drop(row, "timeout");
      }, RECEIPT_TIMEOUT) };
      signal?.addEventListener("abort", abort, { once: true });
      if (!send(row, type, { id, ...fields, ...(row.follow && { mochi: true }) })) clear(row);
    });
  }

  function perch(to, signal, { minimumWidth = 0 } = {}) {
    if (signal?.aborted) return false;
    if (to === "ground") return ensureGround(signal, true);
    if (to !== "window" || bound || runtime.space.snapshot()?.travel) return false;
    const owner = current(), win = getStage(), wc = win?.webContents, placement = life.getPlacement();
    if (!owner || owner.relocating || !wc?.mainFrame || !placement || placement.held || placement.airborne || placement.inNest)
      return false;
    const sample = foreground(), binding = sample && bindWindowPerch(sample.snapshot, sample.stage);
    if (!binding?.ok || binding.range.maxX - binding.range.minX < minimumWidth) return false;
    const nearerLeft = Math.abs(sample.stage.footX - binding.frame.left) <= Math.abs(sample.stage.footX - binding.frame.right);
    const row = bind(owner, wc, binding, nearerLeft ? binding.range.minX : binding.range.maxX);
    return request(row, "window", signal, { frame: binding.frame });
  }

  function bind(owner, wc, binding, watchX, dropMinY, candidates, originals) {
    const row = bound = { bindingId: ++sequence, owner, wc, frame: wc.mainFrame, windowFrame: binding?.frame, phase: "ascending",
      watchX, dropMinY, follow, frameId: 0, lost: new AbortController() };
    row.ground = new Promise(resolve => { row.resolveGround = resolve; });
    if (candidates) {
      row.candidates = candidates;
      row.refresh = () => {
        if (row !== bound || !row.candidates || row.invalidated) return;
        const changes = observer.refreshDrop(candidates, originals, readStage(dropMinY));
        if (!changes.removed.length && !changes.added.length) return;
        // An empty exposure is temporary. Ground contact or interruption ends the watch.
        if (!send(row, "refreshSills", changes)) clear(row);
      };
      const timer = timers.setInterval(row.refresh, PERCH_POLL_MS);
      row.stopWatch = () => timers.clearInterval(timer);
    } else watchBinding(row, binding);
    return row;
  }

  function watchBinding(row, binding) {
    row.windowFrame = binding.frame;
    row.stopWatch = observer.watchPerch(binding, () => ({ stage: readStage(row.dropMinY), footX: row.watchX,
      follow: row.follow && row.phase === "standing" }),
      ({ reason }) => drop(row, reason), ({ frame }, translatedX) => {
        const tracking = row.follow && row.phase === "standing";
        if (tracking) row.frameId++;
        if (translatedX !== undefined) row.watchX = translatedX;
        row.windowFrame = frame;
        if (!send(row, "update", { frame, ...(tracking && { frameId: row.frameId, translate: translatedX !== undefined }) })) clear(row);
      }, row.follow);
  }

  // A released grab is still owned by the tree until its first painted
  // landing. Never accept a window rectangle or a native handle from the page.
  function probeDrop(wc, { identity, grabId, x, y, vx, vy, minY }) {
    const owner = current();
    if (bound || !sameOwner(identity, owner) || owner.relocating || runtime.space.snapshot()?.travel ||
        !sameOwner(geometry?.owner, owner) || !Number.isSafeInteger(grabId) || grabId < 1 ||
        owner.roleId !== "cat-niangao" || ![x, y, vx, vy].every(Number.isFinite) || Math.max(Math.abs(vx), Math.abs(vy)) > 2200 ||
        x < geometry.minX || x > geometry.maxX || y < 0 || y >= geometry.groundY ||
        !life.getPlacement()?.airborne || !runtime.tree?.claimPerchDrop?.(grabId)) return;
    const stage = readStage(minY);
    const originals = new Map();
    const candidates = observer.dropCandidates(stage, originals);
    const eligible = candidates.filter(edge => vy < 0 || y <= edge.range.y);
    // A downward release never acquires a sill that started above the feet.
    if (vy >= 0) {
      for (const [key, snapshot] of originals) {
        if ((snapshot.frame.top - stage.originPx.y) / stage.scaleFactor < y) originals.delete(key);
      }
    }
    if (!eligible.length && !originals.size) {
      try { wc.send("pet-window-perch", { type: "dropMiss", identity: owner, grabId }); } catch { /* Stage closed. */ }
      return;
    }
    const row = bind(owner, wc, eligible[0], x, stage.minY, eligible, originals);
    row.grabId = grabId;
    void request(row, "drop", undefined, { grabId, confirmDrop: true, frames: eligible.map(edge => edge.frame) });
  }

  function waitWindowClose(seconds, signal, perchSignal) {
    const row = bound;
    if (!onWindow() || row.step || row.travelling || row.lost.signal !== perchSignal || signal.aborted ||
        !Number.isFinite(seconds) || seconds < 0.5 || seconds > 60) return false;
    return new Promise(resolve => {
      const abort = () => settle(row, false);
      const duration = seconds * 1000;
      row.step = { type: "waitWindowClose", signal, resolve, abort, closeDeadline: now() + duration,
        timer: timers.setTimeout(abort, duration) };
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  function ensureGround(signal, explicit = false) {
    if (signal?.aborted) return false;
    const row = bound;
    if (!busy()) return !life.getPlacement()?.held && !life.getPlacement()?.airborne;
    if (row.phase === "standing") {
      if (row.step?.type === "waitWindowClose") settle(row, false);
      row.phase = "descending";
      const receipt = request(row, "ground", signal);
      if (explicit) return receipt;
    } else if (row.phase === "ascending") drop(row, "preempted");
    if (!signal) return row.ground;
    return new Promise(resolve => {
      const finish = grounded => {
        signal.removeEventListener("abort", abort);
        resolve(grounded);
      };
      const abort = () => finish(false);
      signal.addEventListener("abort", abort, { once: true });
      void row.ground.then(finish);
    });
  }

  function progress(event, report) {
    const row = bound, win = getStage(), wc = win?.webContents;
    if (!wc?.mainFrame || win.isDestroyed() || event?.sender !== wc || event.senderFrame !== wc.mainFrame) return;
    if (report?.type === "dropProbe") return probeDrop(wc, report);
    if (!row || wc !== row.wc || wc.mainFrame !== row.frame) return;
    if (!sameOwner(row.owner, current()) || !sameOwner(report?.identity, row.owner) ||
        report.bindingId !== row.bindingId || typeof report.onWindow !== "boolean" ||
        (report.reason !== undefined && typeof report.reason !== "string")) return;
    const { type, x, y, watchX, onWindow } = report;
    if (!RECEIPT_TYPES.has(type)) return;
    if (row.step?.type === "drop" && report.grabId !== row.grabId) return;
    // After reporting a painted contact the stage clears its command ID.
    // A new pickup may precede the host's confirmation or rejection of that contact.
    if (report.id !== (row.commandId ?? null) &&
        !((row.stood || row.step?.type === "drop") && report.id === null && type === "interrupted")) return;

    const ground = sameOwner(geometry?.owner, row.owner) ? supportGeometry(row.dropMinY) : null;
    // Rejection and interruption can be reported after the renderer discards its layout.
    const withoutLayout = (type === "rejected" || type === "interrupted") && x === undefined && y === undefined;
    const groundX = ground && clampReceiptCoordinate(x, ground.minX, ground.maxX);
    const groundY = ground && clampReceiptCoordinate(y, 0, ground.groundY);
    if (!withoutLayout && (!ground || groundX === undefined || groundY === undefined)) return;
    let watchedX;
    if (watchX !== undefined) {
      if (!ground || !["started", "standing", "falling"].includes(type)) return;
      watchedX = clampReceiptCoordinate(watchX, ground.minX, ground.maxX);
      if (watchedX === undefined) return;
    }
    if (type === "started") {
      const support = windowPerchRange(row.windowFrame, ground);
      if (onWindow || row.step?.type !== "window" || !support.ok) return;
      watchedX = clampReceiptCoordinate(watchX, support.minX, support.maxX);
      if (watchedX === undefined) return;
    }
    if (type === "falling" && onWindow) return;
    if (type === "landed" && (onWindow || y !== win.getContentBounds().height)) return;
    // The stage can lose a standing support before the native observer does.
    // Join its existing fall, without treating a resize as a window close.
    if (row.phase === "standing" && !row.travelling && (type === "falling" || type === "landed") &&
        ["stage-resized", "window-invalid"].includes(report.reason)) {
      drop(row, report.reason, { stageFalling: true });
    }
    const step = row.step;
    if (step?.type === "waitWindowClose" && (type === "falling" || type === "landed")) {
      if (step.landingDeadline === undefined || report.reason !== "closed" || (type === "landed" && !step.falling)) return;
      if (now() >= step.landingDeadline) { clear(row); return; }
      if (type === "falling") step.falling = true;
    }
    let top, topX;
    if (type === "standing") {
      if (!onWindow || (step?.type !== "window" && step?.type !== "drop")) return;
      if (step.type === "drop") {
        const placement = life.getPlacement();
        if (!placement || placement.held || placement.airborne || placement.inNest) return;
      }
      const selected = step.type === "drop" && Number.isSafeInteger(report.slot) && report.slot >= 0
        ? row.candidates?.[report.slot] : null;
      if (step.type === "drop" && row.invalidated) return;
      if (step.type === "drop" && !selected) {
        if (Number.isSafeInteger(report.slot) && report.slot >= 0 && report.slot < row.candidates.length &&
            !send(row, "retryDrop", { slot: report.slot })) clear(row);
        return;
      }
      top = windowPerchRange(selected ? selected.frame : row.windowFrame, ground);
      // Validate the receipt before a spoofed position can invalidate a real candidate.
      if (!top.ok || y !== ground.groundY - (ground.groundY - top.y) || watchX !== x) return;
      topX = clampReceiptCoordinate(x, top.minX, top.maxX);
      if (topX === undefined) return;
      if (selected) {
        row.refresh();
        if (bound !== row || row.invalidated) return;
        if (!row.candidates[report.slot]) {
          if (!send(row, "retryDrop", { slot: report.slot })) clear(row);
          return;
        }
      }
      watchedX = topX;
      if (selected) {
        row.stopWatch();
        row.candidates = row.refresh = null;
        watchBinding(row, selected);
      }
    }

    if (watchedX !== undefined) row.watchX = watchedX;
    switch (type) {
      case "started": break;
      case "standing":
        row.stood = true;
        row.commandId = null;
        if (!row.invalidated && !row.travelling) row.phase = "standing";
        if (step.type === "drop") {
          row.resident = runtime.tree?.completePerchDrop?.(row.grabId) === true;
          if (!send(row, "dropConfirmed", { slot: report.slot })) { clear(row); break; }
          if (!row.resident) { drop(row, "grab-replaced"); break; }
        }
        if (row.invalidated || row.travelling) break;
        // The painted ground-range rectangle precedes this receipt.
        runtime.positionMotion?.observe("pet", {
          identity: row.owner, position: top.maxX > top.minX ? (topX - top.minX) / (top.maxX - top.minX) : 0.5,
          positionRange: { minX: top.minX, maxX: top.maxX, entryInset: ground.entryInset },
        });
        settle(row, true);
        runtime.tree?.syncPerchIdle?.();
        break;
      case "falling":
        row.phase = "descending";
        break;
      case "landed":
        runtime.positionMotion?.observe("pet", {
          identity: row.owner, position: ground.maxX > ground.minX ? (groundX - ground.minX) / (ground.maxX - ground.minX) : null,
          positionRange: { minX: ground.minX, maxX: ground.maxX, entryInset: ground.entryInset },
        });
        settle(row, step?.type === "waitWindowClose" ? !row.travelling && !runtime.space.snapshot().travel
          : step?.type === "ground" && !report.reason && !row.invalidated);
        clear(row, true);
        runtime.perchTravelLanded?.();
        break;
      case "interrupted":
        if (!report.onWindow) {
          clear(row);
          if (report.reason !== "picked-up") runtime.perchTravelLanded?.();
        }
        break;
      case "rejected":
        if (step?.type === "ground" && report.onWindow) {
          row.phase = "standing";
          settle(row, false);
          drop(row, "descent-rejected");
        } else {
          clear(row);
          if (!life.getPlacement()?.held && !life.getPlacement()?.airborne) runtime.perchTravelLanded?.();
        }
        break;
    }
  }

  function updateIdle(isIdle) {
    if (!onWindow() || bound.resident || !isIdle()) {
      timers.clearTimeout(idleTimer);
      idleTimer = undefined;
    } else if (idleTimer === undefined) {
      idleTimer = timers.setTimeout(() => {
        idleTimer = undefined;
        if (onWindow() && !bound.resident && isIdle()) void ensureGround();
      }, IDLE_LIMIT);
    }
  }

  function invalidate() {
    if (!sameOwner(geometry?.owner, current())) geometry = null;
    if (bound && !busy()) clear(bound);
  }
  function hostLost(surface) {
    if (surface !== "pet") return;
    geometry = null;
    if (bound) clear(bound);
    runtime.perchTravelLanded?.();
  }
  ipcMain.on("pet-window-perch-progress", progress);
  return { observe, invalidate, hostLost, perch, waitWindowClose, walkToWindow, ensureGround, onWindow, busy, stay, resident, updateIdle,
    beginTravel() {
      if (!busy()) return;
      bound.travelling = true;
      if (onWindow()) bound.phase = "descending";
    },
    windowAvailable() {
      const sample = foreground();
      return Boolean(sample && qualifyWindow(sample.snapshot, sample.stage).ok);
    },
    lossSignal: () => onWindow() ? bound.lost.signal : undefined,
    landing: () => onWindow() ? bound.ground : undefined,
    stop() {
      ipcMain.removeListener("pet-window-perch-progress", progress);
      hostLost("pet");
    } };
}

module.exports = { attachWindowPerch };
