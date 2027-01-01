"use strict";

const { createAppearance } = require("../lib/appearance");
let manager;

function snapshot() { return manager?.snapshot(); }
function background(fallback) {
  const active = snapshot();
  if (!active) return fallback;
  if (active.dark) return "#191B20";
  if (active.card === active.defaultCard) return fallback;
  return { orange: "#EFECE6", berry: "#EAE6F1", mint: "#E4EFEA", blue: "#E5EDF6" }[active.card];
}

function broadcast(payload) {
  const { BrowserWindow } = require("electron");
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send("appearance-changed", payload);
  }
  require("./workspace").refreshAppearance(payload);
}

function init() {
  if (manager) return;
  const { nativeTheme } = require("electron");
  const { product, isMochi } = require("../lib/independent");
  const { loadSettings, saveSettings } = require("./state");
  manager = createAppearance({
    initial: loadSettings().appearance, mochi: Boolean(product && isMochi(product)),
    theme: nativeTheme, save: saveSettings, notify: broadcast,
    report: error => require("../lib/error-log").report("appearance", error)
  });
  nativeTheme.on("updated", manager.systemChanged);
}

function args() {
  const value = snapshot();
  return value ? ["--pet-appearance=" + encodeURIComponent(JSON.stringify(value))] : [];
}

module.exports = { init, args, snapshot, background, set: value => manager.set(value) };
