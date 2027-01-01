const { app, screen, session, globalShortcut, dialog, BrowserWindow, powerMonitor } = require("electron");
const stt = require("../lib/stt");
const { modelAvailability } = require("../lib/model-availability");
const hotkeys = require("../lib/hotkeys");
const { PRODUCT_NAME } = require("../lib/brand");
const { product } = require("../lib/independent");
const { t } = require("../lib/i18n");
const { layoutFor } = require("../lib/data-layout");
const { state, userData, loadSettings, saveSettings, allPacks } = require("./state");
const { registerIpc } = require("./ipc");
const host = require("./pet-host");

const { summary: privacySummary } = require("../lib/privacy-notice");

function isAppContents(contents) {
  if (!contents || contents.isDestroyed()) return false;
  if (require("./workspace").isWorkspaceContents(contents)) return true;
  const win = BrowserWindow.fromWebContents(contents);
  return Boolean(win && !win.isDestroyed());
}

function activate() {
  const win = host.petHost(state);
  if (!win) return;
  if (!win.isVisible()) host.showPet({ activate: true, state });
  if (win.isVisible() && !host.isStageHost(state)) win.focus();
}

// Portable build: keep a copy of the bundled customer character in the data folder before
// anything lists packs. A failed copy is logged and shown once; the bundled copy still works.
function preparePacks({ portable }) {
  const { packDirs, cacheDir } = require("./state");
  const roots = packDirs();
  if (product) require("./fixed-role").archive(roots[0]);
  return require("../lib/packs").prepareStartupPacks(roots, cacheDir(), !product && portable);
}

function start({ lockAcquired = false, layout = layoutFor(app), versioned = false, seed } = {}) {
  let autonomyCtl = null;
  let shuttingDown = false;
  if (layout.error) throw layout.error;
  app.setPath("userData", layout.userData);
  const gotLock = lockAcquired || app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  // After the data gate and the userData path: every later error lands in one log.
  require("./error-log-host").install();
  const behaviorDiagnostics = require("./behavior-diagnostics");
  behaviorDiagnostics.configure(layout.userData);
  if (seed) require("../lib/pack-seed").reportSeedFailures(seed, {
    dir: require("./state").importedDir(), log: require("../lib/error-log"),
    notify: text => require("../lib/settings").reportDataRecovery(text), t });
  registerIpc();
  require("./updates").registerIpc();

  app.whenReady().then(async () => {
    if (shuttingDown) return;
    // Electron 44 on Windows accumulates Spelling/Dictionaries registry handles
    // after opening a window. Disable its dictionary provider before first use.
    if (process.platform === "win32") session.defaultSession.setSpellCheckerLanguages([]);
    const portable = versioned ? require("./portable-startup").createPortableStartup({ app, layout }) : null;
    const windows = require("./windows");
    const tray = require("./tray");

    require("../lib/paths").ensureDir(userData());
    require("./locale").init();
    require("./appearance").init();
    require("../lib/diary-store").resumePendingRevokes(userData());
    // Before any window resolves the role, so every surface starts on the same one.
    if (!product) require("./missing-role").reconcileAtBoot();
    const { allowAppAudio } = require("./media-permission");
    const appDir = require("../lib/paths").appDir();
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(
        allowAppAudio({
          permission,
          requestingUrl: details?.requestingUrl,
          mediaTypes: details?.mediaTypes,
          appDir,
          isAppWindow: isAppContents(wc),
        })
      );
    });
    session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      return allowAppAudio({
        permission,
        requestingUrl: details?.requestingUrl || requestingOrigin,
        mediaType: details?.mediaType,
        appDir,
        isAppWindow: isAppContents(wc),
      });
    });
    // Recovery notices belong to the system dialog sink, independent of pet visibility.
    let privacyDone = false;
    const runtime = require("./pet-space-runtime").startFromBoot({ canShowNotice: () => privacyDone });
    const stage = require("./stage-window");
    stage.createStageWindow({ watchContents: portable?.watch });
    runtime.hostChanged("pet");
    windows.prewarmPetMenuWindow();
    const petContents = (state.petWindow || state.stageWindow)?.webContents;
    const markPetReady = () => {
      if (!shuttingDown && privacyDone) runtime.publishNotices();
    };
    if (petContents && typeof petContents.isLoading === "function" && petContents.isLoading() === false) {
      markPetReady();
    } else if (petContents && typeof petContents.once === "function") {
      petContents.once("did-finish-load", markPetReady);
    }
    try {
      tray.buildTray();
    } catch (err) {
      console.warn("tray failed", err);
    }
    stt.warmup();

    const ok = tray.registerHotkeys();
    if (ok.voice === false) console.warn("voice hotkey not bound");
    if (ok.hide === false) console.warn("hide hotkey not bound");
    tray.rebuildTrayMenu();

    const s0 = loadSettings();
    if (s0.hidden) host.hidePet(state);
    tray.applyAlwaysOnTop(s0.alwaysOnTop);

    if (!s0.privacyAccepted) {
      const { response } = await dialog.showMessageBox({
        type: "info",
        title: t("privacy.dialog.title"),
        message: t("privacy.dialog.message", { app: product ? t("app.name") : PRODUCT_NAME }),
        detail: privacySummary(),
        buttons: [t("common.ok"), t("privacy.first_run.more")],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (shuttingDown) return;
      if (response === 1) require("./privacy-window").open();
      try {
        saveSettings({ privacyAccepted: true });
      } catch (err) {
        console.warn("privacy flag not saved", err);
      }
    }
    try {
      if (s0.privacyAccepted) require("./login-startup").loginStartup().migrate();
      else if (loadSettings().privacyAccepted) require("./login-startup").loginStartup().initializeDefault();
    } catch (err) {
      console.warn("login startup initialization failed", err);
    }
    privacyDone = true;
    runtime.scriptSchedule?.wake();
    // Foreground turns and the manual table show their own failure at their own surface; background
    // sources (chatter, autonomy, diary, warm-up...) are only logged. Nothing is reported from here.
    require("../lib/llm-failure").setFailureReporter(() => {});
    runtime.publishNotices();
    const hotkeyFailure = tray.hotkeyFailureMessage();
    if (hotkeyFailure) await dialog.showMessageBox({ type: "warning", title: t("errors.hotkey.title"), message: hotkeyFailure, buttons: [t("common.ok")], noLink: true });

    if (shuttingDown) return;

    // A4b: real autonomy scheduler — registers poll timer + powerMonitor + busy IPC.
    try {
      const autonomy = require("./autonomy");
      const autonomyCaptureOwner = Symbol("autonomy-capture");
      autonomyCtl = autonomy.startAutonomyFromBoot({
        budget: runtime.autonomyBudget,
        isUpdating: () => Boolean(state.updatePreparing),
        userData,
        loadSettings,
        modelTurn: (...args) => require("./behavior-context").withBehaviorRecord(...args),
        captureScreen: (options) => require("./pet-window").capturePrimaryJpeg(options),
        notifyCapture: (on) => require("./ipc").notifyCapture(on, autonomyCaptureOwner, { silent: true }),
        getPetWindow: () => host.petHost(state),
        getPresentation: () => require("./wallpaper").getActive()?.presentation() || null,
        hasModelKey: (s) => modelAvailability(s) === "ready",
        onFixedDecision: async () => await require("./daily-events").tick() || require("./scheduled-events").tick(),
        abortDailyEvents: reason => require("./daily-events").cancel(reason),
        onResume: () => require("./scheduled-events").onResume(),
        currentPack: () => {
          try { return require("./state").activePack(); } catch (_) { return null; }
        },
        agent: require("../lib/agent"),
        memory: require("../lib/memory"),
        // A4b: real diary writer path - enable-day + multi-role rotation via composePendingDay.
        listRoles: () => {
          try {
            return allPacks().map((pack) => ({ id: pack.id, pack }));
          } catch (_) {
            return [];
          }
        },
        loadWriterPack: (roleId) => {
          try {
            const packs = allPacks();
            return packs.find((p) => p.id === roleId) || null;
          } catch (_) {
            return null;
          }
        },
      });
    } catch (err) {
      console.warn("autonomy start failed", err);
    }

    require("./wallpaper").start();
    const eventClock = autonomyCtl?.clock || require("../lib/clock-service").createClockService();
    require("./scheduled-events").start(eventClock);
    require("./daily-events").start(eventClock);
    require("./food-inventory").start(userData(), { powerMonitor, onDrop: items => runtime.food?.dropped(items) });
    runtime.food?.publish();
    require("./updates").start();
    portable?.bootComplete();
    setInterval(() => {
      if (!shuttingDown && privacyDone) runtime.publishNotices();
    }, 3000);
  }).catch(error => {
    if (shuttingDown) return;
    console.error("application startup failed", require("../lib/user-errors").safeErrorDetails(error));
    const { startupErrorTitle, operationErrorMessage } = require("../lib/operation-error");
    dialog.showErrorBox(startupErrorTitle(), operationErrorMessage(error));
    app.quit();
  });

  app.on("before-quit", event => {
    // Host availability can change while Electron is closing the stage.
    queueMicrotask(() => {
      if (!event.defaultPrevented) require("./pet-space-runtime").getActive()?.nest?.stop();
    });
  });

  let drainingShutdown = false;
  app.on("will-quit", event => {
    if (drainingShutdown) { event.preventDefault(); return; }
    if (shuttingDown) return;
    shuttingDown = true;
    // No new windows may acquire assets while their playback cache drains.
    if (state.tray && !state.tray.isDestroyed()) {
      state.tray.removeAllListeners();
      state.tray.destroy();
    }
    const spaceRuntime = require("./pet-space-runtime");
    const finishingScript = spaceRuntime.getActive()?.tree?.diagnosticState()?.bucket;
    require("../lib/llm-failure").setFailureReporter(null);
    spaceRuntime.stop();
    require("./pet-life").stop();
    require("./daily-events").stop();
    require("./scheduled-events").stop();
    require("./food-inventory").stop();
    try {
      if (autonomyCtl && typeof autonomyCtl.stop === "function") autonomyCtl.stop();
    } catch (err) {
      console.warn("autonomy stop failed", err);
    }
    globalShortcut.unregisterAll();
    stt.shutdown();
    const flush = finishingScript || behaviorDiagnostics.busy();
    event.preventDefault();
    drainingShutdown = true;
    setImmediate(async () => {
      try {
        const tasks = [require("../lib/dpet-cache-lifecycle").drainSessionCaches()];
        if (flush) tasks.push(new Promise(resolve => {
          const timeout = setTimeout(resolve, 1000);
          const done = () => { clearTimeout(timeout); resolve(); };
          Promise.resolve().then(() => behaviorDiagnostics.flush()).then(done, done);
        }));
        await Promise.allSettled(tasks);
      } finally {
        drainingShutdown = false;
        app.quit();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}

module.exports = { start, activate, preparePacks };
