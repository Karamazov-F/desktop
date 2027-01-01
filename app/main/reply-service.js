"use strict";
const { state, activePack } = require("./state");
const agent = require("../lib/agent");
const { createReplyChoices } = require("./reply-choices");
function broadcast(channel, value) {
  const sent = new Set();
  for (const win of Object.values(state)) {
    if (!win?.webContents || sent.has(win.webContents) || win.isDestroyed?.()) continue;
    sent.add(win.webContents);
    win.webContents.send(channel, value);
  }
}
function owner() {
  const pack = activePack();
  return pack ? { roleId: pack.id, version: agent.sessionVersion(pack.id) } : null;
}
const choices = createReplyChoices({ currentOwner: owner,
  broadcast: value => broadcast("reply-choices-invalidated", value) });
function prepare(reply, roleId, version, { dailyTarotInvitation = false } = {}) {
  const owner = { roleId, version };
  reply.choices = choices.offer(reply.replyOptions, owner, { dailyTarotInvitation });
  delete reply.replyOptions;
  return reply;
}
function petPresentation() {
  const runtime = require("./pet-space-runtime").getActive();
  if (runtime?.space?.snapshot()?.travel) return null;
  const body = runtime?.presentation();
  if (!body || !body.isCurrent()) return null;
  const window = body.endpoint === "wallpaper" ? state.wallpaperInputWindow : body.window;
  return require("./chat-presentation").eligible(window) ? { ...body, window } : null;
}
// A request owns one actual presentation, including a transient input hide.
// Release listeners when it settles; an invalidated lease never becomes current again.
function capturePetPresentation() {
  const selected = petPresentation();
  if (!selected) return null;
  let revoked = false;
  const revoke = () => { revoked = true; release(); };
  const release = () => { for (const event of ["hide", "closed"]) selected.window.removeListener?.(event, revoke); };
  for (const event of ["hide", "closed"]) selected.window.once?.(event, revoke);
  return { ...selected, release, isCurrent: () => {
    const live = petPresentation();
    return !revoked && selected.isCurrent() && live?.token === selected.token && live.window === selected.window;
  } };
}
function selectedWindow() {
  const presentation = require("./chat-presentation");
  if (presentation.eligible(state.chatWindow) && state.chatWindow.isFocused?.()) return state.chatWindow;
  return petPresentation()?.window || null;
}
const failureRequests = new Set();
function reportFailure(error, { window, roleId, requestId, presentation } = {}) {
  if (roleId && activePack()?.id !== roleId) return false;
  const target = window || selectedWindow();
  if (presentation !== undefined && target !== state.chatWindow && !presentation?.isCurrent()) return false;
  if (!require("./chat-presentation").eligible(target)) return false;
  const text = require("../lib/llm-failure").llmFailure(error).error;
  if (requestId != null && failureRequests.has(requestId)) return false;
  if (requestId != null) {
    failureRequests.add(requestId);
    while (failureRequests.size > 256) failureRequests.delete(failureRequests.values().next().value);
  }
  target.webContents.send("llm-failure", { text });
  return true;
}
module.exports = { choices, prepare, petPresentation, capturePetPresentation, selectedWindow, reportFailure, broadcast };
