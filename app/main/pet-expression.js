"use strict";
const { randomUUID } = require("node:crypto");
const { get } = require("../lib/expression-catalog");
const { accepts, tag } = require("../lib/model-expressions");
const { state, userData } = require("./state");
const chatLog = require("../lib/chat-log");
const { DEFAULT_TTL_MS } = require("../lib/chat-turn-control");

function target() {
  const runtime = require("./pet-space-runtime").getActive();
  if (runtime?.space?.snapshot()?.travel) return null;
  const body = runtime?.presentation();
  if (!body?.isCurrent()) return null;
  const window = body.window;
  if (!window?.webContents || window.isDestroyed?.() || window.webContents.isDestroyed?.() || window.isVisible?.() === false) return null;
  return { window, token: body.token };
}

function beginThinking(id, current, signal) {
  let display = null, deadline;
  function stop() {
    clearTimeout(timer);
    clearTimeout(deadline);
    signal?.removeEventListener("abort", stop);
    if (display && !display.window.isDestroyed() && !display.window.webContents.isDestroyed?.())
      display.window.webContents.send("pet-expression", { owner: id, kind: "end" });
    display = null;
  }
  const timer = setTimeout(() => {
    if (signal?.aborted || !current()) return;
    display = target();
    display?.window.webContents.send("pet-expression", { id: "think", owner: id, kind: "think" });
  }, 1000);
  // Match the chat turn deadline even when an upstream request ignores abort.
  deadline = setTimeout(stop, DEFAULT_TTL_MS);
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return stop;
}

// Only journalled script expressions request a receipt. A successful send
// does not imply that the floating slot was visible or accepted the frame.
const pending = new Map();
function watchPaint(display, witness) {
  const token = randomUUID();
  const frame = display.window.webContents.mainFrame;
  witness(new Promise(resolve => {
    const timer = setTimeout(() => finish(false), 3000);
    timer.unref?.();
    function finish(visible) {
      clearTimeout(timer);
      pending.delete(token);
      resolve(visible);
    }
    pending.set(token, { display, frame, finish });
  }));
  return token;
}
function confirmPaint(event, token) {
  const visible = target();
  if (!visible || event?.sender !== visible.window.webContents ||
      !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false;
  if (typeof token !== "string" || token.length !== 36) return false;
  const entry = pending.get(token);
  if (!entry || entry.frame !== event.senderFrame || entry.display.token !== visible.token ||
      entry.display.window !== visible.window) return false;
  entry.finish(true);
  return true;
}

function show(id, witness) {
  if (!get(id) || !accepts(id)) return false;
  const display = target();
  if (!display) return false;
  display.window.webContents.send("pet-expression", { id, kind: "model",
    ...(witness ? { receipt: watchPaint(display, witness) } : {}) });
  return true;
}

function record(reply, roleId, { chat = false, ...meta } = {}) {
  const id = reply?.expressionId;
  if (!accepts(id) || (!show(id) && !chat)) return false;
  chatLog.appendChatRow(userData(), roleId, "expression", "", {
    ...meta, expressionId: id, messageId: randomUUID(), display_status: "DISPLAYED",
  });
  if (meta.source !== "chat") require("../lib/agent").pushHistory(roleId, "assistant", tag(id));
  return true;
}

function notifyChat(expressionId) {
  const chat = state.chatWindow;
  if (chat && !chat.isDestroyed()) chat.webContents.send("chat-turn", { reply: { expressionId } });
}

module.exports = { beginThinking, show, confirmPaint, record, notifyChat };
