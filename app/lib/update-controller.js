"use strict";
const fs = require("node:fs"), path = require("node:path"), semver = require("semver");
const durable = require("./durable-json");
const { t } = require("./i18n");
const { localizedMessage, UpdateError } = require("./update-message");

// manualUpdate: the portable build. It checks the same catalog but never downloads or
// installs; the settings page links the release page instead (latestPageUrl / pageFor),
// only for a version that can read the current data and whose release has the generic zip.
function createUpdateController({ currentVersion, installSupported, manualUpdate = false, unsupportedReason, unsupportedReasonKey, userData, catalog, makeUpdater,
  readSchema, backupCount = () => 0, beforeInstall, portable, onChange = () => {} }) {
  // Beta clients can move forward. Stable clients only offer stable history;
  // leave the launcher's previous copy intact for automatic startup recovery.
  const stable = semver.gte(currentVersion, "1.0.0");
  const visible = version => !stable || (semver.valid(version) && semver.gte(version, "1.0.0"));
  const loadReleases = async () => (await catalog(visible)).filter(row => visible(row.version));
  let revision = 0, releases = [], updater = null, target = null, busy = false;
  let ignoredVersion = null, candidate = null;
  let recovery = { message: "" };
  const prefs = path.join(userData, "update-preferences.json");
  if (durable.isWriteHeld(prefs)) throw new Error(t("updates.controller.prefs_held"));
  if (fs.existsSync(prefs)) {
    let bytes;
    try { bytes = fs.readFileSync(prefs); }
    catch (cause) { throw new Error(t("updates.controller.prefs_unreadable"), { cause }); }
    try {
      const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
          (parsed.ignoredVersion != null && (typeof parsed.ignoredVersion !== "string" || !semver.valid(parsed.ignoredVersion)))) throw new Error("invalid preferences");
      ignoredVersion = parsed.ignoredVersion && visible(parsed.ignoredVersion) ? parsed.ignoredVersion : null;
    } catch {
      let backup;
      try { backup = durable.quarantine(prefs); }
      catch (cause) { throw new Error(t("updates.controller.prefs_unbacked"), { cause }); }
      recovery = localizedMessage("updates.controller.prefs_recovered", { backup });
      require("./settings").reportDataRecovery(recovery.message);
    }
  }
  if (manualUpdate) installSupported = false;
  const unsupported = installSupported ? "" : unsupportedReasonKey || (!unsupportedReason && "updates.controller.source_mode");
  let state = { ...(portable && { versionedPortable: true, autoDownload: portable.getAutoDownload() }), phase: "idle", currentVersion, installSupported, manualUpdate, ignoredVersion, backupCount: backupCount(), latestPageUrl: null,
    unsupportedReasonKey: unsupported || undefined,
    latestVersion: null, latestCanInstall: false, targetVersion: null, progress: null, ...recovery };
  const snapshot = () => {
    const view = { ...state, revision, progress: state.progress && { ...state.progress },
      unsupportedReason: unsupported ? t(unsupported) : installSupported ? "" : unsupportedReason || "" };
    if (state.messageI18n) view.message = t(state.messageI18n.key, state.messageI18n.params);
    if (!portable) return view;
    const { pending, pendingKind, previous } = portable.readState();
    view.previous = visible(previous) ? previous : null;
    view.pendingKind = pendingKind;
    if (pending && ["idle", "downloaded"].includes(view.phase)) {
      view.phase = "downloaded";
      view.targetVersion = pending;
      Object.assign(view, localizedMessage(pendingKind === "manual" ? "updates.portable.rollback_ready" : "updates.portable.ready"));
    }
    return view;
  };
  const userError = error => error instanceof UpdateError || /[\u4e00-\u9fff]/.test(error.message || "")
    ? error : new UpdateError("updates.controller.failed", undefined, { cause: error });
  const errorMessage = error => ({ message: error.message, messageI18n: error.messageI18n });
  // state.message is the status line of the current phase and stays until the phase changes.
  // A notice is the result of one action (a page that would not open, backups deleted): it
  // goes out with this one snapshot and is never stored, so the next snapshot (a retry that
  // works, the settings page reopened) shows the phase's own line again. That snapshot has
  // the same revision, which the page accepts.
  function publish(patch, notice) {
    if (Object.hasOwn(patch, "message") && !patch.messageI18n) state.messageI18n = undefined;
    state = { ...state, ...patch }; revision++;
    const shown = snapshot();
    if (notice) Object.assign(shown, typeof notice === "string" ? { message: notice, messageI18n: undefined } : notice);
    onChange(shown); return shown;
  }
  function setIgnored(version) {
    try { durable.writeAtomic(prefs, JSON.stringify({ ignoredVersion: version })); }
    catch { throw new Error(t("updates.controller.ignore_save_failed")); }
    ignoredVersion = version;
    return publish({ ignoredVersion });
  }
  function rows() {
    const schema = readSchema(userData);
    return releases.map(r => {
      const compatible = r.minSchema <= schema && schema <= r.maxSchema;
      const direction = semver.eq(r.version, currentVersion) ? "current" : semver.gt(r.version, currentVersion) ? "upgrade" : "downgrade";
      const reasonKey = !compatible ? "updates.controller.incompatible"
        : !installSupported ? unsupported : direction === "current" ? "updates.controller.current" : "";
      return { ...r, compatible, direction, canInstall: !portable && installSupported && compatible && direction !== "current",
        reason: reasonKey ? t(reasonKey) : !installSupported ? unsupportedReason || "" : "", reasonKey: reasonKey || undefined };
    });
  }
  const portablePage = row => (row && row.compatible && row.portableZip ? row.pageUrl || null : null);
  // Portable: why a newer version gets no download link, in place of the installer wording.
  function portableNews(row) {
    if (!row.compatible) return localizedMessage("updates.portable_incompatible", { version: row.version });
    // With a download link the page shows its own status line (updates.portable_available).
    return row.portableZip ? { message: "" } : localizedMessage("updates.portable_no_zip", { version: row.version });
  }
  function ensureIdle() { if (busy || snapshot().phase === "downloaded") throw new Error(t("updates.controller.busy")); }
  function unavailablePortable(status, version = null, pageUrl = null) {
    candidate = null;
    return publish({ phase: "not-available", latestVersion: version, latestCanInstall: false,
      latestPageUrl: pageUrl, targetVersion: null, progress: null, raisesSchema: false,
      downloadBytes: null, releaseNotes: null, ...status });
  }
  async function check() {
    if (portable && snapshot().phase === "downloaded") return snapshot();
    ensureIdle(); busy = true; publish({ phase: "checking", ...localizedMessage("updates.controller.checking") });
    try {
      if (portable) {
        candidate = null;
        const found = await portable.check();
        if (found.kind === "available") {
          candidate = found;
          return publish({ phase: "available", latestVersion: found.manifest.version,
            latestCanInstall: true, latestPageUrl: null, raisesSchema: found.manifest.raisesSchema,
            releaseNotes: found.manifest.notes,
            downloadBytes: await portable.estimatedBytes(found), ...localizedMessage("updates.portable.found") });
        }
        const status = localizedMessage(found.reasonKey || (found.kind === "incompatible"
          ? "updates.portable.schema_incompatible" : "updates.portable.no_update"));
        return unavailablePortable(status, found.version || null, found.pageUrl || null);
      }
      releases = await loadReleases();
      const latest = releases[0], newer = Boolean(latest && semver.gt(latest.version, currentVersion)), top = rows()[0];
      return publish({ phase: newer ? "available" : "not-available", latestPageUrl: newer && manualUpdate ? portablePage(top) : null,
        latestVersion: latest?.version || null, latestCanInstall: top?.canInstall || false,
        ...(newer && manualUpdate ? portableNews(top) : newer
          ? localizedMessage(top?.compatible ? "updates.controller.found" : "updates.controller.found_incompatible", { version: latest.version })
          : localizedMessage(latest ? "updates.phase.not_available" : "updates.status.empty_catalog")) });
    } catch (error) {
      if (portable) {
        portable.report(error);
        const latestPageUrl = error.code === "PORTABLE_MANIFEST_UNAVAILABLE" ? portable.releasesPage : null;
        return publish({ phase: "error", latestVersion: null, latestCanInstall: false, latestPageUrl,
          downloadBytes: null, releaseNotes: null, ...localizedMessage("updates.portable.check_failed") });
      }
      const shown = userError(error);
      publish({ phase: "error", ...errorMessage(shown) });
      throw shown;
    }
    finally { busy = false; }
  }
  async function versions() {
    if (portable && !releases.length) releases = await loadReleases();
    else if (!releases.length && !busy) await check();
    return rows();
  }
  async function download(version) {
    ensureIdle();
    if (portable) return downloadPortable(version);
    const selected = rows().find(r => r.version === version);
    if (!selected?.canInstall) {
      const error = selected?.reason && !selected.reasonKey ? new Error(selected.reason)
        : new UpdateError(selected?.reasonKey || "updates.controller.not_installable");
      publish({ phase: "error", ...errorMessage(error) }); throw error;
    }
    busy = true; target = selected;
    publish({ phase: "downloading", targetVersion: version, progress: null, ...localizedMessage("updates.phase.downloading") });
    try {
      updater = makeUpdater(selected.baseUrl);
      updater.autoDownload = false; updater.autoInstallOnAppQuit = false;
      updater.allowDowngrade = selected.direction === "downgrade";
      updater.allowPrerelease = false; updater.disableDifferentialDownload = true;
      updater.on("error", () => {}); // Rejections are presented once by this controller.
      updater.on("download-progress", p => publish({ progress: {
        percent: p.percent, transferred: p.transferred, total: p.total, bytesPerSecond: p.bytesPerSecond } }));
      const info = await updater.checkForUpdates();
      if (info?.updateInfo?.version !== version) throw new UpdateError("updates.controller.target_changed");
      if (info.updateInfo.files?.some(file => {
        const candidate = new URL(file.url, selected.baseUrl);
        return candidate.href !== new URL(encodeURIComponent(selected.installer), selected.baseUrl).href;
      })) throw new UpdateError("updates.controller.target_mismatch");
      const files = await updater.downloadUpdate();
      if (!Array.isArray(files) || !files.length) throw new UpdateError("updates.controller.download_incomplete");
      return publish({ phase: "downloaded", progress: { percent: 100 }, ...localizedMessage("updates.controller.downloaded") });
    } catch (error) { const shown = userError(error); updater = null; target = null; publish({ phase: "error", ...errorMessage(shown) }); throw shown; }
    finally { busy = false; }
  }
  async function downloadPortable(version) {
    if (!candidate || candidate.manifest.version !== version) throw new Error(t("updates.portable.stale"));
    const selection = candidate;
    busy = true;
    publish({ phase: "downloading", targetVersion: version, progress: null, ...localizedMessage("updates.portable.downloading") });
    try {
      await portable.download(selection, progress => {
        if (progress.verifying) publish({ phase: "verifying", ...localizedMessage("updates.portable.verifying") });
        else publish({ progress });
      });
      return publish({ phase: "downloaded", progress: { percent: 100 }, backupCount: backupCount(), ...localizedMessage("updates.portable.ready") });
    } catch (error) {
      const canceled = error.name === "AbortError";
      if (!canceled) portable.report(error);
      const status = localizedMessage(canceled ? "updates.portable.canceled" :
        error.code === "MOCHI_DELTA_INVALID" ? "independent.full_update" :
        error.code === "UPDATE_SOURCE_CHANGED" ? "updates.data.backup_verify_failed" : error.code === "PORTABLE_UPDATE_DISK_SPACE"
        ? "updates.portable.disk_space" : error.code === "PORTABLE_UPDATE_BACKUP" ? "updates.portable.backup_failed" :
          portable.independent ? "independent.download_retry" : "updates.portable.download_failed");
      const result = !canceled && error.code === "MOCHI_DELTA_INVALID"
        ? unavailablePortable(status)
        : publish({ phase: "available", targetVersion: null, progress: null, ...status,
          latestPageUrl: portable.releasePage(version) });
      if (!canceled) throw new Error(status.message, { cause: error });
      return result;
    } finally { busy = false; }
  }
  async function install() {
    if (busy || state.phase !== "downloaded" || !updater || !target) throw new Error(t("updates.controller.download_first"));
    const selected = rows().find(r => r.version === target.version);
    if (!selected?.canInstall) throw new Error(t("updates.controller.data_changed"));
    busy = true; publish({ phase: "installing", ...localizedMessage("updates.controller.verifying_backup") });
    try {
      await beforeInstall(target);
      publish({ backupCount: backupCount(), ...localizedMessage("updates.controller.starting_installer") });
      updater.quitAndInstall(true, true);
      return snapshot();
    } catch (error) { busy = false; publish({ phase: "downloaded", ...errorMessage(error) }); throw error; }
  }
  const pageFor = version => portable && version === state.latestVersion ? state.latestPageUrl
    : manualUpdate ? portablePage(rows().find(r => r.version === version)) : null;
  return { snapshot, check, versions, download, install, pageFor,
    ignore: version => {
      if (portable ? version !== state.latestVersion || !semver.valid(version) : !releases.some(r => r.version === version)) {
        throw new Error(t("updates.controller.target_expired"));
      }
      return setIgnored(version);
    },
    setAutoDownload: value => {
      if (!portable || typeof value !== "boolean") throw new TypeError("Invalid portable download preference");
      return publish({ autoDownload: portable.setAutoDownload(value) });
    },
    notify: notice => publish({}, notice),
    resetIgnored: () => setIgnored(null), refreshBackups: notice => publish({ backupCount: backupCount() }, notice) };
}
module.exports = { createUpdateController };
