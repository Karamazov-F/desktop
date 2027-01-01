"use strict";
const { tOr } = require("../lib/i18n");
const path = require("node:path");
const durable = require("../lib/durable-json");
const { escapeRoleIdCase, isSafeRoleId } = require("../lib/safe-path");
const MAX_FILE_BYTES = 4 * 1024;
const validSpace = value => ["desktop", "wallpaper"].includes(value);
const validLocation = data => data && !Array.isArray(data) && data.version === 1 && validSpace(data.space) &&
  Object.keys(data).every(key => ["version", "space"].includes(key));
let active = null;

// Explicit startup/settings/pack boundaries only. Reads below never touch IO.
function createPetSpace({ file, io = durable, notify = () => {}, ...initial }) {
  const directory = path.join(path.dirname(file), "pet-space");
  let roleFile = null, space = "desktop", epoch = 0, reason = "startup", held = null, context = {};
  let allowed = { desktop: false, wallpaper: false }, travel = null, travelId = 0;
  const listeners = new Set();
  // Temporary unavailability never forces a move. A confirmed wallpaper
  // failure is handled separately, once the desktop can take ownership.
  // PR2 reports desktop readiness via hasDesktop and wallpaper via wallpaperAvailable.
  const available = target => target === "desktop" ? context.hasDesktop !== false : context.wallpaperAvailable !== false;
  // activeSurface is ownership only. Callers must also check available[space],
  // or consume presentation(); ownership does not promise a displayable host.
  const snapshot = () => ({ space, epoch, allowed: { ...allowed },
    available: { desktop: available("desktop"), wallpaper: available("wallpaper") },
    activeSurface: allowed[space] ? (space === "desktop" ? "pet" : "wallpaper") : null, reason,
    ...(travel ? { travel: { ...travel } } : {}) });
  const tooLarge = () => tOr("pet.space.too_large", { file: roleFile }, "The pet position file exceeds the size limit and couldn't be saved. The original is still at {file}.");
  function backupLegacySpace(notice) {
    try {
      const backup = io.quarantine(file);
      return notice({ backup, file });
    } catch {
      return tOr("pet.space.legacy_backup_failed", { file }, "The old shared position file couldn't be used or backed up. The default position is in use, and the original is still at {file}. Check data folder permissions and restart.");
    }
  }
  function readLegacySpace() {
    let decoded;
    try {
      decoded = io.readDecoded(file, MAX_FILE_BYTES);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (error?.code === "FILE_TOO_LARGE") return backupLegacySpace(params => tOr("pet.space.legacy_too_large", params, "The old shared position file exceeded the size limit, so the default position is in use. The original was backed up to {backup}. To recover it, quit {app} and place a valid position file at {file}."));
      return tOr("pet.space.legacy_read_failed", { file }, "The old shared position file couldn't be read, so the default position is in use. The original is still at {file}. Check data folder permissions and restart.");
    }
    let data;
    try { data = decoded.ok ? JSON.parse(decoded.text) : null; } catch { data = null; }
    if (validLocation(data)) {
      space = data.space;
      return null;
    }
    // Non-safe-integer or string version fields fall through to corrupt backup.
    if (data && !Array.isArray(data) && Number.isSafeInteger(data.version) && data.version > 1) return null;
    return backupLegacySpace(params => tOr("pet.space.legacy_recovered", params, "The old shared position file was damaged, so the default position is in use. The original was backed up to {backup}. To recover it, quit {app}, repair the backup, and place it at {file}."));
  }
  function load(roleId, previousSpace) {
    roleFile = roleId ? path.join(directory, `role-${escapeRoleIdCase(roleId)}.json`) : null;
    space = "desktop";
    held = null;
    if (!roleFile) return null;
    try {
      const decoded = io.readDecoded(roleFile, MAX_FILE_BYTES);
      let data;
      try { data = decoded.ok ? JSON.parse(decoded.text) : null; } catch { data = null; }
      // Non-safe-integer or string version fields fall through to corrupt backup.
      if (data && !Array.isArray(data) && Number.isSafeInteger(data.version) && data.version > 1) {
        held = "future-version";
        return tOr("pet.space.future_version", undefined, "The pet position file is from a newer version. Changes can't be saved. Update {app} and try again.");
      }
      if (!validLocation(data)) {
        try {
          const backup = io.quarantine(roleFile);
          return tOr("pet.space.recovered", { backup }, "The pet position file couldn't be read, so the default position was restored. The original was backed up to {backup}. To recover it, quit {app}, keep the backup, and check the original file.");
        } catch {
          held = "backup-failed";
          return tOr("pet.space.backup_failed", undefined, "The pet position file couldn't be read or backed up. The original is intact. The default position is in use, and changes can't be saved. Check data folder permissions and restart.");
        }
      }
      space = data.space;
    } catch (error) {
      if (error?.code === "FILE_TOO_LARGE") {
        held = "too-large";
        return tooLarge();
      }
      if (error?.code !== "ENOENT") {
        held = "read-error";
        return tOr("pet.space.read_failed", undefined, "The pet position file couldn't be read. The original is intact, and changes can't be saved. Check data folder permissions and restart.");
      }
      if (previousSpace == null) return readLegacySpace();
      space = previousSpace;
    }
    return null;
  }
  function save(to, forced) {
    try {
      if (held) throw new Error("write-held");
      io.writeAtomic(roleFile, JSON.stringify({ version: 1, space: to }));
      return null;
    } catch {
      const failure = held || "write-failed";
      if (!forced) notifySaveFailure(failure, false);
      return failure;
    }
  }
  function notifySaveFailure(failure, forced) {
    const nextStep = failure === "too-large"
      ? tooLarge()
      : failure === "future-version"
      ? tOr("pet.space.upgrade_retry", undefined, "Update {app} and try again.")
      : (failure === "read-error" || failure === "backup-failed")
        ? tOr("pet.space.permissions_restart", undefined, "Check data folder permissions and restart.")
        : tOr("pet.space.permissions_retry", undefined, "Check data folder permissions and try again.");
    const outcome = forced
      ? tOr("pet.space.forced_unsaved", undefined, "The pet moved according to display settings. This position wasn't saved. On restart, display settings will determine its position.")
      : tOr("pet.space.unsaved", undefined, "The position wasn't saved. The pet stayed where it was.");
    notify(tOr("pet.space.save_notice", { outcome, nextStep }, "{outcome} {nextStep}"));
  }
  function publish(before, why, ownershipChanged = true) {
    if (ownershipChanged) epoch++;
    reason = why;
    for (const listener of listeners) {
      try { listener({ before, after: snapshot(), reason }); } catch { /* committed state remains valid */ }
    }
  }
  function set(to, { reason: why = "tray" } = {}) {
    if (travel) return { ok: false, reason: "moving" };
    if (!validSpace(to)) return { ok: false, reason: "invalid-space" };
    if (!allowed[to]) return { ok: false, reason: !context.packId ? "missing-pack"
      : to === "wallpaper" && !context.hasWallpaper ? "missing-wallpaper" : "disabled" };
    if (!available(to)) return { ok: false, reason: "unavailable" };
    if (to === space) return { ok: true, changed: false };
    const failure = save(to, false);
    if (failure) return { ok: false, reason: failure };
    const before = snapshot(); space = to; publish(before, why);
    return { ok: true, changed: true };
  }
  function begin(to, { reason: why = "tray" } = {}) {
    if (travel) return { ok: false, reason: "moving" };
    if (!validSpace(to) || !allowed[to] || !available(to) || to === space) return set(to, { reason: why });
    const failure = save(to, false);
    if (failure) return { ok: false, reason: failure };
    const before = snapshot();
    travel = { id: ++travelId, from: space, to, phase: "exit", startedAt: Date.now(), reason: why };
    publish(before, why, false);
    return { ok: true, changed: true, travel: { ...travel } };
  }
  function arrive(id, { animate = true } = {}) {
    if (!travel || travel.id !== id) return false;
    const before = snapshot(), why = travel.reason;
    if (travel.phase === "exit") {
      space = travel.to;
      travel = animate ? { ...travel, phase: "enter" } : null;
      publish(before, why);
    } else {
      travel = null;
      publish(before, why, false);
    }
    return true;
  }
  function cancel(id) {
    if (!travel || travel.id !== id || travel.phase !== "exit") return false;
    const before = snapshot();
    const failure = save(space, true);
    travel = null;
    publish(before, "interrupted", false);
    if (failure) notifySaveFailure(failure, true);
    return true;
  }
  function reconcile(input = {}) {
    const before = snapshot(), previous = context;
    context = { ...context, ...input, settings: { ...context.settings, ...input.settings } };
    context.packId = isSafeRoleId(context.packId) ? context.packId : null;
    const roleChanged = (previous.packId ?? null) !== context.packId;
    let recovery = null;
    if (roleChanged) {
      const previousSpace = previous.packId ? (travel?.to ?? space) : null;
      travel = null;
      recovery = load(context.packId, previousSpace);
    }
    const current = space, destination = travel?.to;
    const settings = context.settings || {};
    allowed = { desktop: Boolean(context.packId) && !settings.hidden,
      wallpaper: Boolean(context.packId && context.hasWallpaper && settings.wallpaperEnabled) };
    const resourceChanged = roleChanged || previous.resourceVersion !== context.resourceVersion;
    const geometryChanged = ["petScale", "wallpaperDisplayId"].some(key => previous.settings?.[key] !== settings[key]);
    if (resourceChanged || previous.settings?.wallpaperDisplayId !== settings.wallpaperDisplayId ||
        !allowed.wallpaper || available("wallpaper")) context.failedWallpaperRole = null;
    const recoverDesktop = context.failedWallpaperRole === context.packId && allowed.desktop && available("desktop");
    if (recoverDesktop) {
      travel = null;
      space = "desktop";
    } else if (travel && (resourceChanged || geometryChanged || !allowed[travel.from] || !allowed[travel.to])) {
      const next = allowed[travel.to] ? travel.to : travel.from;
      travel = null;
      space = next;
    }
    const other = space === "desktop" ? "wallpaper" : "desktop";
    const target = !allowed[space] && allowed[other] ? other : space;
    const persisted = travel ? current : destination ?? current;
    const failure = target === persisted ? null : save(target, true);
    space = target;
    const ownershipChanged = space !== before.space || snapshot().activeSurface !== before.activeSurface ||
      resourceChanged;
    // Host loss/recovery refreshes visibility without changing body ownership.
    const changed = ownershipChanged || Boolean(before.travel) !== Boolean(travel) || allowed.desktop !== before.allowed.desktop || allowed.wallpaper !== before.allowed.wallpaper ||
      available("desktop") !== before.available.desktop || available("wallpaper") !== before.available.wallpaper;
    if (changed) publish(before, input.reason || "reconcile", ownershipChanged);
    if (recovery) notify(space === "wallpaper"
      ? tOr("pet.space.recovery_wallpaper", { notice: recovery }, "{notice} The pet is on the wallpaper as set in display settings.")
      : recovery);
    if (failure && (!recovery || failure === "write-failed")) notifySaveFailure(failure, true);
    return { ok: !failure, changed, ...(failure ? { reason: failure } : {}) };
  }
  reconcile(initial);
  return { get: () => space, snapshot, set, begin, arrive, cancel, reconcile,
    onChanged(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
}
// PR2 supplies a queued, non-expiring system-dialog notifier.
// Requiring this module has no IO and installs nothing in boot.
function start(options) {
  if (!active) {
    if (typeof options?.notify !== "function") throw new TypeError("pet-space requires a system notifier");
    active = createPetSpace({ ...options, file: path.join(require("electron").app.getPath("userData"), "pet-space.json") });
  }
  return active;
}
module.exports = { createPetSpace, start, getActive: () => active };
