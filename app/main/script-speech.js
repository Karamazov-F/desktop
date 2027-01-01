"use strict";

const { randomUUID } = require("node:crypto");
const { holdMs } = require("../lib/speech-bubble");

function createScriptSpeech({ capture, timers = globalThis }) {
  let pending;

  function say(text, { signal, applied = () => {}, grabId, invitationSignal }) {
    if (signal.aborted || typeof text !== "string" || !text.trim()) return false;
    if (pending && invitationSignal === pending.signal) pending.yieldInvitation();
    if (pending) return false;
    const presentation = capture(), wc = presentation?.window.webContents, frame = wc?.mainFrame;
    if (!frame) { presentation?.release?.(); return false; }
    const token = randomUUID();
    return new Promise(resolve => {
      let timer, painted = false;
      const finish = (ok, retract = !ok) => {
        pending = null;
        timers.clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (retract) {
          try { if (wc.mainFrame === frame) wc.send("autonomy-display-cancel", { token }); } catch { /* closed */ }
        }
        presentation.release?.();
        resolve(ok);
      };
      const abort = () => finish(false);
      const yieldInvitation = () => { if (painted) finish(true, true); };
      pending = { wc, frame, token, signal, yieldInvitation, ack(status) {
        if (signal.aborted || !presentation.isCurrent()) { finish(false); return false; }
        if (status === "NOT_SHOWN") { finish(false); return true; }
        if (status === "FINISHED" && painted) { finish(true); return true; }
        if (status !== "DISPLAYED" || painted) return false;
        painted = true;
        applied();
        timers.clearTimeout(timer);
        timer = timers.setTimeout(abort, holdMs(text) + 8_000);
        return true;
      } };
      timer = timers.setTimeout(abort, 8_000);
      signal.addEventListener("abort", abort, { once: true });
      try { wc.send("autonomy-display", { kind: "script", token, text, ...(grabId !== undefined && { grabId }) }); }
      catch { finish(false); }
    });
  }

  function ack(event, payload) {
    const current = pending;
    if (!current || event?.sender !== current.wc || event.senderFrame !== current.frame ||
        event.senderFrame !== event.sender.mainFrame) return false;
    return payload?.token === current.token && current.ack(payload.status);
  }

  return { say, ack };
}

module.exports = { createScriptSpeech };
