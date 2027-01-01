const fs = require("fs");
const { app, Tray, nativeImage, globalShortcut, screen, dialog } = require("electron");
const paths = require("../lib/paths");
const { trayTooltip } = require("../lib/brand");
const { trayIconFiles, selectTrayAssets, fallbackTrayPng } = require("./tray-icon");
const hotkeys = require("../lib/hotkeys");
const { state, loadSettings, saveSettings, presentSettings } = require("./state");
const { reportSettingsSaveFailure, reportSettingsSaveFailureDialog } = require("./user-data-notice");
const { hidePet } = require("./pet-host");
const { t } = require("../lib/i18n");

function settingsFloatDeps() {
  return {
    state,
    floatText: (label) => require("./pet-window").floatText(label),
  };
}

function saveSettingsOrNotice(partial) {
  try {
    saveSettings(partial);
    return true;
  } catch (err) {
    reportSettingsSaveFailure(err, settingsFloatDeps());
    return false;
  }
}

function currentVoiceHotkey() {
  return hotkeys.normalize(loadSettings().voiceHotkey);
}

function tryRegister(accel, fn) {
  for (const a of hotkeys.acceleratorsToTry(accel)) {
    try {
      if (globalShortcut.register(a, fn)) return true;
    } catch (_) {}
  }
  return false;
}

let stopVoiceKeyWatch = null;

function onVoiceHotkey(accel) {
  if (stopVoiceKeyWatch) return;
  if (!state.voiceBusy && require("../lib/model-availability").modelAvailability(loadSettings()) !== "ready") {
    require("./windows").revealPetChat();
    return;
  }
  const voice = require("./voice");
  if (process.platform !== "win32") {
    voice.toggleVoiceHotkey();
    return;
  }
  const groups = hotkeys.chordVirtualKeys(accel);
  if (!groups) return;
  const pointer = require("./pointer-watch");
  try {
    if (!pointer.chordDown(groups)) return;
  } catch (err) {
    require("./voice-diagnostics").record("hotkey-watch", err);
    console.warn("voice hotkey watch", err);
    require("./pet-window").floatText(t("tray.hotkey_watch_failed"));
    return;
  }
  const started = voice.beginVoice("hotkey");
  const watchFailed = (err) => {
    stopVoiceKeyWatch = null;
    require("./voice-diagnostics").record("hotkey-watch", err);
    console.warn("voice hotkey watch", err);
    Promise.resolve(started).then((result) => {
      if (result?.ok) voice.cancelVoice(result.sessionId, { error: t("tray.hotkey_watch_failed") });
    }).catch((failure) => console.warn("voice hotkey cancel", failure));
  };
  try {
    stopVoiceKeyWatch = pointer.watchKeyRelease(groups, () => {
      stopVoiceKeyWatch = null;
      Promise.resolve(started).then((result) => {
        if (result?.ok) voice.endVoice(result.sessionId);
      }).catch((err) => console.warn("voice hotkey release", err));
    }, watchFailed);
  } catch (err) {
    watchFailed(err);
  }
}

// A caller that just saved passes the saved settings, so the chain reads them once.
function registerHotkeys(settings) {
  if (stopVoiceKeyWatch) {
    stopVoiceKeyWatch();
    stopVoiceKeyWatch = null;
    if (state.voiceSource === "hotkey" && state.voicePhase === "listening") {
      require("./voice").cancelVoice(state.voiceSession);
    }
  }
  try {
    globalShortcut.unregisterAll();
  } catch (_) {}
  const s = settings || loadSettings();
  const voice = hotkeys.normalize(s.voiceHotkey);
  const hide = hotkeys.normalize(s.hideHotkey);
  const bind = { voice: !voice, hide: !hide };
  if (voice) {
    bind.voice = (process.platform !== "win32" || hotkeys.chordVirtualKeys(voice) != null) &&
      tryRegister(voice, () => onVoiceHotkey(voice));
    if (!bind.voice) console.warn("voice hotkey register failed", voice);
  }
  if (hide && hide !== voice) {
    bind.hide = tryRegister(hide, () => toggleHidden());
    if (!bind.hide) console.warn("hide hotkey register failed", hide);
  } else if (hide && hide === voice) {
    bind.hide = false;
    console.warn("hide hotkey skipped, same as voice", hide);
  }
  state.hotkeyBind = { ...bind };
  return bind;
}

function hotkeyFailureMessage() {
  const s = loadSettings(), failed = [];
  if (s.voiceHotkey && state.hotkeyBind?.voice === false) failed.push(t("tray.hotkey_voice"));
  if (s.hideHotkey && state.hotkeyBind?.hide === false) failed.push(t("tray.hotkey_hide"));
  return failed.length ? t("tray.hotkey_failed", { names: failed.join(t("common.list_separator")) }) : "";
}

function applyAlwaysOnTop(enabled) {
  require("./pet-host").setPetAlwaysOnTop(enabled, state);
  for (const w of [state.composeWindow, state.petMenuWindow]) {
    if (w && !w.isDestroyed()) w.setAlwaysOnTop(true, "screen-saver");
  }
}

function toggleHidden() {
  const settings = loadSettings();
  const hidden = !settings.hidden;
  if (!hidden) {
    // 保存失败时保持隐藏：全屏/壁纸轮询每秒按已保存的隐藏状态收起桌宠，临时亮出的桌宠和飘字会立刻消失。改用对话框说明。
    try {
      saveSettings({ hidden: false });
    } catch (err) {
      reportSettingsSaveFailureDialog(err, {
        showMessageBox: (options) => dialog.showMessageBox(options),
        detail: t("tray.show_save_failed_detail"),
      });
      return;
    }
    state.hiddenByFullscreen = false;
    require("./pet-host").showPet({ state });
    rebuildTrayMenu();
    notifySettings();
    return true;
  }
  if (!saveSettingsOrNotice({ hidden: true })) return;
  require("./compose").closeComposeWindow();
  hidePet(state);
  rebuildTrayMenu();
  notifySettings();
}

function toggleNest(packId) {
  if (require("./state").chatterContext().pack?.id !== packId ||
      !require("./pet-space-runtime").getActive()?.nest?.canShow()) return false;
  return saveSettingsOrNotice({ nestVisible: !loadSettings().nestVisible });
}

function notifySettings(settings) {
  require("./workspace").notify();
  const pub = presentSettings(settings || loadSettings());
  if (pub.modelAvailability !== "ready" && ["starting", "listening"].includes(state.voicePhase)) {
    require("./voice").cancelVoice(state.voiceSession);
  }
  state.petWindow?.webContents.send("settings-changed", pub);
  state.stageWindow?.webContents.send("settings-changed", pub);
  state.chatWindow?.webContents.send("settings-changed", pub);
  state.settingsWindow?.webContents.send("settings-changed", pub);
  if (state.habitsWindow && !state.habitsWindow.isDestroyed()) {
    const pack = require("./state").activePack();
    state.habitsWindow.webContents.send("settings-changed", {
      ...pub, ...require("./pet-window").petScaleGeometry(pack, pub),
      wallpaperAvailable: Boolean(pack?.wallpaper),
    });
  }
  state.composeWindow?.webContents.send("settings-changed", pub);
  state.wallpaperInputWindow?.webContents.send("settings-changed", pub);
}

function loadTrayImage() {
  const files = trayIconFiles(paths.appDir());
  const there = (file) => fs.existsSync(file);
  const choice = selectTrayAssets(files, { platform: process.platform, exists: there });
  if (process.platform === "win32") {
    if (choice.useIco) {
      const image = nativeImage.createFromPath(choice.ico);
      if (!image.isEmpty()) return image;
    }
  } else if (there(files.png)) {
    const image = nativeImage.createFromPath(files.png);
    if (!image.isEmpty()) return image;
  }
  console.warn("tray icon missing", choice.primary);
  const fallback = nativeImage.createFromBuffer(fallbackTrayPng());
  return fallback.isEmpty() ? nativeImage.createEmpty() : fallback;
}

let metricsBound = false;

function bindTrayMetrics() {
  if (metricsBound) return;
  metricsBound = true;
  screen.on("display-metrics-changed", () => {
    if (!state.tray || state.tray.isDestroyed()) return;
    try {
      state.tray.setImage(loadTrayImage());
    } catch (err) {
      console.warn("tray image", err && err.message);
    }
  });
}

let getDoubleClickTime;

function trayDoubleClickTime() {
  if (process.platform === "win32") {
    try {
      getDoubleClickTime ??= require("koffi").load("user32.dll").func("uint32_t __stdcall GetDoubleClickTime()");
      const delay = getDoubleClickTime();
      if (Number.isInteger(delay) && delay > 0) return delay;
    } catch (_) {}
  }
  return 500;
}

const traveling = () => Boolean(require("./pet-space-runtime").getActive()?.space?.snapshot().travel);

function openCompanionSpace() {
  if (traveling()) return;
  return require("./windows").revealPetChat({ history: true });
}

function buildTray() {
  const tray = state.tray = new Tray(loadTrayImage());
  let singleClickTimer = null;
  let ignoreClicksUntil = 0;
  function cancelSingleClick() {
    clearTimeout(singleClickTimer);
    singleClickTimer = null;
  }
  bindTrayMetrics();
  tray.on("right-click", (_event, bounds) => {
    // A delayed compose would close the menu the user just opened.
    cancelSingleClick();
    if (traveling()) return;
    require("./windows").openPetMenu(screen.getCursorScreenPoint(), { source: "tray", bounds });
  });
  tray.on("click", () => {
    if (traveling() || singleClickTimer !== null || performance.now() < ignoreClicksUntil) return;
    singleClickTimer = setTimeout(() => {
      singleClickTimer = null;
      if (tray.isDestroyed() || traveling()) return;
      if (loadSettings().hidden) toggleHidden();
      else require("./compose").openComposeWindow();
    }, trayDoubleClickTime());
  });
  tray.on("double-click", () => {
    cancelSingleClick();
    if (traveling() || performance.now() < ignoreClicksUntil) return;
    // A third press in the same burst can arrive as another click event.
    ignoreClicksUntil = performance.now() + trayDoubleClickTime();
    if (loadSettings().hidden && !toggleHidden()) return;
    openCompanionSpace();
  });
  rebuildTrayMenu();
}


let displayStatusEntry = null;
function getDisplayStatusEntry() { return displayStatusEntry; }

function setDisplayStatusEntry(entry) {
  const next = entry || null;
  if (displayStatusEntry === next) return;
  displayStatusEntry = next;
  rebuildTrayMenu();
}

function toggleAutonomy() {
  if (!saveSettingsOrNotice({ autonomyEnabled: loadSettings().autonomyEnabled !== true })) {
    return { ok: false, error: t("tray.autonomy_save_failed") };
  }
  notifySettings();
  rebuildTrayMenu();
  return { ok: true };
}

function rebuildTrayMenu(menuOptions) {
  const current = require("./state").activePack();
  if (state.tray && !state.tray.isDestroyed()) {
    const name = current?.persona?.displayName || current?.name;
    state.tray.setToolTip(trayTooltip(name));
  }
  require("./windows").refreshPetMenu(menuOptions);
}

module.exports = {
  getDisplayStatusEntry,
  setDisplayStatusEntry,
  toggleAutonomy,
  currentVoiceHotkey,
  registerHotkeys,
  hotkeyFailureMessage,
  applyAlwaysOnTop,
  toggleHidden,
  toggleNest,
  notifySettings,
  openCompanionSpace,
  buildTray,
  rebuildTrayMenu,
};
