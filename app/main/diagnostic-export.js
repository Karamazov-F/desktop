"use strict";
const fs = require("node:fs/promises");
const { readFileSync, statSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { crc32, deflateRawSync } = require("node:zlib");
const { app, dialog, screen, shell } = require("electron");
const { state, readSettings, currentPack } = require("./state");
const { isProviderId } = require("../lib/model-providers");
const { savedModelConnection } = require("../lib/settings");
const audit = require("../lib/request-audit");
const { PRODUCT_NAME } = require("../lib/brand");
const { t } = require("../lib/i18n");
const behaviorDiagnostics = require("./behavior-diagnostics");
const { features } = require("../lib/feature-registry");

const MIB = 1024 * 1024;
let lastExport;
const asCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const version = value => /^[0-9]+(?:\.[0-9]+){0,4}(?:-[a-z0-9.-]{1,30})?$/i.test(value || "") ? value : "unknown";
const enumeration = (value, allowed) => allowed.includes(value) ? value : null;
const switches = ["hidden", "wallpaperEnabled", "alwaysOnTop", "hideOnFullscreen", "visionEnabled", "autonomyEnabled", "dailyTarotEnabled", "deepseekEnabled"];
const windowKeys = ["workspaceWindow", "petWindow", "stageWindow", "wallpaperWindow", "wallpaperInputWindow", "composeWindow", "dailyCardWindow"];
const blockerCodes = ["not-running", "life-off", "model-off", "model-not-configured", "quiet", "budget", "lease-held", "in-flight", "display-retry-wait", "model-retry-wait", "busy", "fullscreen"];
const sourceCodes = ["chat", "autonomy", "diary", "context", "context-warm", "vision", "chatter", "other"];
const usageResultCodes = ["running", "completed", "cancelled", "failed"];

function dimensions(bounds) {
  return { width: asCount(bounds?.width), height: asCount(bounds?.height) };
}
function windowSnapshot(key) {
  const win = state[key];
  if (!win || win.isDestroyed()) return { exists: false };
  return { exists: true, visible: win.isVisible(), ...dimensions(win.getBounds()) };
}

function resolveBuildSha(appPath, envSha = process.env.DESKTOP_PET_BUILD_SHA) {
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  if (/^[a-f0-9]{7,64}$/i.test(envSha || "")) return envSha;
  if (!appPath) return "unknown";
  const read = file => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };
  try {
    for (const root of [appPath, path.dirname(appPath)]) {
      const marker = path.join(root, ".git");
      let gitDir;
      try {
        gitDir = statSync(marker).isDirectory() ? marker : null;
      } catch { continue; }
      if (!gitDir) {
        const pointer = /^gitdir: (.+)$/.exec(read(marker));
        if (!pointer) break;
        gitDir = path.resolve(root, pointer[1]);
      }
      const head = read(path.join(gitDir, "HEAD"));
      if (fullSha.test(head)) return head;
      const ref = /^ref: (refs\/[^\s\\]+)$/.exec(head)?.[1];
      if (!ref || ref.split("/").some(part => !part || part === "." || part === "..")) break;
      const common = path.resolve(gitDir, read(path.join(gitDir, "commondir")) || ".");
      for (const dir of new Set([gitDir, common])) {
        const loose = read(path.join(dir, ref));
        if (fullSha.test(loose)) return loose;
        const packed = read(path.join(dir, "packed-refs")).split(/\r?\n/).find(line => line.endsWith(" " + ref));
        const sha = packed?.slice(0, packed.indexOf(" "));
        if (fullSha.test(sha || "")) return sha;
      }
      break;
    }
  } catch { /* Source metadata may be inaccessible. */ }
  return "unknown";
}

function createSnapshot(behaviorHistory) {
  const tarot = features.tarot.available();
  const files = {};
  const omitted = [];
  const take = (name, collect) => {
    try {
      const row = collect();
      if (row === undefined) omitted.push(name);
      else files[name] = row;
    } catch (_) { omitted.push(name); }
  };
  take("system.json", () => ({
    platform: enumeration(process.platform, ["win32", "darwin", "linux"]),
    osVersion: version(os.release()),
    arch: enumeration(process.arch, ["x64", "arm64", "ia32"]),
    electron: version(process.versions.electron), chromium: version(process.versions.chrome), node: version(process.versions.node),
  }));
  take("display.json", () => ({
    displays: screen.getAllDisplays().map((display, index) => ({
      number: index + 1, bounds: dimensions(display.bounds), workArea: dimensions(display.workArea),
      scaleFactor: Number.isFinite(display.scaleFactor) ? display.scaleFactor : null,
    })),
    windows: Object.fromEntries(windowKeys.filter(key => tarot || key !== "dailyCardWindow").map(key => [key, windowSnapshot(key)])),
  }));
  take("state.json", () => {
    const space = require("./pet-space-runtime").getActive()?.space?.snapshot();
    const scheduler = require("./autonomy").getActiveController()?.getStatus().scheduler;
    if (!space && !scheduler) return;
    return { activeSurface: enumeration(space?.activeSurface, ["pet", "wallpaper"]),
      epoch: asCount(space?.epoch), fullscreen: Boolean(state.hiddenByFullscreen),
      blocker: enumeration(scheduler?.modelBlockReason, blockerCodes),
      ...(tarot && { tarotOpen: require("./tarot").isOpen() }) };
  });
  take("reminders.json", () => require("../lib/reminder-diagnostics").snapshot(currentPack()?.id));
  take("presentation.json", () => require("./chat-presentation").diagnosticSnapshot());
  let settings;
  try { settings = readSettings(); } catch (_) { /* Omission is reported in the manifest. */ }
  take("settings.json", () => {
    if (!settings) return;
    return { ...Object.fromEntries(switches.filter(key => tarot || key !== "dailyTarotEnabled")
      .map(key => [key, settings[key] === true])),
      petScale: Number.isFinite(settings.petScale) ? settings.petScale : null,
      petIdleActivity: enumeration(settings.petIdleActivity, ["calm", "balanced", "active"]),
      hasHideShortcut: Boolean(settings.hideHotkey), hasVoiceShortcut: Boolean(settings.voiceHotkey) };
  });
  take("model.json", () => {
    if (!settings) return;
    const connection = savedModelConnection(settings);
    return { provider: isProviderId(connection.providerId) ? connection.providerId : null,
      protocol: enumeration(connection.protocol, ["chat-completions", "responses", "messages", "interactions"]),
      keySaved: Boolean(connection.keyStatus && connection.keyStatus !== "none"),
      keyReadable: connection.keyStatus === "encrypted" || connection.keyStatus === "plaintext",
      textConfigured: Boolean(connection.model), visionConfigured: Boolean(connection.visionModel) };
  });
  take("voice.json", () => {
    return { defaultDevice: settings ? !settings.audioInputDeviceId : null, busy: Boolean(state.voiceBusy),
      phase: enumeration(state.voicePhase, ["idle", "starting", "listening", "transcribing"]),
      errors: require("./voice-diagnostics").recentErrors() };
  });
  take("errors.json", () => {
    // Sanitized metadata only (lib/error-log); pending repeat counts are written first.
    const log = require("../lib/error-log").active();
    if (!log) return;
    log.flush();
    return log.readEntries();
  });
  take("resources.json", () => {
    const pack = currentPack();
    if (!pack) return;
    return { roleNumber: 1, packVersion: version(pack.version),
      petTier: pack.petTier ?? (pack.kind === "pet" ? (pack.wallpaper ? 2 : 1) : null),
      scriptLibrary: pack.scriptData ? "scriptData" : "generic",
      wallpaper: Boolean(pack.wallpaper), wallpaperFormatVersion: asCount(pack.wallpaper?.version),
      actions: Array.isArray(pack.actions) ? pack.actions.length : Object.keys(pack.actions || {}).length };
  });
  take("usage.json", () => {
    const pack = currentPack();
    if (!pack) return;
    return audit.usageRows(pack.id).map(row => ({
      source: enumeration(row.source, sourceCodes) || "other", status: enumeration(row.status, usageResultCodes),
      durationMs: asCount(row.durationMs), inputTokens: asCount(row.inputTokens),
      outputTokens: asCount(row.outputTokens), cachedTokens: asCount(row.cachedTokens),
    }));
  });
  take("behavior.json", () => behaviorHistory);
  const offsetMinutes = -new Date().getTimezoneOffset();
  const manifest = {
    schemaVersion: 1, appVersion: version(app.getVersion()),
    buildSha: resolveBuildSha(app.isPackaged ? null : app.getAppPath?.()), createdAt: new Date().toISOString(),
    utcOffsetMinutes: offsetMinutes, files: Object.keys(files), omitted,
    truncation: { voiceEntries: files["voice.json"]?.errors?.truncated || 0 },
    exclusions: ["legacy-raw-logs", "request-content", "user-data", "script-dialogue", "chat-content"],
  };
  return { files: { "manifest.json": manifest, ...files }, partial: Boolean(omitted.length) };
}

function encodeZip(files) {
  const localEntries = [], directoryEntries = [];
  let localSize = 0, directorySize = 0, rawSize = 0;
  for (const [file, value] of Object.entries(files)) {
    const name = Buffer.from(file, "ascii"), data = Buffer.from(JSON.stringify(value, null, 2) + "\n");
    rawSize += data.length;
    if (rawSize > 10 * MIB) throw new Error("DIAGNOSTIC_SIZE");
    const compressed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    const directory = Buffer.alloc(46);
    const checksum = crc32(data);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    local.copy(directory, 6, 4, 30);
    directory.writeUInt32LE(localSize, 42);
    localEntries.push(local, name, compressed);
    directoryEntries.push(directory, name);
    localSize += local.length + name.length + compressed.length;
    directorySize += directory.length + name.length;
    if (localSize + directorySize + 22 > 5 * MIB) throw new Error("DIAGNOSTIC_SIZE");
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directoryEntries.length / 2, 8);
  end.writeUInt16LE(directoryEntries.length / 2, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(localSize, 16);
  return Buffer.concat([...localEntries, ...directoryEntries, end]);
}
async function exportDiagnostic(owner) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
  // RTL isolation belongs in display text, not in the saved filename.
  const defaultPath = t("diagnostics.export.file_name", { app: PRODUCT_NAME, stamp }).replace(/\p{Bidi_Control}/gu, "");
  const picked = await dialog.showSaveDialog(owner, { title: t("diagnostics.export.title"),
    defaultPath, filters: [{ name: t("diagnostics.export.filter"), extensions: ["zip"] }] });
  if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };
  let behaviorHistory;
  try {
    const tree = require("./pet-space-runtime").getActive()?.tree?.diagnosticState();
    behaviorHistory = await behaviorDiagnostics.snapshot(tree, currentPack()?.id);
  } catch { /* Omission is reported in the manifest. */ }
  const { files, partial } = createSnapshot(behaviorHistory);
  const data = encodeZip(files);
  const parent = path.dirname(picked.filePath);
  const temp = await fs.mkdtemp(path.join(parent, ".pet-diagnostic-"));
  const target = path.join(temp, "diagnostic.zip");
  try {
    await fs.writeFile(target, data, { flag: "wx" });
    await fs.rename(target, picked.filePath);
  } finally {
    await fs.unlink(target).catch(() => {});
    await fs.rmdir(temp).catch(() => {});
  }
  lastExport = { filePath: picked.filePath, at: Date.now(), partial };
  return { ok: true, partial };
}
function openLastDiagnostic() {
  if (!lastExport) return false;
  shell.showItemInFolder(lastExport.filePath);
  return true;
}
function getDiagnosticStatus() {
  return lastExport ? { at: lastExport.at, partial: lastExport.partial } : null;
}
module.exports = { createSnapshot, encodeZip, exportDiagnostic, openLastDiagnostic, getDiagnosticStatus, resolveBuildSha };
