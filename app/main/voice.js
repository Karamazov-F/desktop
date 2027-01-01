const { t } = require("../lib/i18n");
const agent = require("../lib/agent");
const { createVoiceGate, voiceReleaseTooSoon } = require("../lib/voice-session");
const { state, currentPack } = require("./state");
const { petHostOf } = require("./pet-host");

const gate = createVoiceGate();
let voiceOwner = null;
let voiceSurface = "compose";
let voicePresentation = null;
let recordingLimitNote = "";
/** Autonomy busy token held from beginVoice through STT settle or cancel. */
let voiceAutonomyToken = null;

function isActive(sessionId) {
  return gate.isActive(sessionId);
}

function sendRecord(payload) {
  // The page that records is the one the pet is drawn in: the pet window or the stage.
  petHostOf(state)?.webContents.send("voice-record", payload);
}

function notifyVoice(next, extra = {}) {
  state.voicePhase = next;
  const payload = { state: next, surface: voiceSurface, sessionId: gate.current(), owner: voiceOwner && { ...voiceOwner }, ...extra };
  petHostOf(state)?.webContents.send("voice-state", payload);
  if (state.chatWindow && !state.chatWindow.isDestroyed()) {
    state.chatWindow.webContents.send("voice-state", payload);
  }
  if (state.composeWindow && !state.composeWindow.isDestroyed()) {
    state.composeWindow.webContents.send("voice-state", payload);
  }
  if (state.wallpaperInputWindow && !state.wallpaperInputWindow.isDestroyed()) {
    state.wallpaperInputWindow.webContents.send("voice-state", payload);
  }
  if (next === "idle" && voiceSurface === "compose") {
    const compose = require("./compose");
    if (extra && extra.note) compose.holdComposeForNote(extra.note);
    else {
      state.composeVoicePin = false;
      compose.scheduleComposeHoverClose();
    }
    compose.syncOutsideWatch();
  }
}

async function handleTranscribedText(text, { sessionId = gate.current() } = {}) {
  const stale = () => ({ text: "", sent: false, stale: true, idleNotified: true });
  if (!isActive(sessionId)) return stale();
  if ((voicePresentation && !voicePresentation.isCurrent()) || !voiceOwner || currentPack()?.id !== voiceOwner.roleId ||
      !agent.isSessionCurrent(voiceOwner.roleId, voiceOwner.version)) {
    cancelVoice(sessionId);
    return stale();
  }
  const cleaned = typeof text === "string" ? text.trim() : "";
  if (!cleaned) {
    failTranscribe(sessionId, t("errors.voice.unclear"));
    return { text: "", sent: false, idleNotified: true };
  }
  const payload = { text: cleaned, sessionId, owner: { ...voiceOwner }, surface: voiceSurface, draft: true };
  const win = voiceSurface === "chat" ? state.chatWindow
    : voiceSurface === "wallpaper" ? state.wallpaperInputWindow : state.composeWindow;
  if (!win || win.isDestroyed()) {
    failTranscribe(sessionId, t("errors.voice.input_closed"));
    return { text: "", sent: false, idleNotified: true };
  }
  if (voiceSurface === "compose") require("./compose").openComposeWindow({ focus: true });
  win.webContents.send("voice-transcript", payload);
  return { text: cleaned, sent: false, draft: true, owner: payload.owner, idleNotified: false };
}

async function beginVoice(source = "hotkey", { surface } = {}) {
  const runtime = require("./pet-space-runtime").getActive(), body = runtime?.presentation();
  surface ||= body?.endpoint === "wallpaper" ? "wallpaper" : "compose";
  if (surface !== "chat" && body && (body.endpoint === "wallpaper") !== (surface === "wallpaper")) {
    return { ok: false, error: t("errors.voice.pet_moved") };
  }
  if (surface !== "chat" && runtime && !body) return { ok: false, error: t("errors.voice.pet_hidden") };
  const presentation = surface === "chat" ? null : require("./reply-service").capturePetPresentation();
  if (surface !== "chat" && runtime && !presentation) return { ok: false, error: t("errors.voice.input_hidden") };
  const started = gate.begin();
  if (!started.ok) { presentation?.release?.(); return started; }
  const pack = currentPack?.();
  voiceOwner = pack ? { roleId: pack.id, version: agent.sessionVersion(pack.id) } : null;
  voiceSurface = ["chat", "wallpaper"].includes(surface) ? surface : "compose";
  voicePresentation = presentation;
  state.voiceSurface = voiceSurface;
  state.voiceBusy = true;
  try {
    const autonomy = require("./autonomy");
    // Cover record → STT → draft/fail. endVoice must NOT release.
    voiceAutonomyToken = autonomy.beginUserTask
      ? autonomy.beginUserTask("voice", started.sessionId)
      : null;
    if (!voiceAutonomyToken) autonomy.notifyBusy("voice", true);
  } catch (_) {}
  try { require("./autonomy").notifyActivity("voice"); } catch (_) {}
  state.voiceSession = started.sessionId;
  state.voiceStartedAt = Date.now();
  state.voiceSource = (typeof source === "object" ? source?.source : source) === "hold" ? "hold" : "hotkey";
  if (voiceSurface === "compose") {
    const compose = require("./compose");
    compose.cancelComposeNoteHold(); state.composeVoicePin = true;
    compose.syncOutsideWatch(); compose.openComposeWindow({ focus: false, expand: true });
  }
  notifyVoice("starting", { source: state.voiceSource });
  sendRecord({ cmd: "start", sessionId: started.sessionId });
  return started;
}

async function endVoice(sessionId = gate.current(), limitReached = false) {
  if (!isActive(sessionId)) return { ok: false, ignored: true, sessionId: gate.current() };
  // A manual stop may already be in flight when the recorder hits the cap.
  const stopping = state.voicePhase === "transcribing";
  if (stopping && (!limitReached || recordingLimitNote)) return { ok: false, ignored: true, sessionId };
  if (state.voicePhase === "starting") return cancelVoice(sessionId);
  if (!stopping && state.voicePhase !== "listening") return { ok: false, ignored: true, sessionId };
  if (!stopping && voiceReleaseTooSoon(state.voiceSource, state.voiceStartedAt)) {
    cancelVoice(sessionId);
    try {
      // A line with no action: only a notice reaches every host (the stage takes no line-only play).
      require("./pet-window").floatText(t("errors.voice.too_early"));
    } catch (err) {
      console.warn("voice too early", err && err.message);
    }
    return { ok: false, error: "too-short", sessionId };
  }
  if (!stopping) sendRecord({ cmd: "stop", sessionId });
  recordingLimitNote = limitReached ? t("voice.input.limit_reached") : "";
  notifyVoice("transcribing", limitReached ? { limitReached, note: recordingLimitNote } : {});
  return { ok: true, sessionId };
}

function recordingReady(sessionId) {
  if (!isActive(sessionId) || state.voicePhase !== "starting") return { ok: false, ignored: true };
  state.voiceStartedAt = Date.now();
  notifyVoice("listening", { source: state.voiceSource });
  return { ok: true, sessionId };
}

function cancelForSurface(contents) {
  const target = voiceSurface === "chat" ? state.chatWindow
    : voiceSurface === "wallpaper" ? state.wallpaperInputWindow : state.composeWindow;
  const owns = win => win && !win.isDestroyed() && win.webContents === contents;
  if (!owns(petHostOf(state)) && !owns(target)) return { ok: false, ignored: true };
  return cancelVoice(gate.current());
}

function cancelVoice(sessionId, extra = {}) {
  const result = gate.cancel(sessionId);
  if (!result.ok) return result;
  voiceOwner = null; voicePresentation?.release?.(); voicePresentation = null;
  recordingLimitNote = "";
  state.voiceBusy = false;
  releaseVoiceAutonomy(result.sessionId);
  state.voiceHotkeyArmed = false;
  state.voiceStartedAt = 0;
  sendRecord({ cmd: "cancel", sessionId: result.sessionId });
  notifyVoice("idle", { cancelled: true, ...extra });
  return result;
}

function settleTranscribed(sessionId, result) {
  // Give the compose notice its normal reading time even after a fast result.
  const note = voiceSurface === "compose" ? recordingLimitNote : "";
  const finished = finishVoice(sessionId);
  if (finished.ok && !(result && result.idleNotified)) {
    notifyVoice("idle", { text: (result && result.text) || "", ...(note ? { note, suppressPetFloat: true } : {}) });
  }
  return finished;
}

function failTranscribe(sessionId, message) {
  const owner = voiceOwner;
  const finished = finishVoice(sessionId);
  if (finished.ok) {
    const target = voiceSurface === "chat" ? state.chatWindow
      : voiceSurface === "wallpaper" ? state.wallpaperInputWindow : state.composeWindow;
    notifyVoice("idle", { owner, note: message, suppressPetFloat: Boolean(target && !target.isDestroyed()) });
  }
  return finished;
}

function releaseVoiceAutonomy(sessionId) {
  try {
    const autonomy = require("./autonomy");
    const token = voiceAutonomyToken;
    // Only release if token matches this session — old cancel must not unlock new.
    if (token && String(token.id) === String(sessionId)) {
      if (typeof autonomy.endUserTask === "function") autonomy.endUserTask(token);
      voiceAutonomyToken = null;
    } else if (!token) {
      autonomy.notifyBusy("voice", false);
    }
  } catch (_) {}
}

function finishVoice(sessionId) {
  const result = gate.finish(sessionId);
  if (!result.ok) return result;
  voiceOwner = null; voicePresentation?.release?.(); voicePresentation = null;
  recordingLimitNote = "";
  state.voiceBusy = false;
  releaseVoiceAutonomy(result.sessionId);
  state.voiceHotkeyArmed = false;
  state.voiceStartedAt = 0;
  return result;
}

function toggleVoiceHotkey() {
  if (state.voiceBusy || state.voiceHotkeyArmed) {
    state.voiceHotkeyArmed = false;
    return endVoice();
  }
  state.voiceHotkeyArmed = true;
  return beginVoice("hotkey");
}

module.exports = {
  isActive,
  notifyVoice,
  handleTranscribedText,
  beginVoice,
  recordingReady,
  cancelForSurface,
  endVoice,
  cancelVoice,
  finishVoice,
  settleTranscribed,
  failTranscribe,
  toggleVoiceHotkey,
};
