"use strict";
const { t } = require("../lib/i18n");
const { randomUUID } = require("node:crypto");
const { state, activePack, userData } = require("./state");
const agent = require("../lib/agent");
const ledger = require("../lib/chat-presentation");
const pending = new Map();
let acknowledged = 0, expired = 0, lastAckMs = null;
function release(item) { item.presentation?.release?.(); item.cueController?.abort(); }
function eligible(win) {
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized?.() || state.hiddenByFullscreen ||
      require("./wallpaper").getActive()?.snapshot()?.fullscreen === true) return false;
  if (win.key === "chat" && !win.isFocused()) return false;
  const bounds = win.getBounds?.(), screen = require("electron")?.screen;
  if (bounds && screen?.getAllDisplays && !screen.getAllDisplays().some(display => {
    const box = display.bounds;
    return bounds.x < box.x + box.width && bounds.x + bounds.width > box.x && bounds.y < box.y + box.height && bounds.y + bounds.height > box.y;
  })) return false;
  return true;
}
function safeRecord(roleId, messageId, status) {
  try { ledger.record(userData(), roleId, messageId, status); return true; } catch (error) { console.warn("展示确认未保存", error.code || error.name); return false; } // i18n-keep: 开发日志，界面通过独立状态文案显示
}
function cancel(proof) {
  const item = pending.get(proof?.id);
  if (!item) return;
  pending.delete(proof.id); clearTimeout(item.timer); release(item);
}
function cancelAll() {
  for (const item of pending.values()) { clearTimeout(item.timer); release(item); }
  pending.clear();
}
function arm(id, item) {
  clearTimeout(item.timer); const generation = item.generation = (item.generation || 0) + 1;
  item.timer = setTimeout(() => {
    if (pending.get(id) !== item || item.generation !== generation) return;
    pending.delete(id); expired++; release(item); safeRecord(item.roleId, item.messageId, "NOT_SHOWN");
  }, 30_000); item.timer.unref?.();
}
function offer({ roleId, version, messageId, window, onDisplayed, presentation, actions }) {
  if ((presentation && !presentation.isCurrent()) || !eligible(window) || activePack()?.id !== roleId || !agent.isSessionCurrent(roleId, version)) {
    presentation?.release?.(); safeRecord(roleId, messageId, "NOT_SHOWN"); return null;
  }
  const id = randomUUID();
  const item = { roleId, version, messageId, window, onDisplayed, presentation, actions, nextCue: 0, offeredAt: Date.now(),
    cueController: actions?.length ? new AbortController() : null };
  arm(id, item);
  pending.set(id, item);
  return { id, roleId, version };
}
function owns(item, event, proof) {
  return item && (!item.presentation || item.presentation.isCurrent()) && event?.sender === item.window.webContents &&
    event.senderFrame === event.sender.mainFrame && proof.roleId === item.roleId && proof.version === item.version &&
    eligible(item.window) && activePack()?.id === item.roleId && agent.isSessionCurrent(item.roleId, item.version);
}
function renew(event, proof) {
  const item = pending.get(proof?.id);
  if (!owns(item, event, proof)) return { ok: false, stale: true };
  arm(proof.id, item); return { ok: true }; // Still pending: never presentation evidence.
}
function ack(event, proof) {
  const item = pending.get(proof?.id);
  if (!owns(item, event, proof)) return { ok: false, stale: true };
  // A renderer ACK follows actual DOM paint. It proves presentation, not that
  // a human read or listened to every word.
  if (!safeRecord(item.roleId, item.messageId, "DISPLAYED")) return { ok: false, error: t("chat.receipt.ack_failed") };
  clearTimeout(item.timer); release(item); pending.delete(proof.id);
  acknowledged++;
  lastAckMs = Math.max(0, Date.now() - item.offeredAt);
  item.onDisplayed?.();
  return { ok: true };
}
async function playCue(event, proof, ref) {
  const item = pending.get(proof?.id);
  if (!owns(item, event, proof) || !item.actions || ref !== item.nextCue || !item.actions[ref]) return null;
  item.nextCue++;
  let actionStarted;
  const result = require("./pet-window").sendPlay(item.actions[ref], null, null, {
    onDispatched(identity) {
      actionStarted = require("./pet-life").getActive()?.waitForActionStart(identity, item.cueController.signal);
    },
  });
  if (!result?.ok || !actionStarted) return null;
  const startedAt = await actionStarted;
  return startedAt !== null && pending.get(proof.id) === item && owns(item, event, proof)
    ? Math.max(0, 450 - (performance.now() - startedAt)) : null;
}
function diagnosticSnapshot() {
  return { awaitingAck: pending.size, acknowledged, expired, lastAckMs };
}
module.exports = { offer, ack, renew, cancel, cancelAll, eligible, playCue, diagnosticSnapshot };
