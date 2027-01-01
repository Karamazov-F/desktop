const { appFile, state = {}, loadSettings = () => ({}) } = require("./state");
const { PRODUCT_NAME } = require("../lib/brand");
const { t } = require("../lib/i18n");
const { popupEditContextMenu } = require("./edit-context-menu");
const guarded = new WeakSet();

function watchRenderer(win) {
  const wc = win.webContents;
  let attempts = 0, noticePending = false;
  wc.on("render-process-gone", (_event, details) => {
    if (win.isDestroyed() || details?.reason === "clean-exit") return;
    const pet = win === state.petWindow;
    const stage = win === state.stageWindow;
    const wallpaper = win === state.wallpaperWindow || win === state.wallpaperInputWindow;
    const transparent = pet || stage || wallpaper || [state.composeWindow, state.petMenuWindow].includes(win);
    const wasVisible = win.isVisible?.();
    if (transparent) {
      try { win.setIgnoreMouseEvents(true, { forward: true }); }
      catch (error) { console.warn("renderer hit testing cleanup failed", error); }
      if (pet) {
        state.petMousePassthrough = true;
        try { require("./pet-window").stopPetMotion(); }
        catch (error) { console.warn("renderer motion cleanup failed", error); }
      }
      try { win.hide(); } catch (error) { console.warn("renderer hide failed", error); }
    }
    try { require("./voice").cancelForSurface?.(wc); }
    catch (error) { console.warn("renderer voice cleanup failed", error); }
    if (wallpaper) {
      try { require("./wallpaper").getActive?.()?.rendererFailed(); }
      catch (error) { console.warn("wallpaper renderer cleanup failed", error); }
    }
    const reload = () => {
      if (win.isDestroyed() || wc.isDestroyed?.()) return;
      attempts++;
      wc.once("did-finish-load", () => {
        if (wasVisible && (pet || stage) && !state.hiddenByFullscreen && !loadSettings().hidden && !win.isDestroyed()) require("./pet-host").showPet({ state });
      });
      wc.reload();
    };
    // These pages rebuild their state from main-process data on loading.
    // Editor and wallpaper state must never be silently discarded/recreated.
    if (attempts === 0 && (pet || stage || win === state.petMenuWindow)) {
      try { reload(); return; } catch (error) { console.warn("renderer recovery failed", error); }
    }
    if (noticePending) return;
    noticePending = true;
    const host = win.nativeWindow || win;
    if (!transparent) {
      try { if (host.isMinimized?.()) host.restore(); host.show?.(); host.focus?.(); }
      catch (error) { console.warn("renderer notice reveal failed", error); }
    }
    const canReload = attempts === 0 && !wallpaper;
    const options = { type: "error", title: t("errors.renderer_gone.title"), message: t("errors.renderer_gone.message"),
      detail: t("errors.renderer_gone.detail", { app: PRODUCT_NAME }),
      buttons: canReload ? [t("errors.renderer_gone.reload"), t("errors.renderer_gone.later")] : [t("common.ok")], defaultId: canReload ? 1 : 0, cancelId: canReload ? 1 : 0, noLink: true };
    Promise.resolve().then(() => require("electron").dialog.showMessageBox(options)).then(answer => {
      if (canReload && answer.response === 0) reload();
    }).catch(error => console.warn("renderer recovery notice failed", error)).finally(() => { noticePending = false; });
  });
}

function browserWebPreferences() {
  return {
    preload: appFile("preload.js"),
    additionalArguments: require("./appearance").args(),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
  };
}

function hardenWindow(win, { rendererRecovery = true } = {}) {
  if (!win || win.isDestroyed()) return win;
  if (guarded.has(win)) return win;
  guarded.add(win);
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event) => {
    event.preventDefault();
  });
  wc.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  wc.on("context-menu", (_event, params) => popupEditContextMenu(win, params));
  if (rendererRecovery) watchRenderer(win);
  return win;
}

module.exports = { browserWebPreferences, hardenWindow };
