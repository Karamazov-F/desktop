"use strict";
// Interface language in the main process. Resolves the language (saved choice, then the
// preferred Windows UI language, then en), pushes one change to every
// window and workspace page and rebuilds the menus. Page text is not reloaded; pages
// re-render themselves from the new snapshot.
const { app, BrowserWindow } = require("electron");
const i18n = require("../lib/i18n");
const errorLog = require("../lib/error-log");
const { loadSettings, saveSettings } = require("./state");
const { features } = require("../lib/feature-registry");
const { product } = require("../lib/independent");

function available() {
  if (product) return i18n.languages().filter(code => product.languages.includes(code));
}
function chosen() {
  const lang = loadSettings().language;
  return lang && i18n.resolveLanguage({ chosen: lang, available: available() }) === lang ? lang : "";
}
function resolve() {
  return i18n.resolveLanguage({ chosen: loadSettings().language, system: i18n.systemLanguage(app), available: available() });
}
function apply() {
  const before = i18n.getLanguage();
  i18n.setLanguage(resolve());
  return before !== i18n.getLanguage();
}
function init() { apply(); }
// following: no usable saved choice, so the language comes from Windows.
function snapshot() {
  const info = i18n.snapshot();
  if (product) {
    info.independent = product;
    if (require("../lib/update-sources").MOCHI_SOURCE) info.independentUpdates = true;
    info.languages = info.languages.filter(item => product.languages.includes(item.code));
  }
  return { ...info, following: !chosen(), tarotAvailable: features.tarot.available() };
}

function broadcast(payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("language-changed", payload);
  }
  require("./workspace").sendToPages("language-changed", payload);
}

// lang: a language code, or "" to follow the system again. Only an explicit call persists anything.
// Fails without changing anything: reason "unavailable" when the language file can't be read now,
// "save_failed" when the setting can't be written. Both are written to the error log.
function setLanguage(lang) {
  const current = i18n.getLanguage();
  if (product && lang && !available().includes(lang)) return { ok: false, reason: "unavailable", language: current };
  const hadTarot = features.tarot.available();
  // While following, picking the language already shown is not a choice (nothing is saved).
  if (lang && lang === current && !chosen() && i18n.languages().includes(lang)) {
    return { ok: true, changed: false, language: current };
  }
  if (lang) {
    try { i18n.reloadCatalog(lang); }
    catch (error) {
      errorLog.report("locale", error, { level: "warn", context: { reason: "unavailable", request: lang } });
      return { ok: false, reason: "unavailable", language: current };
    }
  }
  try { saveSettings({ language: lang }); }
  catch (error) {
    errorLog.report("locale", error, { context: { reason: "save_failed" } });
    return { ok: false, reason: "save_failed", language: current };
  }
  if (!apply()) return { ok: true, changed: false, language: i18n.getLanguage() };
  const payload = snapshot();
  if (hadTarot !== payload.tarotAvailable) require("./windows").closePetMenu();
  if (hadTarot && !payload.tarotAvailable) {
    require("./ipc").withdrawToolConfirmation(features.tarot.model.tools);
    require("./daily-events").disableTarot();
    require("./tarot").closeTarot();
    require("./daily-card").closeDailyCard();
  }
  broadcast(payload);
  require("./tray").rebuildTrayMenu({ preserveStatus: true });
  return { ok: true, changed: true, language: payload.language };
}

module.exports = { init, snapshot, setLanguage, resolve };
