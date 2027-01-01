const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("petApi", {
  initialAppearance: typeof process !== "undefined" && process.argv?.find(arg => arg.startsWith("--pet-appearance="))?.slice("--pet-appearance=".length),
  getAppearance: () => ipcRenderer.invoke("get-appearance"),
  onAppearanceChanged: callback => ipcRenderer.on("appearance-changed", (_event, value) => callback(value)),
  getTarot: () => ipcRenderer.invoke("tarot-bootstrap"),
  tarotCommand: command => ipcRenderer.invoke("tarot-command", command),
  closeTarot: () => ipcRenderer.invoke("tarot-close"),
  reportRendererError: payload => ipcRenderer.invoke("report-renderer-error", payload),
  getLocale: () => ipcRenderer.invoke("get-locale"),
  onLanguageChanged: cb => ipcRenderer.on("language-changed", (_e, snapshot) => cb(snapshot)),
  onTarotState: callback => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on("tarot-state", listener);
    return () => ipcRenderer.removeListener("tarot-state", listener);
  },
});
