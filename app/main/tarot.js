const path = require("path");
const { pathToFileURL } = require("url");
const crypto = require("crypto");
const { BrowserWindow, ipcMain, screen, dialog } = require("electron");
const taskbarWindow = require("./taskbar-window");
const appState = require("./state");
const petHostApi = require("./pet-host");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { VolatileTarotSessionStore } = require("../lib/tarot-volatile");
const { readTarot, validateProposal, readingFailure } = require("../lib/tarot-reading");
const { withDeadline } = require("../lib/tarot-deadline");
const { t, tOr } = require("../lib/i18n");
const { tarotMinimum } = require("../lib/tarot-layout");
const { features } = require("../lib/feature-registry");

let store, stage, owner, request, epoch = 0, registered = false;
const USER_ACTIONS = new Set(["confirm", "select", "retry"]);
const READING_DEADLINE_MS = 55000;

function resolveOwner(pack = appState.currentPack()) {
  if (!pack) throw new Error(t("tarot.error.no_character"));
  if (!pack.id || (pack.resourcePackId && (!pack.cardId || pack.id !== pack.cardId))) {
    throw new Error(t("tarot.error.owner_unknown"));
  }
  return pack.cardId || pack.id;
}

function sessions() {
  if (!store) store = new VolatileTarotSessionStore();
  return store;
}

function publish(snapshot) {
  if (stage && !stage.isDestroyed()) stage.webContents.send("tarot-state", snapshot);
  return snapshot;
}

function notifyCharacterChanged() {
  if (!stage || stage.isDestroyed()) return;
  try {
    if (owner !== resolveOwner()) { invalidateChangedOwner(); return; }
    if (request) {
      const packet = sessions().sealed(owner); abortReading();
      if (sessions().get(owner)?.phase === "waiting") readingError(t("tarot.error.persona_changed"), packet.requestEpoch);
    }
  } catch (error) { abortReading(); const reply = failReply(error); publish({ ...reply.snapshot, notice: reply.error }); }
}

function internal(action, args = {}) {
  const current = sessions().get(owner);
  if (!current) throw new Error(t("tarot.error.ended"));
  return sessions().command(owner, { sessionId: current.sessionId, revision: current.revision,
    commandId: crypto.randomUUID(), action, args });
}

function abortReading() { epoch++; request?.abort(); request = null; }

function allowedSender(event, onlyStage = false, pages = ["index.html", "chat.html", "compose.html", "pet-menu.html"]) {
  if (!event?.sender || event.senderFrame !== event.sender.mainFrame || event.sender.isDestroyed()) return false;
  if (onlyStage) return Boolean(stage && !stage.isDestroyed() && event.sender === stage.webContents);
  const allowed = pages
    .map(name => pathToFileURL(appState.appFile("renderer", name)).href);
  const page = require("./workspace").pageForContents(event.sender);
  if (page && pages.includes(page.key + ".html")) {
    const url = new URL(event.senderFrame.url); url.search = "";
    return allowed.includes(url.href);
  }
  return allowed.includes(event.senderFrame.url);
}

function currentStage(event) {
  if (!allowedSender(event, true)) throw new Error(t("tarot.error.table_sender"));
  if (!features.tarot.available()) return false;
  if (!owner || resolveOwner() !== owner) throw new Error(t("tarot.error.table_owner_changed"));
  return true;
}

function failReply(error) {
  let snapshot = null;
  try { snapshot = owner ? sessions().get(owner) : null; } catch (_) {}
  return { ok: false, error: String(error?.message ||
    tOr("tarot.error.unavailable", undefined, "Table unavailable. Try again.")), snapshot };
}

function reportOpenError(error) {
  dialog.showErrorBox(tOr("tarot.error.open_title", undefined, "Tarot table didn't open"), failReply(error).error);
}

function createStage() {
  if (stage && !stage.isDestroyed()) { stage.show(); stage.focus(); return; }
  const { state } = appState;
  const bounds = petHostApi.petHost(state)?.getBounds();
  const work = (bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea;
  const width = Math.min(1120, work.width), height = Math.min(780, work.height);
  const minimum = tarotMinimum(work);
  const win = hardenWindow(taskbarWindow.create(BrowserWindow, { width, height,
    x: work.x + Math.round((work.width - width) / 2), y: work.y + Math.round((work.height - height) / 2),
    minWidth: minimum.width, minHeight: minimum.height,
    frame: false, show: false, resizable: true, backgroundColor: "#1D1A17", title: t("tarot.window.title"),
    webPreferences: { ...browserWebPreferences(), preload: appState.appFile("tarot-preload.js") },
  }));
  stage = win;
  win.once("ready-to-show", () => { if (!win.isDestroyed()) win.show(); });
  win.on("close", () => { abortReading(); if (owner) sessions().clear(owner); });
  win.on("closed", () => {
    if (stage !== win) return;
    stage = null; owner = null; abortReading();
  });
  win.loadFile(appState.appFile("renderer", "tarot.html"));
}

function openTarot(proposal = {}, { defer = false, expectedOwner } = {}) {
  if (!features.tarot.available()) return { ok: false, reason: "unavailable" };
  const nextOwner = resolveOwner();
  if (expectedOwner && nextOwner !== expectedOwner) throw new Error(t("tarot.error.proposal_owner_changed"));
  if (stage && !stage.isDestroyed() && owner !== nextOwner) invalidateChangedOwner();
  if (stage && !stage.isDestroyed() && owner !== nextOwner) throw new Error(t("tarot.error.old_table_closing"));
  owner = nextOwner;
  let snapshot = sessions().get(owner);
  if (!snapshot) snapshot = sessions().open(owner, { question: proposal.question || "", spread: proposal.spread || "three", reversed: false });
  if (defer) setImmediate(() => {
    try { if (features.tarot.available() && owner === nextOwner && resolveOwner() === nextOwner && sessions().get(owner)?.sessionId === snapshot.sessionId) createStage(); }
    catch (error) { reportOpenError(error); }
  });
  else createStage();
  return { pending: true, sessionId: snapshot.sessionId };
}

async function interpret(command) {
  if (!features.tarot.available()) return { ok: false, reason: "unavailable" };
  const current = sessions().get(owner);
  if (!current || command.sessionId !== current.sessionId || command.revision !== current.revision) {
    throw new Error(t("tarot.error.state_changed_review"));
  }
  if (!["locked", "error"].includes(current.phase)) throw new Error(t("tarot.error.selection_incomplete"));
  const packet = sessions().sealed(owner, (key, params) => t(key, params, "en"));
  abortReading(); const token = epoch, target = owner;
  const pending = internal("reading"), requestEpoch = sessions().sealed(owner).requestEpoch;
  const controller = new AbortController(); request = controller;
  publish(pending);
  const stillCurrent = () => {
    try { return features.tarot.available() && token === epoch && owner === target && resolveOwner() === target && sessions().get(target)?.sessionId === packet.sessionId; }
    catch (_) { return false; }
  };
  let result;
  try {
    const settings = appState.loadSettings();
    const prompt = require("../lib/prompt-assembly").assemblePrompt({ pack: appState.currentPack(),
      settings: { ...settings, memoryEnabled: false, visionEnabled: false } });
    const persona = prompt.segments.filter(part => ["mid", "surface"].includes(part.layer)).map(part => part.content).join("\n");
    result = await withDeadline(readTarot(packet, { settings, persona, signal: controller.signal }),
      () => controller.abort(), READING_DEADLINE_MS);
  } catch (error) {
    if (!stillCurrent()) return { ok: true, stale: true };
    return { ok: true, snapshot: readingError(readingFailure(error), requestEpoch) };
  } finally { if (token === epoch) request = null; }
  if (!stillCurrent()) return { ok: true, stale: true };
  try { return { ok: true, snapshot: publish(internal("result", { text: JSON.stringify(result), requestEpoch })) }; }
  catch (error) { return { ok: false, snapshot: readingError(String(error?.message || t("tarot.error.reading_hidden")), requestEpoch) }; }
}

function readingError(message, requestEpoch) {
  let snapshot;
  try { snapshot = internal("error", { message, requestEpoch }); }
  catch (_) { snapshot = sessions().failReading(owner, requestEpoch, message); }
  return publish(snapshot);
}

function clearFor(target) {
  sessions().clear(target);
  if (owner === target) {
    abortReading();
    if (stage && !stage.isDestroyed()) stage.close();
    else owner = null;
  }
}

function invalidateChangedOwner() {
  if (!stage || stage.isDestroyed() || owner === resolveOwner()) return;
  clearFor(owner);
}

function closeTarot() {
  if (owner) clearFor(owner);
}

function registerTarotIpc() {
  if (registered) return; registered = true;
  ipcMain.handle("tarot-open", async (event, proposal) => {
    if (!allowedSender(event)) return { ok: false, error: t("tarot.error.open_sender") };
    if (!features.tarot.available()) return { ok: false, reason: "unavailable" };
    const entry = require("./model-feature-entry");
    const setup = entry.setupChoice();
    if (setup) {
      await entry.offerSetup(setup, event.sender);
      return { ok: true, needsModel: true };
    }
    try { return { ok: true, ...openTarot(proposal ? validateProposal(proposal) : {}) }; }
    catch (error) { return failReply(error); }
  });
  ipcMain.handle("tarot-bootstrap", event => {
    try { if (!currentStage(event)) return { ok: false, reason: "unavailable" }; }
    catch (error) { return { ok: false, error: error.message }; }
    try {
      return { ok: true, snapshot: sessions().get(owner) };
    } catch (error) { return failReply(error); }
  });
  ipcMain.handle("tarot-command", async (event, command) => {
    try { if (!currentStage(event)) return { ok: false, reason: "unavailable" }; }
    catch (error) { return { ok: false, error: error.message }; }
    try {
      if (!command || typeof command !== "object") throw new Error(t("tarot.error.action_invalid"));
      if (!USER_ACTIONS.has(command.action)) throw new Error(t("tarot.error.action_unsupported"));
      if (command.action === "retry") {
        const snapshot = sessions().get(owner);
        if (command.sessionId !== snapshot?.sessionId || command.revision !== snapshot?.revision ||
            typeof command.commandId !== "string" || !command.commandId || command.commandId.length > 128 ||
            command.args && (typeof command.args !== "object" || Array.isArray(command.args) || Object.keys(command.args).length)) {
          throw new Error(t("tarot.error.state_changed_retry"));
        }
        if (sessions().get(owner)?.phase !== "error") throw new Error(t("tarot.error.nothing_to_retry"));
        startReading(command);
        return { ok: true, snapshot: sessions().get(owner) };
      }
      if (command.action === "confirm" && command.args?.reversed === true) throw new Error(t("tarot.error.upright_only"));
      let snapshot = sessions().command(owner, command);
      if (command.action === "confirm" && snapshot.phase === "shuffle") {
        internal("shuffle"); snapshot = internal("cut", { index: crypto.randomInt(78) });
      }
      if (command.action === "select" && snapshot.phase === "choose" && snapshot.selected.length === (snapshot.spread === "single" ? 1 : 3)) {
        snapshot = internal("lock");
        for (let slot = 0; slot < snapshot.selected.length; slot++) snapshot = internal("reveal", { slot });
        startReading(snapshot); snapshot = sessions().get(owner);
      }
      publish(snapshot);
      return { ok: true, snapshot };
    } catch (error) { return failReply(error); }
  });
  ipcMain.handle("tarot-close", event => { if (!allowedSender(event, true)) return false; stage?.close(); return true; });
}

function startReading(command) {
  // Start synchronously through the first await so the last pick replies with waiting.
  interpret(command).catch(error => { const reply = failReply(error); publish({ ...reply.snapshot, notice: reply.error }); });
}

module.exports = { openTarot, closeTarot, registerTarotIpc, clearFor, invalidateChangedOwner, resolveOwner, reportOpenError, notifyCharacterChanged,
  isOpen: () => Boolean(stage && !stage.isDestroyed()), allowedSender };
