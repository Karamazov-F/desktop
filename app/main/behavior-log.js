"use strict";
const { ipcMain } = require("electron");
const { state } = require("./state");
const { createBehaviorLog, normalizeEvent, PAGE_KINDS } = require("../lib/behavior-log");
const diagnostics = require("./behavior-diagnostics");
const now = () => Date.now();
const log = createBehaviorLog({ now });
const writes = new WeakMap();
let preparedPackId = null;
let packPrepared = false;

function prepareActivePack(id) {
  preparedPackId = typeof id === "string" && id.trim() ? id.trim() : null;
  packPrepared = true;
}

function activePackId() {
  return packPrepared ? preparedPackId : null;
}

function reset() { log.reset(); }
function report(kind, extras = {}, scriptPoke = false) {
  const id = activePackId();
  if (typeof id !== "string" || !id.trim()) return { ok: false, reason: "pack" };
  const result = log.record(id, { ...extras, kind }, { scriptPoke });
  if (result.stored && ["poke", "pet_head", "drop", "throw", "call_out", "hover"].includes(kind)) {
    require("./pet-space-runtime").getActive()?.noteInteraction?.();
  }
  if (result.stored) {
    diagnostics.recordBehavior(result.entry, currentSpace);
    if (!scriptPoke) {
      try { require("./behavior-wake").tryWake(result.entry); } catch (_) { /* recording is independent of wake availability */ }
    }
  }
  return result;
}
function currentSpace() { return require("./pet-space-runtime").getActive()?.space?.get?.(); }
function onReport(event, payload) {
  const windows = [state.petWindow, state.stageWindow, state.wallpaperWindow, state.wallpaperInputWindow];
  if (!windows.some(win => win && !win.isDestroyed() && win.webContents === event?.sender) ||
      !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame) return { ok: false, reason: "sender" };
  const at = now();
  const bucket = (writes.get(event.sender) || []).filter(time => at - time < 1000);
  writes.set(event.sender, bucket);
  if (bucket.length >= 60) return { ok: false, reason: "rate" };
  bucket.push(at);
  if (!payload || (Object.getPrototypeOf(payload) !== Object.prototype && Object.getPrototypeOf(payload) !== null)) {
    return { ok: false, reason: "type" };
  }
  if (!PAGE_KINDS.includes(payload.kind)) return { ok: false, reason: "kind" };
  if (["fall_asleep", "wake_up"].includes(payload.kind)) return { ok: false, reason: "kind" };
  if (payload.pokeId !== undefined && (payload.kind !== "poke" || !Number.isSafeInteger(payload.pokeId) || payload.pokeId < 1)) {
    return { ok: false, reason: "poke-id" };
  }
  const runtime = require("./pet-space-runtime").getActive();
  const location = runtime?.space?.snapshot();
  const surface = [state.petWindow, state.stageWindow].some(win => win?.webContents === event.sender) ? "pet" : "wallpaper";
  if (!location?.activeSurface || surface !== location.activeSurface) return { ok: false, reason: "stale" };
  if (payload.roleId !== undefined || payload.generation !== undefined) {
    const allowSleepingPoke = payload.kind === "poke" && payload.asleep === true && event.sender === state.stageWindow?.webContents;
    if (!require("./pet-life").getActive()?.acceptsIdentity(payload, event.sender, allowSleepingPoke)) return { ok: false, reason: "stale" };
  }
  const normalized = normalizeEvent(payload);
  if (!normalized.ok) return normalized;
  const scriptPoke = payload.pokeId !== undefined && runtime?.tree?.takeScriptPoke?.(event, payload);
  return report(normalized.event.kind, { ...normalized.event, space: location.space }, scriptPoke);
}
function syncPack() {
  if (log.packId !== null && log.packId !== (activePackId() || null)) { reset(); return false; }
  return true;
}
function peekForModel() { syncPack(); return log.peekForModel(); }
function recentForSchedule() { return syncPack() ? log.recentForSchedule() : []; }
function commitForModel(arg) { return syncPack() ? log.commitForModel(arg) : { ok: false }; }
function registerBehaviorLogIpc() {
  ipcMain.handle("report-behavior", (event, payload) => onReport(event, payload));
}
// long_idle 尚无调用方；闲置时长规则将在后续 PR 接线。
module.exports = { report, onReport, peekForModel, recentForSchedule, commitForModel, reset, registerBehaviorLogIpc, prepareActivePack };
