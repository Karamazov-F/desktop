"use strict";
const { BrowserWindow } = require("electron");
const { t } = require("../lib/i18n");
const taskbarWindow = require("./taskbar-window");
const { state, appFile, userData } = require("./state");
const { isPortable, PORTABLE_LAYOUT_VERSIONED } = require("../lib/data-layout");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
function open() {
  let win = state.privacyWindow;
  if (!win || win.isDestroyed()) {
    const parent = state.workspaceWindow;
    win = taskbarWindow.create(BrowserWindow, {
      width: 500, height: 560, minWidth: 360, minHeight: 240, show: false,
      parent, autoHideMenuBar: true, backgroundColor: require("./appearance").background(require("./workspace").WORKSPACE_BACKGROUND),
      webPreferences: { ...browserWebPreferences(), preload: appFile("preload-privacy.js") },
    });
    state.privacyWindow = win;
    hardenWindow(win, { rendererRecovery: false });
    win.on("closed", () => { if (state.privacyWindow === win) state.privacyWindow = null; });
    win.once("ready-to-show", () => { if (!win.isDestroyed()) win.show(); });
    const versioned = isPortable() && require("../package.json").portableLayout === PORTABLE_LAYOUT_VERSIONED;
    const query = isPortable() ? { portable: versioned ? "versioned" : "legacy", dataDir: userData() } : {};
    if (versioned && require("../lib/independent").product) {
      query.portable = require("../lib/update-sources").MOCHI_SOURCE ? "delta" : "offline";
    }
    win.loadFile(appFile("renderer", "privacy.html"), { query }).catch(error => {
      console.warn("privacy page failed to load", error.code || error.name);
      if (!win.isDestroyed()) win.close();
    });
  } else { win.show(); win.focus(); }
  return true;
}
function close(event) {
  const win = state.privacyWindow;
  if (!win || win.isDestroyed() || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error(t("privacy.error_close_sender"));
  }
  win.close();
  return true;
}
module.exports = { open, close };
