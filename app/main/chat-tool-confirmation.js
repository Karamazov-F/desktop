"use strict";

const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");

const CHANNEL = "chat-tool-confirmation";
const TIMEOUT_MS = 60_000;

function createChatToolConfirmation({ ownsWindow, now = () => performance.now(), schedule = setTimeout,
  clear = clearTimeout } = {}) {
  let pending;

  function offer({ window, tool, signal, isCurrent }) {
    const visible = () => !window.isDestroyed() && window.isVisible() && !window.isMinimized?.();
    if (pending || !window || !visible() || signal.aborted || !isCurrent()) return Promise.resolve(false);
    const contents = window.webContents;
    const frame = contents.mainFrame;
    if (!frame) return Promise.resolve(false);
    const id = randomUUID();
    const expires = now() + TIMEOUT_MS;
    return new Promise(resolve => {
      let timer;
      const valid = () => !signal.aborted && now() < expires && visible() && isCurrent() && contents.mainFrame === frame;
      const dismiss = () => settle(false);
      const windowEvents = ["hide", "closed", "minimize"];
      function settle(approved) {
        if (pending?.id !== id) return;
        pending = undefined;
        clear(timer);
        signal.removeEventListener("abort", dismiss);
        for (const event of windowEvents) window.removeListener?.(event, dismiss);
        contents.removeListener?.("render-process-gone", dismiss);
        contents.removeListener?.("did-navigate", dismiss);
        try {
          if (!window.isDestroyed() && !contents.isDestroyed?.() && contents.mainFrame === frame) contents.send(CHANNEL, { id });
        } catch {}
        resolve(approved);
      }
      pending = { window, frame, id, tool, settle, valid };
      timer = schedule(dismiss, TIMEOUT_MS);
      signal.addEventListener("abort", dismiss, { once: true });
      for (const event of windowEvents) window.once?.(event, dismiss);
      contents.once?.("render-process-gone", dismiss);
      contents.once?.("did-navigate", dismiss);
      try { contents.send(CHANNEL, { id, tool }); } catch { dismiss(); }
    });
  }

  function respond(event, id, approved) {
    const item = pending;
    if (!item || !ownsWindow(event, item.window) || event.senderFrame !== item.frame) return false;
    if (typeof id !== "string" || id !== item.id || typeof approved !== "boolean") return false;
    const valid = item.valid();
    item.settle(approved && valid);
    return valid;
  }

  // Takes back an offer whose feature just became unavailable. The chat turn itself goes on.
  function withdraw(tools) {
    if (pending && tools.includes(pending.tool)) pending.settle(false);
  }

  return { offer, respond, withdraw };
}

module.exports = { createChatToolConfirmation };
