"use strict";
// Main-process wiring for lib/error-log: process hooks, console capture,
// the crash notice and one named renderer report channel.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const errorLog = require("../lib/error-log");
const { PRODUCT_NAME } = require("../lib/brand");
const i18n = require("../lib/i18n");

const BUILT_IN = {
  "errors.crash.title": "{app} Ran Into a Problem",
  "errors.crash.message": "Something went wrong. We recommend reopening {app}.",
  "errors.crash.detail": "You can export a diagnostic bundle and send it to us. It does not include keys, chats, memories, or character content.",
  "diagnostics.export.title": "Export diagnostics",
  "common.close": "Close",
  "settings.diagnostic.failed": "Couldn't save the bundle. Check folder permissions and retry.",
};

function loadInstallSalt(userDataDir) {
  if (!userDataDir) return crypto.randomBytes(16).toString("hex");
  const saltFile = path.join(userDataDir, "error-log-salt");
  try {
    const existing = fs.readFileSync(saltFile, "utf8").trim();
    if (/^[0-9a-f]{32,64}$/i.test(existing)) return existing;
  } catch (_) { /* Create below. */ }
  const created = crypto.randomBytes(16).toString("hex");
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(saltFile, created + "\n", { encoding: "utf8", flag: "wx" });
    return created;
  } catch (_) {
    try {
      const raced = fs.readFileSync(saltFile, "utf8").trim();
      if (/^[0-9a-f]{32,64}$/i.test(raced)) return raced;
    } catch (_) { /* Fall back to per-process salt. */ }
    return created;
  }
}

const KINDS = ["error", "rejection", "console"];
const REPORT_LIMITS = { name: 80, message: 1000, stack: 4000, page: 300 };
let installed = false;

/** Only an app page's own main frame may report (rule 43). */
function isAppPageSender(event, { fromWebContents, isWorkspacePage = () => false } = {}) {
  const sender = event?.sender;
  if (!sender || sender.isDestroyed?.() || !sender.mainFrame || event.senderFrame !== sender.mainFrame) return false;
  if (!/^file:/i.test(String(event.senderFrame.url || ""))) return false;
  return Boolean(fromWebContents?.(sender) || isWorkspacePage(sender));
}

/** Rejects (never truncates) a malformed renderer report (rule 16). */
function validateRendererReport(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { ok: false, reason: "payload-not-object" };
  const allowed = new Set(["kind", "name", "message", "stack", "page", "line", "column"]);
  if (Object.keys(payload).some(key => !allowed.has(key))) return { ok: false, reason: "unknown-field" };
  if (!KINDS.includes(payload.kind)) return { ok: false, reason: "invalid-kind" };
  for (const [key, max] of Object.entries(REPORT_LIMITS)) {
    const value = payload[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return { ok: false, reason: `invalid-${key}` };
    if (value.length > max) return { ok: false, reason: `${key}-too-long` };
  }
  for (const key of ["line", "column"]) {
    const value = payload[key];
    if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0)) return { ok: false, reason: `invalid-${key}` };
  }
  return { ok: true };
}

function pageName(page) {
  const name = String(page || "").split(/[?#]/)[0].split(/[\\/]/).pop();
  return /^[A-Za-z0-9_.-]{1,80}\.html$/.test(name) ? name : "";
}

function handleRendererReport(event, payload, senderOptions, log = errorLog) {
  if (!isAppPageSender(event, senderOptions)) return { ok: false, reason: "sender-rejected" };
  const valid = validateRendererReport(payload);
  if (!valid.ok) return valid;
  const error = { name: payload.name || "Error", message: payload.message || "", stack: payload.stack || "" };
  const context = { kind: payload.kind, page: pageName(payload.page) || pageName(event.senderFrame.url), line: payload.line, column: payload.column };
  log.report("renderer", error, { process: "renderer", context });
  return { ok: true };
}

/**
 * Logs console.error/warn after the original console prints them. Only the first
 * Error argument's structure is kept; a line without one is logged as its call
 * site (file:line), never its strings or object values.
 */
function captureConsole(target = console, log = errorLog) {
  const originals = { error: target.error, warn: target.warn };
  for (const level of ["error", "warn"]) {
    const original = originals[level];
    target[level] = function (...args) {
      original.apply(this, args);
      const active = log.active();
      if (!active) return;
      const site = args.some(errorLog.isErrorLike) ? undefined : new Error();
      active.record({ level, process: "main", source: "console", console: args, site });
    };
  }
  return () => { target.error = originals.error; target.warn = originals.warn; };
}

// Read-only: settings may be the very thing that failed to load.
function savedLanguage(app) {
  try { return require("../lib/settings").readStored(app.getPath("userData"))?.language; }
  catch (_) { return undefined; }
}

function installExceptionHooks(app, dialog) {
  let shown = false, quitting = false, delegated = false, controller;
  const startQuit = () => {
    quitting = true;
    controller?.abort();
  };
  app.on("before-quit", startQuit);
  app.on("will-quit", startQuit);
  app.on("quit", startQuit);

  async function notice(_error, origin) {
    try {
      if (origin === "unhandledRejection" || quitting || shown || delegated) return;
      shown = true;
      await showNotice();
    } catch (_) { /* The monitor already recorded the original exception. */ }
  }

  async function showBox(options) {
    controller = new AbortController();
    try { return await dialog.showMessageBox({ ...options, signal: controller.signal }); }
    finally { controller = undefined; }
  }

  async function showNotice() {
    const duringStartup = !app.isReady();
    if (duringStartup) {
      // Windows showErrorBox blocks the main thread. Wait until the abortable box is available.
      await app.whenReady();
      if (quitting) return;
    }
    // A startup exception may have interrupted locale initialization.
    const language = duringStartup ? i18n.resolveLanguage({ chosen: savedLanguage(app),
      system: i18n.systemLanguage(app) }) : undefined;
    const copy = key => i18n.tOr(key, { app: PRODUCT_NAME }, BUILT_IN[key], language);
    const title = copy("errors.crash.title");
    const message = copy("errors.crash.message");
    const detail = copy("errors.crash.detail");
    const close = copy("common.close");
    const { response } = await showBox({
      type: "error", title, message, detail, buttons: [copy("diagnostics.export.title"), close],
      defaultId: 1, cancelId: 1, noLink: true,
    });
    if (response !== 0 || quitting) return;
    let diagnostics, result;
    try {
      diagnostics = require("./diagnostic-export");
      result = await diagnostics.exportDiagnostic(null);
    } catch (_) { /* Show the same failure as Settings. */ }
    if (quitting || result?.cancelled) return;
    if (result?.ok) {
      diagnostics.openLastDiagnostic();
    } else {
      await showBox({ type: "error", title, message: copy("settings.diagnostic.failed"),
        buttons: [close], defaultId: 0, cancelId: 0 });
    }
  }
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    // Electron 44 installs one built-in listener, which skips its box when
    // our persistent listener is present. Count other listeners before any
    // verifier's once listener can fire and remove itself.
    delegated = process.listenerCount("uncaughtException") > 2;
    if (origin !== "unhandledRejection") errorLog.report("process", error, { context: { kind: "exception" } });
  });
  process.on("uncaughtException", notice);
}

function install({ electron = require("electron"), dir, workspace = () => require("./workspace") } = {}) {
  const { app, dialog, ipcMain, BrowserWindow } = electron || {};
  // Outside Electron (plain Node, tests) there is nothing to hook.
  if (installed || typeof app?.getPath !== "function" || typeof ipcMain?.handle !== "function") return false;
  installed = true;
  const print = console.warn.bind(console), printError = console.error.bind(console);
  let appRoot = "";
  try { appRoot = app.getAppPath(); } catch (_) { /* Only used to shorten paths. */ }
  const userDataDir = app.getPath("userData");
  errorLog.configure({
    dir: dir || path.join(userDataDir, "diagnostics"),
    homeDir: os.homedir(),
    appRoot,
    print,
    salt: loadInstallSalt(userDataDir),
  });
  installExceptionHooks(app, dialog);
  process.on("unhandledRejection", reason => {
    errorLog.report("process", reason, { context: { kind: "rejection" } });
    // A listener silences the default warning; keep the line for developers.
    printError("Unhandled promise rejection", reason);
  });
  app.on("render-process-gone", (_event, contents, details) => {
    if (details?.reason === "clean-exit") return;
    let page = "";
    try { page = pageName(contents?.getURL?.()); } catch (_) { /* Destroyed contents. */ }
    errorLog.report("process", { name: "RenderProcessGone", message: String(details?.reason || "unknown") },
      { context: { reason: details?.reason, exitCode: details?.exitCode, page } });
  });
  app.on("child-process-gone", (_event, details) => {
    if (details?.reason === "clean-exit") return;
    errorLog.report("process", { name: "ChildProcessGone", message: `${details?.type || "unknown"} ${details?.reason || ""}`.trim() },
      { context: { processType: details?.type, reason: details?.reason, exitCode: details?.exitCode } });
  });
  captureConsole(console);
  const senderOptions = { fromWebContents: contents => BrowserWindow.fromWebContents(contents),
    isWorkspacePage: contents => Boolean(workspace().pageForContents?.(contents)) };
  ipcMain.handle("report-renderer-error", (event, payload) => {
    try { return handleRendererReport(event, payload, senderOptions); }
    catch (_) { return { ok: false, reason: "unavailable" }; }
  });
  app.on("will-quit", () => errorLog.active()?.flush());
  return true;
}

module.exports = { install, isAppPageSender, validateRendererReport, handleRendererReport, captureConsole, pageName };
