"use strict";
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { ensureDataReady } = require("./update-data-gate");
const { PRODUCT_NAME, APP_ID } = require("../lib/brand");
const layouts = require("../lib/data-layout");
const { RELEASES_URL: RELEASES } = require("../lib/update-sources");

// Portable copy with an invalid or unwritable data layout: say so and stop, before any data
// is read or created anywhere else. Chromium still needs a profile to show the dialog, so
// it gets one in the system temp folder, never %APPDATA%. The folder has a fixed name and is
// reused, so repeated failed starts leave one small folder instead of one each.
const DIALOG_PROFILE = require("../lib/independent").product ? APP_ID + "-dialog" : "juzi-portable-dialog";
async function reportUnwritable({ app, dialog, layout, error, i18n = require("../lib/i18n"), tmpDir = os.tmpdir() }) {
  const scratch = path.join(tmpDir, DIALOG_PROFILE);
  fs.mkdirSync(scratch, { recursive: true });
  app.setPath("userData", scratch);
  app.setPath("sessionData", scratch);
  await app.whenReady();
  i18n.setLanguage(i18n.resolveLanguage({ system: i18n.systemLanguage(app) }));
  const reason = i18n.t(layouts.unwritableReason(error), { code: error?.code || error?.message || "" });
  try {
    await dialog.showMessageBox({ type: "error", title: i18n.t("portable.unwritable.title"),
      message: i18n.t("portable.unwritable.message", { app: PRODUCT_NAME }),
      detail: layout.root ? i18n.t("portable.unwritable.detail", { path: layout.root, reason }) : reason,
      buttons: [i18n.t("portable.unwritable.quit")], defaultId: 0, cancelId: 0, noLink: true });
  } catch (dialogError) { console.warn("portable data dialog", dialogError.message); }
  app.exit(1);
  return false;
}

async function startProtected({ electron = require("electron"), guard = ensureDataReady,
  boot = () => require("./boot"), argv = process.argv, manifest, tmpDir, io = fs } = {}) {
  const { app, dialog, shell } = electron;
  const layout = layouts.layoutFor(app, manifest, { io });
  if (layout.portable) {
    const error = layout.error || layouts.probeWritable(layout.userData, { io });
    if (error) return reportUnwritable({ app, dialog, layout, error, tmpDir });
  }
  const userData = layout.userData;
  app.setPath("userData", userData);
  const versioned = layouts.isPortable(manifest) &&
    (manifest ?? require("../package.json")).portableLayout === layouts.PORTABLE_LAYOUT_VERSIONED;
  let stopping = false, started = false;
  // Commands enter only through Electron's same-application single-instance channel.
  app.on("second-instance", (_event, commandLine) => {
    if (Array.isArray(commandLine) && commandLine.includes("--quit")) {
      stopping = true;
      app.quit();
    } else if (started) {
      if (versioned) require("./updates").showPortableLauncherResult(commandLine);
      boot().activate();
    }
  });
  if (!app.requestSingleInstanceLock()) { app.quit(); return false; }
  if (argv.includes("--quit")) { app.quit(); return false; }
  require("../lib/market").initializeMarket(layout);
  // Native browser caches have their own lifetime/locks, separate from the
  // complete user-data snapshot. No existing user files are moved or removed.
  fs.mkdirSync(layout.sessionData, { recursive: true });
  app.setPath("sessionData", layout.sessionData);
  app.setAppLogsPath(layout.logs);
  if (layout.crashDumps) app.setPath("crashDumps", layout.crashDumps);
  if (process.platform === "win32") {
    if (versioned) require("./portable-startup").setPortableTaskbarIdentity(app, layout);
    // NSIS shortcuts already carry the app identity.
    else if (!layout.portable && !app.isPackaged) app.setAppUserModelId(APP_ID);
  }
  await app.whenReady();
  if (stopping) return false;
  // The data gate runs before the settings schema is safe to read.
  const i18n = require("../lib/i18n");
  i18n.setLanguage(i18n.resolveLanguage({ system: i18n.systemLanguage(app) || i18n.getLanguage() }));
  // Keep the instance lock through an in-flight migration/restore, even on --quit.
  let quitPending = false, preparingPacks = false;
  function waitForData(event) {
    if (!preparingPacks && !require("../lib/update-data").isBusy()) return;
    event.preventDefault();
    stopping = quitPending = true;
  }
  app.on("before-quit", waitForData);
  let ok, runtime, seed;
  try {
    ok = await guard({ userData, appVersion: app.getVersion(), dialog, shell, releaseUrl: RELEASES,
      stopping: () => stopping });
    if (ok && !stopping) {
      runtime = boot();
      preparingPacks = true;
      seed = await runtime.preparePacks?.(layout);
      if (stopping) await require("../lib/dpet-cache-lifecycle").drainSessionCaches();
    }
  }
  finally {
    app.removeListener("before-quit", waitForData);
    if (quitPending) app.quit();
  }
  if (stopping) return false;
  if (!ok) { app.quit(); return false; }
  app.once("will-quit", () => { started = false; });
  runtime.start({ lockAcquired: true, layout, versioned, seed });
  started = true;
  return true;
}
module.exports = { startProtected };
