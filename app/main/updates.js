"use strict";
const fs = require("node:fs"), path = require("node:path");
const { app, ipcMain, dialog, net, shell } = require("electron");
const data = require("../lib/update-data");
const { checkPortableUpdate } = require("../lib/portable-update-check");
const { fetchPortableAsset } = require("./portable-update-fetch");
const { createPortableDownloadService } = require("../lib/portable-download-service");
const { createPortableStateStore } = require("../lib/portable-state-store");
const { launcherPath } = require("./portable-startup");
const { createUpdateController } = require("../lib/update-controller");
const { createReleaseCatalog, RELEASES } = require("../lib/update-catalog");
const { PRODUCT_NAME } = require("../lib/brand");
const { product } = require("../lib/independent");
const { isPortable, layoutFor, PORTABLE_LAYOUT_VERSIONED } = require("../lib/data-layout");
const { releasePage } = require("./update-data-gate");
const { t, getLanguage } = require("../lib/i18n");
const { localizedMessage, UpdateError } = require("../lib/update-message");
const selectReleaseNotes = require("../lib/release-notes");
const { enumerateMemoryCopies } = require("../lib/memory");
const { scheduleBackupFiles } = require("../lib/schedule-store");
const versioned = isPortable() && require("../package.json").portableLayout === PORTABLE_LAYOUT_VERSIONED;
let controller = null, prompting = false, pendingPrompt = null;
let shuttingDown = false;
let portable = null, switching = false, deleting = false, quitAfterDelete = false;
let store;
function portableStore() {
  return store ??= createPortableStateStore({ exePath: app.getPath("exe") });
}

async function backupForInstall(signal) {
  // Download preparation still allows normal writes. Final activation has stopped writers.
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await data.createInstallBackup({ userData: app.getPath("userData"), appVersion: app.getVersion() });
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause.code === "UPDATE_SOURCE_CHANGED") {
        if (signal && attempt < 2) continue;
        throw cause;
      }
      if (!versioned) throw cause;
      throw Object.assign(new Error(t("updates.portable.backup_failed"), { cause }), { code: "PORTABLE_UPDATE_BACKUP" });
    }
  }
}

async function stopForInstall() {
  const { state, allPacks } = stateApi();
  const ctl = require("./autonomy").getActiveController();
  state.updatePreparing = true;
  ctl?.gate?.setBusy?.("update", true);
  require("./ipc").invalidateChat("update-install");
  for (const pack of allPacks()) require("../lib/agent").clearSession(pack.id);
  require("./voice").cancelVoice(state.voiceSession);
  ctl?.scheduler.stop();
  ctl?.context.invalidate();
  const waitForBackup = event => event.preventDefault();
  // Portable also guards editor flush and rollback registration in bindPortableQuit.
  if (!versioned) app.on("before-quit", waitForBackup);
  try { await backupForInstall(); }
  finally { if (!versioned) app.removeListener("before-quit", waitForBackup); }
}

function resumeAfterInstallFailure() {
  stateApi().state.updatePreparing = false;
  const ctl = require("./autonomy").getActiveController();
  ctl?.gate?.setBusy?.("update", false);
  require("./workspace").releaseEditors();
  ctl?.scheduler.start();
}

function reportPortable(error) {
  require("../lib/error-log").report("portable-update", error, { level: "warn" });
}

async function activatePortable({ restart, rollback, expected, normalQuit = false }) {
  if (shuttingDown || switching || deleting) return { canceled: true };
  switching = true;
  try {
    if (rollback || (normalQuit && portable?.isDownloading())) await portable.cancel();
    if (!normalQuit) {
      const before = portableStore().read();
      if (!expected || (rollback ? before.previous : before.pending) !== expected) {
        throw new Error(t("updates.portable.stale"));
      }
    }
    const flush = require("./workspace").flushEditors();
    // Quitting is the user's command (rule 80): an editor that cannot save does not keep the app open.
    // An explicit install or rollback still stops, so the user can fix the editor first.
    if (normalQuit) await flush.catch(error => reportPortable(error));
    else await flush;
    if (!normalQuit) controller?.notify({ phase: "installing", ...localizedMessage("updates.controller.verifying_backup") });
    await stopForInstall();
    if (rollback) {
      const result = await portable.store.update(state => state.previous === expected ? { row: "P4" } : null);
      if (result.pendingKind !== "manual" || result.pending !== expected) throw new Error(t("updates.portable.stale"));
    } else if (!normalQuit && portableStore().read().pending !== expected) {
      throw new Error(t("updates.portable.stale"));
    }
    if (restart) app.relaunch({ execPath: launcherPath(layoutFor(app)), args: ["--apply-pending", ...process.argv.slice(1).filter(arg =>
      !arg.startsWith("--update-") && !["--quit", "--previous", "--apply-pending"].includes(arg))] });
    // Only this quit may pass the guard while writers remain suspended.
    switching = false;
    app.quit();
    return normalQuit ? undefined : controller?.snapshot();
  } catch (error) {
    reportPortable(error);
    resumeAfterInstallFailure();
    const notice = localizedMessage(error.code === "UPDATE_SOURCE_CHANGED" ? "updates.data.backup_verify_failed" :
      error.code === "PORTABLE_UPDATE_BACKUP" ? "updates.portable.backup_failed" : "updates.portable.switch_failed");
    const win = stateApi().state.settingsWindow;
    if (normalQuit || !win || win.isDestroyed() || win.isVisible?.() === false) {
      void dialog.showMessageBox({ type: "warning", title: PRODUCT_NAME, message: notice.message });
      if (normalQuit) return;
    }
    controller?.notify(notice);
    throw new Error(notice.message, { cause: error });
  } finally {
    switching = false;
  }
}

function bindPortableQuit() {
  app.on("before-quit", event => {
    if (shuttingDown) return; // Final quit after playback cache cleanup.
    if (deleting) return; // The deletion guard will replay this request.
    if (switching) { event.preventDefault(); return; }
    if (stateApi().state.updatePreparing) return;
    let pending;
    try { pending = portableStore().read().pending; }
    catch (error) { reportPortable(error); }
    // If state cannot be read, save a backup before letting the launcher recover it.
    if (pending === null && !portable?.isDownloading()) return;
    event.preventDefault();
    void activatePortable({ normalQuit: true });
  });
}
function backupCount() {
  const userData = app.getPath("userData");
  const root = data.backupRoot(userData);
  return fs.existsSync(root) ? fs.readdirSync(root).filter(name => /-schema\d+-/.test(name)).length : 0;
}
function stateApi() { return require("./state"); }
function settingsOwner(event) {
  const win = stateApi().state.settingsWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents ||
      !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame) throw new Error(t("updates.dialog.sender"));
  if (stateApi().state.updatePreparing) throw new Error(t("updates.dialog.preparing"));
  return require("./workspace").nativeWindowFor(win);
}
async function fetchWithElectron(url, options) {
  await app.whenReady();
  return net.fetch(url, options);
}

const connected = Boolean(product && versioned && require("../lib/update-sources").MOCHI_SOURCE);
const publicStatus = status => product && status ? { ...status, independent: true, localOnly: !connected } : status;
const onlineActions = new Set(["update-check", "update-download", "update-auto-download",
  "update-install", "update-ignore-available", "update-reset-ignored", "update-cancel-download"]);

function ready() {
  if (controller) return controller;
  const manualUpdate = isPortable() && !versioned;
  if (versioned) {
    const exePath = app.getPath("exe");
    const store = portableStore();
    const readSchema = () => data.readSchema(app.getPath("userData"));
    const downloads = createPortableDownloadService({
      exePath, store, io: require("original-fs"), request: options => net.request(options), readSchema,
      beforeReady: backupForInstall,
    });
    portable = {
      ...downloads, store, readState: store.read, independent: !!product,
      download(candidate, progress) {
        if (switching) throw new Error(t("updates.portable.stale"));
        return downloads.download(candidate, progress);
      },
      check: () => checkPortableUpdate({ store, fetchImpl: fetchPortableAsset, readSchema }),
      report: reportPortable,
      releasesPage: product ? null : RELEASES,
      releasePage: version => product ? null : `${RELEASES}/tag/v${encodeURIComponent(version)}`,
      getAutoDownload: () => stateApi().readSettings().portableAutoDownload === true,
      setAutoDownload: enabled => stateApi().saveSettings({ portableAutoDownload: enabled }).portableAutoDownload,
    };
    void downloads.cleanTemporary();
  }
  controller = createUpdateController({
    currentVersion: app.getVersion(), installSupported: app.isPackaged && !manualUpdate,
    manualUpdate, unsupportedReasonKey: manualUpdate ? "updates.portable_reason" : undefined,
    userData: app.getPath("userData"), catalog: product ? async () => [] : createReleaseCatalog({ fetchImpl: fetchWithElectron }),
    makeUpdater: baseUrl => require("./update-nsis").createNsisUpdater(baseUrl),
    readSchema: data.readSchema, backupCount, portable, beforeInstall: stopForInstall,
    onChange(status) {
      const win = stateApi().state.settingsWindow;
      if (win && !win.isDestroyed()) win.webContents.send("update-status-changed", publicStatus(status));
    },
  });
  return controller;
}
async function confirmDelete(parent, roleId) {
  const userData = app.getPath("userData");
  const roleBackups = () => {
    if (!roleId) return { files: [], directories: [] };
    const { files, directories } = enumerateMemoryCopies(userData, roleId);
    return { files: [...files, ...scheduleBackupFiles(userData, roleId)], directories };
  };
  const { files, directories } = roleBackups();
  if (!backupCount() && !files.length && !directories.length) return { canceled: true };
  const result = await dialog.showMessageBox(parent, {
    type: "warning", title: t("updates.dialog.delete_title"),
    message: t("updates.dialog.delete_detail"),
    detail: [data.backupRoot(userData), ...new Set(files.map(file => path.dirname(file))), ...directories].join("\n"),
    buttons: [t("updates.dialog.delete_cancel"), t("updates.dialog.delete_confirm")], defaultId: 0, cancelId: 0, noLink: true,
  });
  if (shuttingDown || result.response !== 1) return { canceled: true };
  if (stateApi().state.updatePreparing || switching || deleting || data.isBusy()) throw new UpdateError("updates.dialog.delete_busy");
  deleting = true;
  try { return await removeConfirmedBackups(userData, roleBackups, files, directories); }
  finally {
    deleting = false;
    if (quitAfterDelete) { quitAfterDelete = false; app.quit(); }
  }
}
async function removeConfirmedBackups(userData, roleBackups, files, directories) {
  const resultDelete = await data.deleteInBackground({ userData });
  // Recheck live role copies after the await. Never remove newly created paths.
  const remaining = roleBackups();
  for (const file of remaining.files) {
    if (!files.includes(file)) continue;
    try { fs.unlinkSync(file); }
    catch { resultDelete.failed.push(path.basename(file)); }
  }
  for (const directory of remaining.directories) {
    if (!directories.includes(directory)) continue;
    try { fs.rmSync(directory, { recursive: true }); }
    catch { resultDelete.failed.push(path.basename(directory)); }
  }
  return ready().refreshBackups(resultDelete.failed.length
    ? localizedMessage("updates.dialog.delete_failed", { count: resultDelete.failed.length, files: resultDelete.failed.join(t("common.list_separator")) })
    : localizedMessage("updates.dialog.delete_done"));
}
function registerIpc() {
  app.once("will-quit", () => { shuttingDown = true; pendingPrompt = null; });
  stateApi().state.updateService = { offerBackupDeletion };
  app.on("before-quit", event => {
    if (deleting) { event.preventDefault(); quitAfterDelete = true; }
  });
  if (versioned) bindPortableQuit();
  const handle = (channel, fn) => ipcMain.handle(channel, (event, ...args) => {
    const owner = settingsOwner(event);
    if (product && !(connected && onlineActions.has(channel)) && !["update-status", "update-rollback", "update-open-backups", "update-delete-backups"].includes(channel)) {
      throw new UpdateError("updates.controller.not_installable");
    }
    if (deleting && ["update-install", "update-rollback", "update-download"].includes(channel)) {
      throw new UpdateError("updates.dialog.delete_busy");
    }
    const result = fn(owner, ...args);
    return product ? Promise.resolve(result).then(publicStatus) : result;
  });
  handle("update-status", () => ready().snapshot());
  handle("update-check", () => checkForUpdates());
  handle("update-cancel-download", async () => {
    if (!versioned) return { canceled: true };
    await portable?.cancel();
    return ready().snapshot();
  });
  handle("update-auto-download", (_owner, enabled) => ready().setAutoDownload(enabled));
  handle("update-rollback", async owner => {
    if (!versioned) return { canceled: true };
    const expected = ready().snapshot().previous;
    if (!expected) return { canceled: true };
    const answer = await dialog.showMessageBox(owner, {
      type: "warning", title: t("updates.portable.rollback"), message: t("updates.portable.rollback_prompt", { version: expected }),
      detail: t("updates.portable.rollback_detail"), buttons: [t("updates.portable.later"), t("updates.portable.rollback")],
      defaultId: 0, cancelId: 0, noLink: true,
    });
    return answer.response === 1 ? activatePortable({ restart: true, rollback: true, expected }) : { canceled: true };
  });
  handle("update-versions", () => ready().versions());
  handle("update-reset-ignored", () => ready().resetIgnored());
  handle("update-ignore-available", (_owner, version) => {
    if (!versioned) return { canceled: true };
    return ready().ignore(version);
  });
  handle("update-download", async (owner, version) => {
    if (typeof version !== "string" || version.length > 64) throw new Error(t("updates.dialog.invalid_version"));
    if (versioned) {
      const current = ready().snapshot();
      if (current.phase !== "available" || !current.latestCanInstall || current.latestVersion !== version) {
        throw new Error(t("updates.portable.stale"));
      }
      if (current.raisesSchema) {
        const answer = await dialog.showMessageBox(owner, {
          type: "warning", title: t("updates.portable.schema_title"),
          message: t("updates.portable.schema_prompt"),
          buttons: [t("updates.portable.later"), t("settings.update.download")],
          defaultId: 0, cancelId: 0, noLink: true,
        });
        if (shuttingDown || answer.response !== 1) return { canceled: true };
      }
      return ready().download(version);
    }
    const row = (await ready().versions()).find(r => r.version === version);
    if (shuttingDown) return { canceled: true };
    if (!row?.canInstall) throw new Error(row?.reason || t("updates.controller.not_installable"));
    const answer = await dialog.showMessageBox(owner, { type: "question", title: t("updates.dialog.switch_title", { app: PRODUCT_NAME }),
      message: t("updates.dialog.switch_message", { version }), detail: t("updates.dialog.switch_detail"),
      buttons: [t("characters.cancel"), t("updates.dialog.switch_confirm")], defaultId: 0, cancelId: 0, noLink: true });
    return !shuttingDown && answer.response === 1 ? ready().download(version) : { canceled: true };
  });
  handle("update-install", async owner => {
    if (versioned) {
      const expected = ready().snapshot().targetVersion;
      if (!expected) return { canceled: true };
      const rollback = portable.readState().pendingKind === "manual";
      const action = t(rollback ? "updates.portable.restart_rollback" : "updates.portable.restart");
      const answer = await dialog.showMessageBox(owner, {
        type: "question", title: action, message: t("updates.portable.restart_prompt", { version: expected }),
        detail: t("updates.portable.restart_detail"), buttons: [t("updates.portable.later"), action],
        defaultId: 0, cancelId: 0, noLink: true,
      });
      return answer.response === 1 ? activatePortable({ restart: true, expected }) : { canceled: true };
    }
    const answer = await dialog.showMessageBox(owner, { type: "question", title: t("updates.dialog.install_title"),
      message: t("updates.dialog.install_message", { app: PRODUCT_NAME }),
      detail: t("updates.dialog.install_detail"),
      buttons: [t("updates.portable.later"), t("settings.update.install")], defaultId: 0, cancelId: 0, noLink: true });
    try {
      if (shuttingDown || answer.response !== 1) return { canceled: true };
      await require("./workspace").flushEditors();
      if (shuttingDown) return { canceled: true };
      return await ready().install();
    }
    catch (error) {
      resumeAfterInstallFailure();
      throw error;
    }
  });
  // Portable build: open the release page of a version the catalog listed. Only the
  // project's GitHub releases pages pass (AGENTS 45).
  // Every failure sends the same sentence as a one-off notice, so the page shows it instead
  // of its generic "not finished" line (AGENTS 56); the system's own reason only goes to the
  // log. A later success returns the plain snapshot, which puts the status line back.
  handle("update-open-release", async (_owner, ...args) => {
    const fail = () => {
      const notice = localizedMessage("updates.portable_open_failed");
      ready().notify(notice);
      throw new Error(notice.message);
    };
    let page;
    if (args.length === 0 && versioned) {
      const status = ready().snapshot();
      if (status.phase === "error" && status.latestVersion === null && status.latestPageUrl === RELEASES) page = RELEASES;
    } else {
      const [version] = args;
      if (args.length !== 1 || typeof version !== "string" || version.length > 64) fail();
      page = ready().pageFor(version);
    }
    const url = releasePage(page);
    if (!url) fail();
    try { await shell.openExternal(url); }
    catch (error) {
      require("../lib/error-log").report("updates", error, { level: "warn", context: { action: "open-release" } });
      fail();
    }
    return ready().snapshot();
  });
  handle("update-open-backups", async () => {
    const root = data.backupRoot(app.getPath("userData"));
    fs.mkdirSync(root, { recursive: true });
    const error = await shell.openPath(root);
    if (error) throw new Error(t("updates.dialog.backups_open_failed"));
    return ready().snapshot();
  });
  handle("update-delete-backups", owner => confirmDelete(owner));
}
async function showPending() {
  if (shuttingDown) return;
  const state = stateApi().state;
  const screenState = require("./wallpaper").getActive()?.snapshot();
  if (prompting || !pendingPrompt || state.hiddenByFullscreen || screenState?.fullscreen !== false || state.updatePreparing) return;
  const version = pendingPrompt; pendingPrompt = null; prompting = true;
  try {
    if (ready().snapshot().ignoredVersion === version) return;
    const row = versioned ? null : (await ready().versions()).find(r => r.version === version);
    if (shuttingDown) return;
    const answer = await dialog.showMessageBox({ type: "info", title: t("updates.dialog.release_title", { app: PRODUCT_NAME }),
      message: t("updates.dialog.release_message", { app: PRODUCT_NAME, version }), detail: selectReleaseNotes(ready().snapshot().releaseNotes || row?.notes, getLanguage()) || t("updates.dialog.release_notes_hint"),
      buttons: [t("updates.portable.later"), t("updates.dialog.release_settings")], defaultId: 1, cancelId: 0, noLink: true,
      checkboxLabel: t("updates.dialog.ignore_label"), checkboxChecked: false });
    if (shuttingDown) return;
    if (answer.checkboxChecked) ready().ignore(version);
    if (answer.response === 1) require("./windows").openSettingsWindow();
  } catch (error) { console.warn("update reminder", error.message); }
  finally { prompting = false; }
}
function offerBackupDeletion(roleId) {
  setImmediate(() => {
    const page = stateApi().state.settingsWindow;
    const owner = page && !page.isDestroyed() && require("./workspace").nativeWindowFor(page);
    if (owner && !owner.isDestroyed()) void confirmDelete(owner, roleId).catch(error => {
      ready().refreshBackups(error.messageI18n ? localizedMessage(error.messageI18n.key, error.messageI18n.params) : error.message);
    });
  });
}
async function checkForUpdates() {
  const ctl = ready();
  const status = await ctl.check();
  if (shuttingDown) return status;
  if (versioned && status.phase === "available" && status.autoDownload && !status.raisesSchema &&
      status.ignoredVersion !== status.latestVersion) return ctl.download(status.latestVersion);
  return status;
}

function showPortableLauncherResult(argv = process.argv) {
  if (!versioned || !Array.isArray(argv)) return;
  const rollback = argv.find(arg => /^--update-rolled-back=\d+\.\d+\.\d+$/.test(arg));
  const notices = {
    "--update-apply-deferred": "updates.portable.apply_deferred",
    "--update-no-previous": "updates.portable.no_previous",
    "--update-pending-invalid": "updates.portable.pending_invalid",
  };
  const argument = argv.find(arg => Object.hasOwn(notices, arg));
  const key = rollback ? "updates.portable.rolled_back" : notices[argument];
  if (key) void dialog.showMessageBox({ type: "warning", title: PRODUCT_NAME,
    message: t(key, { version: rollback?.split("=")[1] }) });
}

function start() {
  if (versioned) showPortableLauncherResult();
  if (product && !connected) return;
  const timer = setTimeout(async () => {
    try {
      const status = await checkForUpdates();
      if (!shuttingDown && status.phase === "available" && status.ignoredVersion !== status.latestVersion) {
        pendingPrompt = status.latestVersion; await showPending();
      }
    } catch (error) { console.warn("update check", error.message); }
  }, 0);
  const poll = setInterval(showPending, 2000);
  app.once("will-quit", () => { clearTimeout(timer); clearInterval(poll); });
}
module.exports = { registerIpc, start, confirmDelete, ready, showPortableLauncherResult, RELEASES };
