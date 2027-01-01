"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("privacyApi", {
  initialAppearance: typeof process !== "undefined" && process.argv?.find(arg => arg.startsWith("--pet-appearance="))?.slice("--pet-appearance=".length),
  getAppearance: () => ipcRenderer.invoke("get-appearance"),
  onAppearanceChanged: callback => ipcRenderer.on("appearance-changed", (_event, value) => callback(value)),
  closePrivacy: () => ipcRenderer.invoke("close-privacy"),
  getLocale: () => ipcRenderer.invoke("get-locale"),
  onLanguageChanged(callback) { ipcRenderer.on("language-changed", (_event, snapshot) => callback(snapshot)); },
  reportRendererError: payload => ipcRenderer.invoke("report-renderer-error", payload),
});
