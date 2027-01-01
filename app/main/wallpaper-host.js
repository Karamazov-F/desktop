"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createDesktopAttachment, windowHandle } = require("../lib/wallpaper-win32");

function createWallpaperHost(options = {}) {
  const { BrowserWindow, screen } = options.electron || require("electron");
  const guard = options.guard || require("./window-guard");
  const documentFile = options.documentFile || path.join(__dirname, "..", "wallpaper.html");
  const attachment = options.attachment || createDesktopAttachment();
  let window = null;
  let display = null;

  function stop() {
    const previous = window;
    window = null;
    display = null;
    // The system wallpaper is never replaced. Removing our child layer
    // reveals it, including per-monitor wallpaper/slideshow configuration.
    try { attachment.detach(); }
    finally { if (previous && !previous.isDestroyed()) previous.destroy(); }
  }

  async function start({ imagePath, scene, displayId, hidden = false }) {
    const transparent = scene?.mode === "transparent";
    if (transparent) {
      if (imagePath !== undefined || scene.background !== undefined || scene.environment !== undefined) {
        throw new Error("Transparent wallpaper cannot have a backdrop");
      }
    } else if (typeof imagePath !== "string" || !path.isAbsolute(imagePath) || !fs.statSync(imagePath).isFile()) {
      throw new Error("Wallpaper image unavailable");
    }
    const selected = displayId == null ? screen.getPrimaryDisplay()
      : screen.getAllDisplays().find(item => String(item.id) === String(displayId));
    if (!selected) throw new Error("Selected wallpaper display unavailable");
    stop();
    const created = new BrowserWindow({
      ...selected.bounds, show: false, frame: false, focusable: false,
      skipTaskbar: true, resizable: false, movable: false,
      thickFrame: false, hasShadow: false, roundedCorners: false,
      transparent, backgroundColor: transparent ? "#00000000" : "#171715", autoHideMenuBar: true,
      webPreferences: { ...guard.browserWebPreferences(), backgroundThrottling: true },
    });
    window = created;
    display = selected;
    created.on("closed", () => {
      if (window !== created) return;
      window = null;
      display = null;
      attachment.detach();
    });
    try {
      guard.hardenWindow(created);
      created.setIgnoreMouseEvents(true);
      await created.loadFile(documentFile, transparent ? {} : { query: { image: pathToFileURL(imagePath).href } });
      if (window !== created || created.isDestroyed()) throw new Error("Wallpaper start cancelled");
      if (scene) created.webContents.send("wallpaper-scene", scene);
      const result = attachment.attach(windowHandle(created.getNativeWindowHandle()));
      if (!hidden) created.showInactive();
      return { ...result, displayId: selected.id, hidden };
    } catch (error) {
      if (window === created) stop();
      throw error;
    }
  }

  function send(channel, payload) {
    if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
  }
  return { start, stop, getWindow: () => window, getDisplay: () => display,
    play: (name, move) => require("./pet-space-runtime").route({ action: name, move }),
    setPaused: (paused, current) => send("wallpaper-pause", { paused, current }) };
}

module.exports = { createWallpaperHost };
