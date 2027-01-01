const { isDeepStrictEqual } = require("node:util");
const modelStatus = require("../lib/model-availability");
const { allowsMenuAction, surfaceCapabilities } = require("../lib/capability-catalog");
const fs = require("fs");
const path = require("path");
const { URL, pathToFileURL } = require("node:url");
const { BrowserWindow, ipcMain: electronIpcMain, clipboard, dialog, screen, shell } = require("electron");
const paths = require("../lib/paths");
const workspace = require("./workspace");
const hotEdit = require("../lib/prompt-hot-edit");
const characters = require("../lib/character-cards");
const { product } = require("../lib/independent");
const { assertEditable } = require("./fixed-role");
const { t } = require("../lib/i18n");
const { isSafeRoleId } = require("../lib/safe-path");
const { controlTagImportTip } = require("../lib/control-tags");
const { characterImportTip } = require("../lib/character-book");
const { importPreviewDescription, packImportConfirmation, packUpdateOnlyConfirmation } = require("../lib/pack-kind");
const memory = require("../lib/memory");
const agent = require("../lib/agent");
const stt = require("../lib/stt");
const chatLog = require("../lib/chat-log");
const { presentReplyNotice, SettingsError, statusText } = require("../lib/user-errors");
const {
  state,
  BUNDLED_PACKS,
  loadSettings,
  saveSettings,
  presentSettings,
  allPacks,
  rawPacks,
  importedDir,
  cacheDir,
  currentPack,
  activePack,
  activeContext,
  resolveActive,
  saveSettingsChange,
  userData,
} = require("./state");
const errorLog = require("../lib/error-log");
const MAX_CLIPBOARD_TEXT_LENGTH = 1024 * 1024; // UTF-16 code units
/** Records a handler failure with its channel, then lets it propagate exactly as before. */
const logged = (channel, handler, args) => errorLog.logged("ipc", { channel }, handler, args);
const ipcMain = {
  handle(channel, handler) {
    electronIpcMain.handle(channel, (...args) => {
      if (state.updatePreparing) {
        if (channel === "save-settings") return { settingsError: { key: "errors.update_preparing" } };
        throw new Error(t("errors.update_preparing"));
      }
      try { return logged(channel, handler, args); }
      catch (error) {
        // Electron only preserves Error.message for rejected invocations.
        if (channel !== "save-settings" || !(error instanceof SettingsError)) throw error;
        return { settingsError: { key: error.key, params: error.params } };
      }
    });
  },
  on(channel, handler) {
    electronIpcMain.on(channel, (...args) => {
      if (!state.updatePreparing) return logged(channel, handler, args);
    });
  },
};

/**
 * Attached-UI obstacles from the wallpaper input window, in its own pixels.
 * A malformed report is refused; a well-formed one is clipped to the window
 * (one wholly outside drops out), so the wallpaper never keeps a stale box.
 */
function clipToHost(rects, host) {
  if (!Array.isArray(rects) || rects.length > 4) return null;
  const clipped = [];
  for (const rect of rects) {
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
    const right = Math.min(host.width, rect.x + rect.width), bottom = Math.min(host.height, rect.y + rect.height);
    if (right > x && bottom > y) clipped.push({ x, y, width: right - x, height: bottom - y });
  }
  return clipped;
}

function characterImportDir() {
  const dir = paths.bundledPacksDir();
  try {
    if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
  } catch (_) {}
  return "";
}

const captureOwners = new Set();
async function notifyCapture(on, owner = "legacy") {
  if (on) {
    if (captureOwners.has(owner)) return;
    captureOwners.add(owner);
  } else captureOwners.delete(owner);
  // Consent remains explicit in settings; capture progress must not create a
  // topmost banner/window or overwrite the character's current conversation.
  state.captureInProgress = captureOwners.size > 0;
}

const diaryMain = require("./diary");
const { createChatTurnControl } = require("../lib/chat-turn-control");
const { createUserToolCap } = require("../lib/user-tool-cap");
const { createChatToolConfirmation } = require("./chat-tool-confirmation");
const { createChatDiaryHost } = require("./chat-diary-host");
const { createChatForgetHost, turnMessageIds } = require("./chat-forget-host");
const { createChatContextHost } = require("./chat-context-host");
const { createClockService } = require("../lib/clock-service");
const { createChatSchedule, registerScheduleControlsIpc } = require("./schedule-controls");
const { createScheduleStore } = require("../lib/schedule-store");
const { features } = require("../lib/feature-registry");
const chatTurns = createChatTurnControl();
const chatClock = createClockService();
let latestContextOwner = null;
let thinkingTurn = null;
let toolConfirmation = null;
const withdrawToolConfirmation = tools => toolConfirmation?.withdraw(tools);

function endThinking(token = thinkingTurn?.token, keep = []) {
  if (!thinkingTurn || thinkingTurn.token !== token) return;
  const { windows } = thinkingTurn;
  thinkingTurn = null;
  for (const win of windows) {
    if (!win.isDestroyed() && !keep.includes(win.webContents)) win.webContents.send("chat-thinking", false);
  }
}

function cancelChatTurns(reason) {
  const cancelled = chatTurns.cancelAll(reason);
  endThinking();
  return cancelled;
}

function invalidateChat(reason) {
  require("./pet-space-runtime").getActive()?.tree?.clearInteractionChat?.();
  require("../lib/memory-display").invalidatePending();
  cancelChatTurns(reason);
  require("./reply-service").choices.invalidate();
  require("./daily-events").cancel(reason);
  require("./daily-events").clearInvitation();
  require("./chat-presentation").cancelAll();
  latestContextOwner = null;
  diaryMain.closeDiaryWindow();
}

function resetScheduleForPrivacy(roleId) {
  const runtime = require("./pet-space-runtime").getActive();
  runtime?.tree?.clearInteractionChat?.(roleId);
  runtime?.scriptSchedule?.resetForPrivacy(roleId);
}

// Used by the character library and tray; only a successful save changes the
// active session or publishes the new identity.
function switchPack(packId) {
  assertEditable();
  if (!isSafeRoleId(packId)) throw new Error(t("errors.role.invalid_id"));
  if (!allPacks().some(pack => pack.id === packId)) throw new Error(t("errors.role.missing_library"));
  saveSettings({ packId });
  require("./behavior-log").reset();
  invalidateChat("role-switch");
  // The daily card belongs to the role it was drawn for (spec: closes on a role switch or a chat clear only).
  if (state.dailyCardWindow) require("./daily-card").closeDailyCard();
  const pack = currentPack();
  require("./pet-life").getActive()?.setRole(pack?.id || null);
  require("./pet-window").resizePetToPack(pack);
  const tray = require("./tray");
  tray.rebuildTrayMenu(); tray.notifySettings();
  for (const win of new Set([state.petWindow, state.stageWindow, state.chatWindow, state.composeWindow,
    state.wallpaperInputWindow, state.memoriesWindow])) {
    if (win && !win.isDestroyed()) win.webContents.send("pack-changed", pack?.id || null);
  }
  if (state.charactersWindow && !state.charactersWindow.isDestroyed()) state.charactersWindow.webContents.send("characters-changed");
  return pack;
}

function registerPetTravelIpc(bus) {
  bus.on("pet-space-travel-report", (event, payload) => {
    require("./pet-space-runtime").getActive()?.onTravelReport?.(event, payload);
  });
}

function registerIpc() {
  if (product?.collection) require("./handbook").registerHandbookIpc(ipcMain);
  require("./pet-display-notice").registerPetDisplayNoticeIpc(ipcMain, {
    getPages: () => ["characters", "habits", "models", "settings"].map(key => ({ win: state[key + "Window"],
      page: require("node:url").pathToFileURL(path.join(paths.appDir(), "renderer", key + ".html")).href })),
    getSnapshot: () => require("./pet-space-runtime").getActive()?.displayNotices?.snapshot() || null,
    showDetails: () => require("./pet-space-runtime").getActive()?.displayNotices?.showDetails(),
  });
  require("./pet-surfaces").registerPetSpaceIpc(ipcMain);
  registerPetTravelIpc(ipcMain);
  require("./behavior-log").registerBehaviorLogIpc();
  ipcMain.handle("pet-tree-event", (event, payload) => require("./pet-space-runtime").getActive()?.tree?.onGesture(event, payload) ?? false);
  ipcMain.handle("pet-play", (event, payload) => require("./pet-space-runtime").getActive()?.play?.accept(event, payload) ?? false);
  ipcMain.handle("food-world-event", (event, payload) => require("./pet-space-runtime").getActive()?.food?.accept(event, payload) ?? false);
  ipcMain.on("nest-pointer", (event, payload) => require("./pet-space-runtime").getActive()?.nest?.pointer(event, payload));
  ipcMain.handle("get-food-bag", event => require("./pet-space-runtime").getActive()?.food?.stateFor(event) ?? null);
  ipcMain.handle("report-body-progress", (event, payload) =>
    require("./pet-life").getActive()?.onProgress(event, payload) || { ok: false, reason: "inactive" });
  ipcMain.handle("daily-card-close", (event, ...args) => require("./daily-card").onClose(event, ...args));
  ipcMain.handle("daily-card-size", (event, payload) => require("./daily-card").onSize(event, payload));
  require("./tarot").registerTarotIpc();
  ipcMain.on("stage-hold", (event, on) => require("./stage-window").onStageHold(event, on));
  ipcMain.on("stage-pet-press", (event, serial, type) => require("./stage-window").onStagePetPress(event, serial, type));
  ipcMain.on("stage-dialogue-hold", (event, on) => require("./stage-window").onStageDialogueHold(event, on));
  ipcMain.on("stage-pet-layout", (event, report) => require("./stage-window").onPetLayout(event, report));
  ipcMain.on("stage-pet-rect", (event, rect, context) => require("./stage-window").onPetRect(event, rect, context));
  const ownsWindow = (event, win) => Boolean(win && !win.isDestroyed() &&
    event?.sender === win.webContents && event.sender.mainFrame && event.senderFrame === event.sender.mainFrame);
  const confirmationPage = win => win === state.chatWindow ? "chat.html" :
    win === state.stageWindow ? "stage.html" : win === state.wallpaperInputWindow ? "wallpaper-input.html" : null;
  const isConfirmationPage = (win, frame) => {
    const page = win && confirmationPage(win);
    return Boolean(page && frame?.url?.split(/[?#]/, 1)[0] === pathToFileURL(path.join(paths.appDir(), "renderer", page)).href);
  };
  const motionEndReasons = new Set([
    "arrived", "boundary", "interrupted", "decode-failed", "orphaned-gait", "tree-canceled", "picked-up",
    "nest-entered", "nest-left", "journey-arrived", "journey-cleared", "journey-replaced", "route-changed",
    "hidden", "orphaned-air",
  ]);
  ipcMain.on("stage-motion-end", (event, report) => {
    const win = state.stageWindow;
    if (!ownsWindow(event, win) || !isConfirmationPage(win, event.senderFrame)) return;
    const { kind, reason } = report || {};
    if (!["walk", "run", "trot", "jump"].includes(kind) || !motionEndReasons.has(reason)) return;
    errorLog.report("stage-motion", { name: "MovementEnded", message: `${kind}:${reason}` },
      { level: "info", context: { kind, reason } });
  });
  toolConfirmation = createChatToolConfirmation({
    ownsWindow: (event, win) => ownsWindow(event, win) && isConfirmationPage(win, event.senderFrame),
  });
  ipcMain.handle("answer-chat-tool-confirmation", toolConfirmation.respond);
  ipcMain.handle("copy-text", (event, text) => {
    if (!ownsWindow(event, state.chatWindow) ||
        event.senderFrame.url?.split(/[?#]/, 1)[0] !== pathToFileURL(path.join(paths.appDir(), "renderer", "chat.html")).href) {
      throw new Error(t("errors.sender.app_window"));
    }
    if (typeof text !== "string") throw new TypeError("Clipboard text must be a string");
    if (text.length > MAX_CLIPBOARD_TEXT_LENGTH) throw new RangeError("Clipboard text is too long");
    clipboard.writeText(text);
  });
  const spaceSnapshot = () => require("./pet-space-runtime").getActive()?.space?.snapshot();
  const inputSurface = event => ownsWindow(event, state.wallpaperInputWindow) ? "wallpaper" : "pet";
  const isCurrentInput = (event, epoch, requireEpoch = false) => {
    if (ownsWindow(event, state.chatWindow)) return true;
    const space = spaceSnapshot();
    return !space || !space.travel && space.activeSurface === inputSurface(event) && (!requireEpoch || epoch === space.epoch);
  };
  const ownsDraft = (owner, pack = currentPack()) => Boolean(pack && owner?.roleId === pack.id &&
    agent.isSessionCurrent(pack.id, owner.version));
  ipcMain.on("wallpaper-passthrough", (event, pass) => {
    if (!ownsWindow(event, state.wallpaperInputWindow) || typeof pass !== "boolean") return;
    require("./wallpaper").getActive()?.setInputPassthrough(pass);
  });
  ipcMain.on("wallpaper-input-editor", (event, open) => {
    if (!ownsWindow(event, state.wallpaperInputWindow) || typeof open !== "boolean") return;
    require("./wallpaper").getActive()?.setInputEditor(open);
  });
  ipcMain.on("wallpaper-input-bounds", (event, value) => {
    if (!ownsWindow(event, state.wallpaperInputWindow)) return;
    const body = require("./pet-space-runtime").getActive()?.presentation();
    if (body?.endpoint !== "wallpaper" || !body.isCurrent() || value?.epoch !== body.epoch) return;
    const rect = value.rect, host = state.wallpaperInputWindow.getBounds();
    if (rect === null) {
      if (state.wallpaperInputBounds) {
        state.wallpaperInputBounds = null;
        require("./daily-card").scheduleDailyCard();
      }
      return;
    }
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
        rect.width <= 0 || rect.height <= 0 || rect.x < 0 || rect.y < 0 ||
        rect.x + rect.width > host.width + 1 || rect.y + rect.height > host.height + 1) return;
    state.wallpaperInputBounds = { x: host.x + rect.x, y: host.y + rect.y, width: rect.width, height: rect.height };
    require("./daily-card").scheduleDailyCard();
  });
  ipcMain.on("wallpaper-dialogue-bounds", (event, value) => {
    if (!ownsWindow(event, state.wallpaperInputWindow)) return;
    const body = require("./pet-space-runtime").getActive()?.presentation();
    const wallpaper = state.wallpaperWindow;
    if (body?.endpoint !== "wallpaper" || !body.isCurrent() || !Number.isSafeInteger(value?.epoch) ||
        value.epoch !== body.epoch || !wallpaper || wallpaper.isDestroyed()) return;
    const input = state.wallpaperInputWindow.getBounds(), rects = clipToHost(value.rects, input);
    if (!rects) return;
    const origin = wallpaper.getBounds();
    wallpaper.webContents.send("wallpaper-dialogue-bounds", { epoch: value.epoch, rects: rects.map(rect => ({
      x: input.x + rect.x - origin.x, y: input.y + rect.y - origin.y, width: rect.width, height: rect.height,
    })) });
  });
  // The expression's reserved slot on the wallpaper (docs/specs/pet-attached-ui.md §4):
  // kept in screen coordinates so a reloaded input page can be told it again.
  ipcMain.on("wallpaper-expression-slot", (event, value) => {
    if (!ownsWindow(event, state.wallpaperWindow)) return;
    const body = require("./pet-space-runtime").getActive()?.presentation();
    if (body?.endpoint !== "wallpaper" || !body.isCurrent() || !Number.isSafeInteger(value?.epoch) || value.epoch !== body.epoch) return;
    const rect = value.rect;
    if (rect !== null && (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
        rect.width <= 0 || rect.height <= 0 || rect.width > 512 || rect.height > 512 ||
        Math.abs(rect.x) > 100000 || Math.abs(rect.y) > 100000)) return;
    const origin = state.wallpaperWindow.getBounds();
    state.wallpaperExpressionSlot = { epoch: value.epoch, rect: rect && {
      x: origin.x + rect.x, y: origin.y + rect.y, width: rect.width, height: rect.height } };
    const input = state.wallpaperInputWindow;
    if (input && !input.isDestroyed()) {
      input.webContents.send("wallpaper-expression-slot", require("./wallpaper-input").expressionSlotFor(state.wallpaperExpressionSlot, input.getBounds()));
    }
  });
  const copyPoseBounds = bounds => Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite) &&
    bounds[0] <= bounds[2] && bounds[1] <= bounds[3] ? [...bounds] : null;
  ipcMain.on("wallpaper-pose", (event, pose) => {
    if (!ownsWindow(event, state.wallpaperWindow)) return;
    const bounds = copyPoseBounds(pose?.bounds);
    if (!bounds) return;
    const current = require("./pet-life").getActive()?.snapshot("wallpaper");
    if (!current || !["roleId", "generation", "epoch"].every(key => pose.identity?.[key] === current[key])) return;
    require("./pet-space-runtime").getActive()?.setTravelContext?.("wallpaper", pose);
    state.wallpaperPose = { bounds, dockBounds: copyPoseBounds(pose.dockBounds), quickBounds: copyPoseBounds(pose.quickBounds), facing: pose.facing === "left" ? "left" : "right",
      identity: { ...pose.identity }, bodyReady: true };
    const { width, height } = pose.dockReference || {};
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)
      state.wallpaperPose.dockReference = { width, height };
    require("./daily-card").scheduleDailyCard();
    if (state.wallpaperInputWindow && !state.wallpaperInputWindow.isDestroyed()) {
      state.wallpaperInputWindow.webContents.send("wallpaper-pose", state.wallpaperPose);
    }
  });
  let importingPack = false;
  const characterPageOnly = (event) => {
    const win = state.charactersWindow;
    if (!win || win.isDestroyed() || event?.sender !== win.webContents ||
        !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error(t("errors.sender.characters_only"));
    }
  };
  const managerOnly = (event) => {
    characterPageOnly(event);
    assertEditable();
  };
  const assertPetSender = (event) => {
    const win = state.petWindow;
    if (!win || win.isDestroyed() || event?.sender !== win.webContents ||
        !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame) {
      throw new Error(t("errors.sender.pet_only"));
    }
  };
  // The stage page stands in for the pet window when the stage is on.
  const assertPetOrStageSender = (event) => {
    const stage = state.stageWindow;
    if (stage && !stage.isDestroyed() && event?.sender === stage.webContents &&
        event.sender.mainFrame && event.senderFrame === event.sender.mainFrame) return;
    assertPetSender(event);
  };
  const characterId = (id) => {
    if (!isSafeRoleId(id)) {
      throw new Error(t("errors.role.invalid_id"));
    }
  };
  const characterList = () => {
    if (product) {
      const pack = currentPack();
      const { description, personality } = pack.card.data;
      const entry = { id: pack.id, name: pack.name, resourcePackId: pack.id,
        ...require("./companion-data").packSummary(pack) };
      return { activeId: pack.id, cards: [entry], packs: [entry], hiddenCards: [],
        independent: { description, personality, collection: product.collection } };
    }
    const packs = rawPacks();
    const settings = loadSettings();
    const activeId = currentPack()?.id || null;
    const rows = characters.listCards(userData(), packs, settings);
    const hiddenIds = new Set(characters.readStore(userData()).hiddenPackIds);
    const fallbackResourceId = characters.defaultAnimationResourceId(packs);
    const { resolveBoundPackForTraits } = require("../lib/personality-traits");
    const boundPacks = rows.map(row => resolveBoundPackForTraits(row, packs, fallbackResourceId));
    const summaries = rows.map(row => require("./companion-data").packSummary(
      packs.find(pack => pack.id === (row.resourcePackId || fallbackResourceId))));
    const tints = require("./character-tint").forRows(rows, summaries);
    return {
      activeId,
      cards: rows.map((row, index) => ({ id: row.id, name: row.card.data.name || t("characters.unnamed"),
        unnamed: !row.card.data.name,
        resourcePackId: row.resourcePackId,
        ...(boundPacks[index]?.personalityTraitPool !== undefined ? { personalityTraitPool: boundPacks[index].personalityTraitPool } : {}),
        deletable: rows.length > 1 && row.id !== activeId && row.id !== settings.packId,
        resettable: packs.some((pack) => pack.id === row.id),
        ...summaries[index], tint: tints[index] })),
      packs: packs.map((pack) => ({
        id: pack.id,
        name: pack.name,
        ...(pack.personalityTraitPool !== undefined ? { personalityTraitPool: pack.personalityTraitPool } : {}),
        ...require("./companion-data").packSummary(pack),
      })),
      hiddenCards: packs.filter((pack) => hiddenIds.has(pack.id)).map((pack) => ({ id: pack.id, name: pack.name })),
    };
  };
  const characterChanged = (activeId, activate = true, preserveDraft = false) => {
    if (activeId) {
      if (activate) saveSettings({ packId: activeId });
      require("./tarot").notifyCharacterChanged();
      require("./pet-window").resizePetToPack(currentPack());
      for (const win of [state.petWindow, state.stageWindow, state.chatWindow, state.composeWindow, state.wallpaperInputWindow]) {
        if (win && !win.isDestroyed()) win.webContents.send("pack-changed",
          preserveDraft && [state.composeWindow, state.wallpaperInputWindow].includes(win) ? { packId: activeId, preserveDraft: true } : activeId);
      }
    } else {
      // Import/create/delete/restore change listCards without saveSettings; when
      // settings.packId is missing/invalid, currentPack() fallback packs[0] can move.
      const settings = loadSettings();
      const fallback = currentPack();
      if (fallback && settings.packId !== fallback.id) {
        require("./pet-window").resizePetToPack(fallback);
      }
      require("./pet-space-runtime").reconcileCurrent(settings, "characters-changed");
    }
    const memoryPage = state.memoriesWindow;
    if (memoryPage && !memoryPage.isDestroyed()) memoryPage.webContents.send("pack-changed", currentPack()?.id || null);
    const tray = require("./tray");
    tray.rebuildTrayMenu();
    tray.notifySettings();
    if (state.charactersWindow && !state.charactersWindow.isDestroyed()) {
      state.charactersWindow.webContents.send("characters-changed");
      state.charactersWindow.webContents.send("settings-changed", presentSettings(loadSettings()));
    }
  };
  const importedResourceChanged = (pack) => {
    const active = currentPack();
    // Card identity can differ from its resource ID; unbound cards use a
    // fallback resource, whose directory identifies the actual displayed pack.
    const affected = active && (active.resourcePackId === pack.id || active.dir === pack.dir);
    if (affected) {
      agent.clearSession(active.id, undefined, { preserveCheckpoint: true });
      invalidateChat("resource-replaced");
      require("./autonomy").notifyRoleChanged(active.id);
      require("./pet-space-runtime").reconcileCurrent(loadSettings(), "resource-replaced", true);
      // Same-version folder replacements also need a new wallpaper host.
      require("./wallpaper").notifySettingsSaved({ force: true });
    }
    characterChanged(affected ? active.id : null, false, true);
  };
  const confirmCharacter = async (_id, existing, reset = false) => {
    const win = state.charactersWindow;
    if (!win || win.isDestroyed()) return false;
    const name = existing.card.data.name || t("characters.unnamed");
    const answer = await dialog.showMessageBox(workspace.nativeWindowFor(win), {
      type: "warning", title: t(reset ? "characters.reset_title" : "characters.delete.title"),
      message: t(reset ? "characters.reset.message" : "characters.delete.message", { name }),
      detail: t(reset ? "characters.reset.detail" : "characters.delete.detail"),
      buttons: [t("characters.cancel"), t(reset ? "common.restore_default" : "characters.delete.confirm")], defaultId: 0, cancelId: 0, noLink: true,
    });
    return answer.response === 1;
  };

  ipcMain.handle("characters-list", (event) => {
    characterPageOnly(event);
    return characterList();
  });
  ipcMain.handle("characters-get", (event, id) => {
    managerOnly(event);
    characterId(id);
    const packs = rawPacks();
    const row = characters.getCard(userData(), packs, loadSettings(), id);
    if (!row) throw new Error(t("errors.role.missing_list"));
    const { resolveBoundPackForTraits } = require("../lib/personality-traits");
    const boundPack = resolveBoundPackForTraits(row, packs, characters.defaultAnimationResourceId(packs));
    return boundPack?.personalityTraitPool !== undefined
      ? { ...row, personalityTraitPool: boundPack.personalityTraitPool }
      : row;
  });
  const importCardFile = (source) => {
    const importOwner = state.charactersWindow;
    const card = characters.parseCardFile(source);
    const packs = rawPacks();
    return dialog.showMessageBox(workspace.nativeWindowFor(state.charactersWindow), {
      type: "question", title: t("characters.import_card.title"), message: t("characters.import_confirm", { name: card.data.name || t("characters.unnamed") }),
      detail: t("characters.import_card.detail"),
      buttons: [t("characters.cancel"), t("characters.import_card.confirm")], defaultId: 1, cancelId: 0, noLink: true,
    }).then(answer => {
      if (answer.response !== 1) return { canceled: true };
      if (!importOwner || importOwner.isDestroyed() || state.charactersWindow !== importOwner) throw new Error(t("characters.import_card.closed"));
      const row = characters.createCard(userData(), rawPacks(), loadSettings(), card,
        characters.importedCardResourceId(card, rawPacks()));
      characterChanged();
      return { ...row, systemTip: characterImportTip(card) };
    });
  };
  const importCharacter = async (event) => {
    const importOptions = {
      title: t("characters.import_card.picker_title"), properties: ["openFile"],
      filters: [{ name: t("characters.import_card.filter"), extensions: ["json", "png"] }],
    };
    const importDir = characterImportDir();
    if (importDir) importOptions.defaultPath = importDir;
    const result = await dialog.showOpenDialog(workspace.nativeWindowFor(state.charactersWindow), importOptions);
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    managerOnly(event);
    return importCardFile(result.filePaths[0]);
  };
  ipcMain.handle("characters-create", (event, options) => {
    managerOnly(event);
    if (options !== undefined) {
      if (!options || typeof options !== "object" || Array.isArray(options) ||
          Object.keys(options).length !== 1 || options.importCard !== true) {
        throw new Error(t("errors.role.create_invalid"));
      }
      return importCharacter(event);
    }
    const row = characters.createCard(userData(), rawPacks(), loadSettings());
    characterChanged();
    return row;
  });
  ipcMain.handle("characters-save", (event, id, card, resourcePackId) => {
    managerOnly(event);
    characterId(id);
    const active = currentPack()?.id === id;
    const row = characters.updateCard(userData(), rawPacks(), loadSettings(), id, card, resourcePackId);
    agent.clearSession(id);
    invalidateChat("role-edited");
    try { require("./autonomy").notifyRoleChanged(id); } catch (_) {}
    characterChanged(active ? id : null);
    return row;
  });
  ipcMain.handle("characters-delete", async (event, id) => {
    managerOnly(event);
    characterId(id);
    const existing = characters.assertCanDelete(userData(), rawPacks(), loadSettings(), id, currentPack()?.id);
    if (!await confirmCharacter(id, existing)) return { canceled: true };
    // A tray switch or another deletion can happen while the confirmation is open.
    managerOnly(event);
    characters.deleteCard(userData(), rawPacks(), loadSettings(), id, currentPack()?.id);
    agent.clearSession(id);
    try { require("./autonomy").notifyRoleChanged(id); } catch (_) {}
    characterChanged();
    return characterList();
  });
  ipcMain.handle("characters-restore", (event, id) => {
    managerOnly(event);
    characterId(id);
    characters.restorePackCard(userData(), rawPacks(), id);
    characterChanged();
    return characterList();
  });
  ipcMain.handle("characters-reset", async (event, id) => {
    managerOnly(event);
    characterId(id);
    const packs = rawPacks();
    const existing = characters.getCard(userData(), packs, loadSettings(), id);
    if (!existing || !packs.some((pack) => pack.id === id)) {
      throw new Error(t("characters.reset.only_bundled"));
    }
    if (!await confirmCharacter(id, existing, true)) return { canceled: true };
    managerOnly(event);
    const active = currentPack()?.id === id;
    characters.resetPackDefaultsAtomic(userData(), rawPacks(), id);
    agent.clearSession(id);
    try { require("./autonomy").notifyRoleChanged(id); } catch (_) {}
    characterChanged(active ? id : null);
    return characters.getCard(userData(), rawPacks(), loadSettings(), id);
  });
  ipcMain.handle("characters-pack-animation", (event, packId) => {
    characterPageOnly(event);
    characterId(packId);
    const pack = rawPacks().find((item) => item.id === packId);
    if (!pack) return null;
    const { surfaceCapabilities } = require("../lib/capability-catalog");
    const { isPlayableName } = require("../lib/pet-life/body");
    const caps = surfaceCapabilities(pack, { surface: "pet" });
    const states = {};
    for (const [name, def] of Object.entries(pack.states || {})) {
      if (!def?.frames?.length) continue;
      if (name !== "idle" && !isPlayableName(name, pack)) continue;
      states[name] = {
        frames: [...def.frames],
        fps: def.fps,
        loop: Boolean(def.loop),
        pingpong: Boolean(def.pingpong),
        ...(def.anchor ? { anchor: def.anchor } : {}),
        ...(def.label ? { label: def.label } : {}),
        ...(def.labelKey ? { labelKey: def.labelKey } : {}),
      };
    }
    // The independent journal only needs playable clips, never the scene
    // background, pack directory, scripts or the character card.
    const replay = {};
    if (product?.collection && pack.id === product.roleId) {
      const clip = def => ({ frames: [...def.frames], fps: def.fps, loop: Boolean(def.loop), pingpong: Boolean(def.pingpong) });
      if (pack.grab?.clip) replay.grab = clip(pack.grab.clip);
      if (pack.windowPerch) replay.windowPerch = { jump: clip(pack.windowPerch.jump), perch: clip(pack.windowPerch.perch) };
      if (pack.wallpaper) replay.wallpaper = { states: Object.fromEntries(
        Object.entries(pack.wallpaper.states).map(([id, def]) => [id, clip(def)])) };
    }
    return {
      ...replay,
      id: pack.id,
      size: pack.size ? { ...pack.size } : null,
      ...(pack.texts ? { texts: structuredClone(pack.texts) } : {}),
      ...(pack.footAnchor ? { footAnchor: { ...pack.footAnchor } } : {}),
      states,
      ...(pack.transitions ? { transitions: structuredClone(pack.transitions) } : {}),
      ...(pack.transitionClips ? { transitionClips: [...pack.transitionClips] } : {}),
      performances: [...caps.performances],
    };
  });

  const appPageOnly = event => {
    if (!event?.sender || !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame ||
        !(BrowserWindow.fromWebContents(event.sender) || workspace.pageForContents(event.sender))) throw new Error(t("errors.sender.app_window"));
  };
  const workspaceOnly = event => {
    appPageOnly(event);
    if (!workspace.isWorkspaceContents(event.sender)) throw new Error(t("errors.sender.workspace"));
  };
  ipcMain.handle("get-appearance", event => {
    appPageOnly(event);
    return require("./appearance").snapshot();
  });
  ipcMain.handle("set-appearance", (event, value) => {
    workspaceOnly(event);
    if (workspace.pageForContents(event.sender)?.key !== "settings") throw new Error(t("errors.sender.workspace"));
    return require("./appearance").set(value);
  });
  ipcMain.handle("get-locale", event => { appPageOnly(event); return require("./locale").snapshot(); });
  // Only a concrete language from the list; returning to "follow Windows" is not offered (docs/specs/i18n.md §4).
  ipcMain.handle("set-language", (event, lang) => {
    appPageOnly(event);
    const i18n = require("../lib/i18n");
    if (typeof lang !== "string" || !i18n.languages().includes(lang)) return { ok: false, reason: "unavailable", language: i18n.getLanguage() };
    return require("./locale").setLanguage(lang);
  });
  ipcMain.handle("workspace-flush-result", (event, result) => workspace.flushResult(event, result));
  ipcMain.handle("workspace-bootstrap", event => { workspaceOnly(event); return workspace.snapshot(); });
  ipcMain.handle("get-model-availability", event => {
    appPageOnly(event);
    return modelStatus.modelAvailability(loadSettings());
  });
  ipcMain.handle("open-model-setup", event => {
    appPageOnly(event);
    const entry = require("./model-feature-entry");
    const choice = entry.setupChoice();
    if (choice) entry.openModelSettings(choice);
    return { ready: !choice };
  });
  const workspaceHostOnly = event => {
    workspaceOnly(event);
    if (event.sender !== state.workspaceWindow?.webContents) throw new Error(t("errors.sender.sidebar"));
  };
  ipcMain.handle("workspace-rail", (event, collapsed) => {
    workspaceHostOnly(event); return workspace.setRailCollapsed(collapsed);
  });
  ipcMain.handle("workspace-autonomy", (event, enabled, roleId) => {
    workspaceHostOnly(event);
    if (typeof enabled !== "boolean") throw new Error(t("errors.autonomy.invalid"));
    saveSettings({ autonomyEnabled: enabled }, roleId ?? null);
    const tray = require("./tray");
    tray.notifySettings(); tray.rebuildTrayMenu(); return workspace.snapshot();
  });
  const settingLocations = {
      habits: new Set(['petIdleActivity', 'autonomyEnabled', 'dailyTarotEnabled', 'petDisplayEnabled', 'wallpaperEnabled', 'wallpaperDisplayId', 'alwaysOnTop', 'hideOnFullscreen', 'petScale', 'visionEnabled', 'hideHotkey', 'voiceHotkey']),
      models: new Set(['deepseekEnabled', 'modelProvider', 'deepseekApiKey', 'deepseekModel', 'visionModel', 'modelRegion', 'modelProtocol', 'modelToolCapability', 'customBaseUrl', 'modelWorkspaceId', 'modelOrganization', 'modelProject', 'modelAppId', 'audioInputDeviceId', 'usage-refresh']),
      settings: new Set(['language', 'appearance-title', 'updates-check', 'updates-history-open', 'openPrivacy', 'exportDiagnostic', 'clearMem']),
  };
  ipcMain.handle("workspace-navigate", (event, page, field) => {
    appPageOnly(event);
    if (product && field === "updates-check" && !require("../lib/update-sources").MOCHI_SOURCE) throw new Error(t("errors.settings.not_found"));
    if (page === "settings" && typeof field === "string") {
      if (settingLocations.habits.has(field)) page = "habits";
      else if (settingLocations.models.has(field)) page = "models";
    }
    if (field !== undefined && (!Object.hasOwn(settingLocations, page) || !settingLocations[page].has(field) ||
        field === "dailyTarotEnabled" && !features.tarot.available())) {
      throw new Error(t("errors.settings.not_found"));
    }
    workspace.openPage(page, field);
    return workspace.snapshot();
  });
  ipcMain.handle("open-chat-with-draft", (event, request) => {
    if (![state.composeWindow, state.wallpaperInputWindow, state.chatWindow].some(win => ownsWindow(event, win))) throw new Error(t("errors.sender.draft"));
    if (!isCurrentInput(event, request?.epoch, true)) return { ok: false, error: t("chat.draft.role_left") };
    if (request?.text?.trim?.() && !ownsDraft(request.owner)) return { ok: false, error: t("chat.draft.changed") };
    return workspace.transferDraft(request, () => !event.sender.isDestroyed() && isCurrentInput(event, request.epoch, true));
  });
  ipcMain.handle("approve-chat-draft", (event, id) => workspace.approveDraft(event, id));
  ipcMain.on("complete-chat-draft", (event, id, applied) => workspace.completeDraft(event, id, applied));
  ipcMain.handle("chat-presentation-hold", (event, proof) => require("./chat-presentation").renew(event, proof));
  ipcMain.handle("chat-presentation-cue", (event, proof, ref) => require("./chat-presentation").playCue(event, proof, ref));
  ipcMain.handle("chat-presentation-ack", (event, proof) => require("./chat-presentation").ack(event, proof));
  ipcMain.on("script-speech-ack", (event, payload) => require("./pet-space-runtime").getActive()?.scriptSpeech?.ack(event, payload));
  ipcMain.handle("cancel-chat", event => {
    if (!ownsWindow(event, state.chatWindow)) throw new Error(t("errors.sender.chat_stop"));
    const cancelled = cancelChatTurns("user-cancelled");
    require("./chat-presentation").cancelAll();
    return { ok: true, cancelled };
  });
  for (const [channel, method] of [["begin-pet-drag", "beginPetDrag"], ["end-pet-drag", "endPetDrag"], ["report-pet-ground", "reportPetGround"]]) {
    ipcMain.handle(channel, (event, payload) => {
      assertPetSender(event);
      // Per-gesture path: compare against the prepared active role, no file reads.
      const active = activePack();
      if (!payload || typeof payload !== "object" || Array.isArray(payload) || payload.packId !== active?.id) throw new Error(t("errors.motion.stale"));
      if (method === "endPetDrag" && typeof payload.cancelled !== "boolean") throw new Error(t("errors.motion.drag_invalid"));
      if (method === "beginPetDrag" && (!payload.grab || ![payload.grab.x, payload.grab.y].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1))) throw new Error(t("errors.motion.grab_invalid"));
      if (method === "reportPetGround" && (![payload.footX, payload.footY].every(n => Number.isFinite(n) && n >= 0 && n <= 1) ||
          typeof payload.frameUrl !== "string" || payload.frameUrl !== active?.states?.idle?.frames?.[0])) throw new Error(t("errors.motion.foot_invalid"));
      return require("./pet-window")[method](payload);
    });
  }
  require("./companion-data").register({ ipcMain, workspaceOnly, appPageOnly });

  ipcMain.handle("get-bootstrap", (e) => {
    appPageOnly(e);
    const pet = require("./pet-window");
    const { pack, packs, settings } = resolveActive();
    const senderWin = workspace.nativeWindowFor(e.sender);
    const petScaleGeometry = senderWin === state.petWindow
      ? pet.resizePetToPack(pack, { petScale: settings.petScale })
      : pet.petScaleGeometry(pack, settings);
    // The stage only draws the pet; reading the chat log for it is wasted disk work.
    const history = pack && senderWin !== state.stageWindow
      ? chatLog.loadChatPage(userData(), pack.id)
      : { messages: [], cursor: null, hasMore: false };
    return {
      ...(e.sender === state.stageWindow?.webContents && require("./pet-space-runtime").getActive()?.play?.owns(pack) && { playEnabled: true }),
      behaviorTreeEnabled: Boolean(pack?.behaviorTree),
      settings: presentSettings(settings),
      packsDir: BUNDLED_PACKS,
      packs: packs.map((p) => ({ id: p.id, name: p.name })),
      pack,
      petScaleGeometry,
      voiceHotkey: settings.voiceHotkey,
      hideHotkey: settings.hideHotkey,
      chatLog: history.messages,
      chatLogCursor: history.cursor,
      chatLogHasMore: history.hasMore,
      devHooks: diaryMain.bootstrapDevHooks().devHooks,
      petLife: (() => {
        const life = require("./pet-life").getActive();
        life?.setRole(pack?.id || null);
        if ([state.stageWindow?.webContents, state.petWindow?.webContents].includes(e.sender)) {
          life?.attach("pet", state.stageWindow || state.petWindow);
          // Relocation initialization carries the new intent; a later Body rebuild revokes it.
          life?.bootstrap("pet");
        }
        return life?.snapshot() || null;
      })(),
      inputEpoch: spaceSnapshot()?.epoch,
      draftOwner: pack ? { roleId: pack.id, version: agent.sessionVersion(pack.id) } : null,
    };
  });

  ipcMain.handle("set-pack", (event, packId) => {
    if (!(BrowserWindow.fromWebContents(event.sender) || workspace.pageForContents(event.sender)) || !event.sender.mainFrame ||
        event.senderFrame !== event.sender.mainFrame) throw new Error(t("errors.sender.role_switch"));
    return switchPack(packId);
  });

  ipcMain.handle("resize-to-pack", (e, options) => {
    assertPetSender(e);
    if (!state.petWindow || state.petWindow.isDestroyed()) return null;
    if (options != null && (typeof options !== "object" || Array.isArray(options))) throw new Error(t("errors.window.size_invalid"));
    const pet = require("./pet-window");
    const pack = currentPack();
    const petScaleGeometry = pet.resizePetToPack(pack, { hasDialogue: options?.hasDialogue === true, bubbleH: options?.bubbleH }) || pet.petScaleGeometry(pack);
    const [w, h] = state.petWindow.getContentSize();
    return { width: w, height: h, petScaleGeometry };
  });

  const handleChat = async (e, userText, draftOwner, choiceId = null, inputEpoch, dailyTarotAcceptance) => {
    const fromWallpaper = ownsWindow(e, state.wallpaperInputWindow);
    if (!fromWallpaper && !ownsWindow(e, state.stageWindow) && !require("./tarot").allowedSender(e)) return { text: t("errors.sender.chat_request"), stale: true };
    if (typeof userText !== "string" || !userText.trim()) return { text: t("chat.input.empty"), source: "invalid-input" };
    const captureOwner = Symbol("chat capture");
    const pack = currentPack();
    if (!pack) return { text: t("chat.no_pack"), action: null, displayName: t("menu.default_name") };
    // Reject delayed input before logging it or invoking the model.
    if (!isCurrentInput(e, inputEpoch, !choiceId)) {
      return { text: "", retryDraft: true, fallbackNote: t("chat.draft.role_left") };
    }
    if ((draftOwner != null || fromWallpaper && spaceSnapshot()) && !ownsDraft(draftOwner, pack)) {
      return { text: t("chat.input.changed"), stale: true };
    }
    const settings = loadSettings();
    if (modelStatus.modelAvailability(settings) !== "ready") return { text: "", needsModel: true, fallbackNote: modelStatus.MODEL_SETUP_HINT };
    const fromChat = ownsWindow(e, state.chatWindow);
    const acceptedEpoch = spaceSnapshot()?.epoch;
    const petLease = require("./reply-service").capturePetPresentation();
    if (!fromChat && (!petLease?.isCurrent() || petLease.endpoint !== inputSurface(e) ||
        fromWallpaper && petLease.window !== state.wallpaperInputWindow)) {
      petLease?.release();
      return { text: "", retryDraft: true, fallbackNote: t("chat.role_arriving") };
    }
    require("./reply-service").choices.invalidate();
    require("./daily-events").cancel("user-input");
    require("./scheduled-events").cancel("user-input", pack.id);
    require("./wallpaper").getActive()?.interact(fromWallpaper ? "wallpaper" : "pet");
    require("./pet-space-runtime").getActive()?.noteInteraction?.();
    const version = agent.sessionVersion(pack.id);
    const canPresentPet = () => petLease?.isCurrent() === true;
    require("./chat-presentation").cancelAll();
    const token = chatTurns.begin(pack.id, version);
    latestContextOwner = token;
    // Liveness reads the prepared role context: every switch entry (settings,
    // pack and card writers) bumps its stamp, so a switch still drops the turn
    // without a fresh resolution on each check.
    const liveSettings = () => activeContext().settings;
    const senderCurrent = () => activePack()?.id === pack.id &&
      agent.isSessionCurrent(pack.id, version) && !e.sender.isDestroyed() &&
      (!fromChat || ownsWindow(e, state.chatWindow));
    const isLatest = () => chatTurns.isLatest(token) && senderCurrent();
    const inputCurrent = () => {
      if (!isCurrentInput(e, acceptedEpoch, true)) return false;
      const live = activeContext().settings;
      return isDeepStrictEqual(live.modelConnection, settings.modelConnection) &&
        ["memoryEnabled", "deepseekEnabled", "deepseekApiKey", "deepseekBaseUrl", "deepseekModel", "dailyTarotEnabled", "visionEnabled"]
        .every(key => live[key] === settings[key]);
    };
    const isTurnCurrent = () => isLatest() && chatTurns.isCurrent(token) && inputCurrent();
    const confirmationWindow = fromChat ? state.chatWindow : petLease?.window;
    const userToolCap = createUserToolCap({ token, isCurrent: isTurnCurrent,
      confirm: tool => {
        if (features.tarot.model.tools.includes(tool) && !features.tarot.available()) return false;
        if (tool === "request_daily_tarot_reading" && dailyTarotAcceptance) {
          return require("./daily-events").acceptsInvitation({ pack, settings, version, groupId: dailyTarotAcceptance });
        }
        return isConfirmationPage(confirmationWindow, confirmationWindow?.webContents.mainFrame) &&
          chatTurns.duringUserWait(token, () => toolConfirmation.offer({
            window: confirmationWindow, tool, signal: token.signal,
            isCurrent: () => isTurnCurrent() && (fromChat ? state.chatWindow === confirmationWindow : canPresentPet()),
          }));
      } });
    const clock = require("./autonomy").getActiveController()?.clock || chatClock;
    const time = clock.now();
    const chatMeta = { turnId: token.turnId, timezone: time.timezone,
      event_date: time.localDate, at: time.utcIso };
    const messageIds = turnMessageIds(token);
    const pet = require("./pet-window");
    let userRows;
    try {
      userRows = chatLog.appendChatRow(userData(), pack.id, "user", userText,
        { ...chatMeta, messageId: messageIds.user, source_ref: messageIds.user });
    } catch (error) {
      endThinking();
      chatTurns.finish(token);
      petLease?.release?.();
      throw error;
    }
    // The chat page only displays a pending message after admission and local persistence.
    if (fromChat) e.sender.send("chat-stage", { roleId: pack.id, version, stage: "accepted" });
    const loggedUserRow = userRows?.source_ref === messageIds.user ? userRows : null;
    const from = e.sender;
    const thinkingWindows = fromWallpaper ? [] : [state.petWindow, state.chatWindow]
      .filter(win => win && !win.isDestroyed() && from !== win.webContents);
    // Keep a shared indicator active when its recipient also watches the new turn.
    endThinking(thinkingTurn?.token, [from, ...thinkingWindows.map(win => win.webContents)]);
    thinkingTurn = { token, windows: thinkingWindows };
    for (const win of thinkingWindows) win.webContents.send("chat-thinking", true);
    // On the stage the dialogue layer shows what the user just sent and waits for the reply.
    // It is told when the turn is over, so a wait that gets no reply (stale, refused, nothing to show) is not left up.
    const stageTurn = petLease && !fromChat && [state.stageWindow, state.wallpaperInputWindow].includes(petLease.window) ? petLease.window : null;
    const tellStage = turn => { if (stageTurn && !stageTurn.isDestroyed() && (turn.phase === "end" || canPresentPet())) stageTurn.webContents.send("stage-chat-turn", { ...turn, roleId: pack.id, version, choiceId: ownsWindow(e, stageTurn) ? choiceId : null }); };
    const expressions = require("./pet-expression");
    const stopThinkingExpression = expressions.beginThinking(token.turnId, isTurnCurrent, token.signal);
    // Only a validated, accepted send may answer a script. Starting the user
    // task closes the local gate, so take the displayed line just beforehand.
    const invitation = require("./pet-space-runtime").getActive()?.tree?.takeInteractionChat?.(pack.id);
    let chatTaskToken = null, actionStarted, preserveReaction = false;
    try {
      const autonomy = require("./autonomy");
      const chatId = "chat-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
      chatTaskToken = autonomy.beginUserTask
        ? autonomy.beginUserTask("chat", chatId)
        : null;
      if (!chatTaskToken) autonomy.notifyBusy("chat", true);
      autonomy.notifyActivity("input");
    } catch (_) {}
    // A displayed reply can warm continuity after the foreground turn finishes.
    // New input and explicit invalidation revoke this separate completed owner.
    const isContextOwnerCurrent = () => {
      if (latestContextOwner !== token || activePack()?.id !== pack.id || !agent.isSessionCurrent(pack.id, version)) return false;
      const live = activeContext().settings;
      return isDeepStrictEqual(live.modelConnection, settings.modelConnection) &&
        ["memoryEnabled", "deepseekEnabled", "deepseekApiKey", "deepseekBaseUrl", "deepseekModel"]
          .every(key => live[key] === settings[key]);
    };
    const chatContext = createChatContextHost({ userData: userData(), roleId: pack.id, version,
      settings, time, userRow: loggedUserRow, messageIds, isTurnCurrent, invitation,
      isOwnerCurrent: isContextOwnerCurrent });
    tellStage({ phase: "start", turn: token.turnId, text: userText });
    try {
      const res = await require("./behavior-context").runAgentTurn({
        pack,
        settings,
        userText,
        userData: userData(),
        userInitiated: true,
        allowDisplayPlan: !fromChat && [state.stageWindow, state.wallpaperInputWindow].includes(petLease?.window),
        turnOwner: { roleId: pack.id, sessionVersion: version, turnId: token.turnId, sourceGeneration: null },
        deferHistory: true,
        onStage: stage => { if (isTurnCurrent() && (fromChat || canPresentPet())) e.sender.send("chat-stage", { roleId: pack.id, version, stage }); },
        chatContext,
        signal: token.signal, isTurnCurrent, userToolCap,
        runChatReaction: play => chatTurns.runReaction(token, ({ signal, isCurrent }) => play({
          signal, isCurrent: () => isCurrent() && senderCurrent() && inputCurrent(),
        })),
        createScheduleEvent: createChatSchedule({ roleId: pack.id, clock, isTurnCurrent, requestedAt: time.utcMs }),
        chatDiaryTools: createChatDiaryHost({ token, pack, userToolCap,
          senderId: e.sender.id, currentPack: activePack, loadSettings: liveSettings,
          runtime: diaryMain.getRuntime(userData()), clock, nowMono: () => chatTurns.activeTime(token), isTurnCurrent,
          openReader: request => diaryMain.openDiaryFromTool(request) }),
        memorySources: loggedUserRow ? [{ source_ref: loggedUserRow.source_ref,
          turn_id: token.turnId, event_date: chatMeta.event_date }] : [],
        forgetMemory: createChatForgetHost({ token, pack, userText, userData: userData(), currentPack: activePack,
          loadSettings: liveSettings, runtime: diaryMain.getRuntime(userData()), clock, isTurnCurrent, loggedUserRow,
          revokeSources: (id, refs) => diaryMain.revokeSourcesForPack(userData(), id, refs) }),
        requestTarot: features.tarot.available() ? (proposal, ticket) => {
          if (!features.tarot.available() || !userToolCap.claim("request_tarot_reading", ticket)) return null;
          return require("./tarot").openTarot(proposal, { defer: true, expectedOwner: pack.cardId || pack.id });
        } : undefined,
        requestDailyTarot: require("./daily-events").dailyHost({ pack, settings, version,
          signal: token.signal, isTurnCurrent, userToolCap }),
        captureScreen: pet.capturePrimaryJpeg,
        notifyCapture: (on) => notifyCapture(on, captureOwner),
        applyPlay: (action, line, move, meta) => {
          if (isTurnCurrent() && canPresentPet()) {
            // A text-only turn has nothing for the pet to perform; the reply itself is shown by the chat surface.
            if (!action && !move) return { ok: true, skipped: "no-behavior" };
            const onDispatched = !fromChat && line && meta?.source !== "local-command"
              ? identity => { actionStarted = require("./pet-life").getActive()?.waitForActionStart(identity, token.signal); }
              : undefined;
            const result = pet.sendPlay(action, null, move, { onDispatched, ownedByTree: meta?.pausedScript });
            if (result?.ok === false) {
              // Only an action the user asked for directly (a local command) gets a neutral notice with its next step,
              // on the surface they used and never as a character reply. A model turn's refused action is for the log,
              // as with Coopanion's pet_act: the character's words display as usual.
              if (meta?.source !== "local-command") console.warn("chat action not performed", result.reason || "unknown");
              else if (fromChat) e.sender.send("chat-turn", { reply: { fallbackNote: result.error } });
              else if (fromWallpaper) e.sender.send("wallpaper-tip", { text: result.error });
              else pet.floatText(result.error);
            }
            return result;
          }
        },
        applyMove: (dir, dist) => {
          if (isTurnCurrent() && canPresentPet()) return pet.movePet(dir, dist);
        },
        onMemoryChanged: (roleId, reason) => {
          if (reason === "forget") resetScheduleForPrivacy(roleId);
          try { require("./autonomy").notifyMemoryChanged(roleId); } catch (_) {}
        },
      });
      stopThinkingExpression();
      if (!isTurnCurrent() || res?.stale) {
        if (!fromChat && !canPresentPet()) return { text: "", stale: true };
        if (isLatest() && (token.signal.reason === "expired" || isTurnCurrent() && res?.stale)) {
          return { text: t("chat.reply.incomplete"), source: "timeout", action: null };
        }
        return { text: "", stale: true };
      }
      if (res?.error) {
        if (!fromChat && !canPresentPet()) return { text: "", stale: true };
        res.fallbackTipShown = require("./reply-service").reportFailure(res.error, {
          window: fromChat ? state.chatWindow : petLease.window, roleId: pack.id, requestId: token.turnId });
        return res;
      }
      if (actionStarted && res?.text && !res.dailyReading) {
        const startedAt = await actionStarted;
        if (!isTurnCurrent()) return { text: "", stale: true };
        if (canPresentPet() && startedAt !== null) res.speechLeadMs = Math.max(0, 450 - (performance.now() - startedAt));
      }
      require("./reply-service").prepare(res, pack.id, version);
      const plan = res.displayPlan;
      delete res.displayPlan;
      if (res?.text || res?.dailyReading?.text) {
        const recordText = res.recordText || res.text;
        const addressPromptOffered = res.addressPromptOffered;
        delete res.addressPromptOffered;
        chatLog.appendChatRow(userData(), pack.id, "bot", recordText,
          { ...chatMeta, tarotCard: res.tarotCard, dailyFormat: res.dailyFormat,
            dailyRemark: res.text, dailyReading: res.dailyReading?.text,
            source: res.source === "local-fallback" ? "local-fallback" : "chat", display_status: "UNCERTAIN", at: new Date().toISOString(), messageId: messageIds.bot, source_ref: messageIds.bot });
        const displayWindow = fromChat ? state.chatWindow : canPresentPet() ? petLease.window : null;
        let frameDisplayed = false, frameFailureNotified = false;
        const receipt = { roleId: pack.id, version, messageId: messageIds.bot,
          isCurrent: isTurnCurrent,
          onDisplayed: () => {
            frameDisplayed = true;
            if (!res.privacyReset) {
              if (addressPromptOffered) {
                try { require("../lib/memory").noteUserAddressPrompt(userData(), pack.id, settings.memoryEnabled); }
                catch (error) { console.warn("address prompt state", error?.code || error?.name); }
              }
              agent.pushHistory(pack.id, "user", userText, { ref: messageIds.user, date: chatMeta.event_date, at: chatMeta.at });
              if (res.source !== "local-fallback") agent.pushHistory(pack.id, "assistant", recordText, { ref: messageIds.bot, date: chatMeta.event_date, at: new Date().toISOString() });
              if (res.expressionId) agent.pushHistory(pack.id, "assistant", require("../lib/model-expressions").tag(res.expressionId));
              if (res.source === "deepseek") Promise.resolve(chatContext.warm()).catch(error => console.warn("context warm failed", error?.name || "Error"));
            }
          } };
        const petHost = canPresentPet() ? petLease.window : null;
        if (res.dailyReading && petHost) {
          res.dailyCardHandled = true;
          receipt.onFailed = reason => {
            if (!["window-failed", "renderer-gone"].includes(reason) || frameDisplayed || frameFailureNotified ||
                activePack()?.id !== pack.id || !agent.isSessionCurrent(pack.id, version) ||
                state.hiddenByFullscreen || require("./wallpaper").getActive()?.snapshot()?.fullscreen ||
                !require("./reply-service").petPresentation()) return;
            frameFailureNotified = true;
            pet.floatText(t("tarot.daily.float_failed"));
          };
          const shown = petLease.endpoint !== "pet" || pet.getPetVisualBounds() ? await require("./daily-card").showDailyCard({ card: res.tarotCard,
            ...res.dailyReading, receipt: { ...receipt, isCurrent: () => isTurnCurrent() && canPresentPet() } }) : { shown: false, reason: "no-pet-bounds" };
          res.dailyCardShown = shown.shown;
          if (!shown.shown) {
            // A failed frame must settle immediately, without offering another surface.
            require("./chat-presentation").offer({ ...receipt, window: null });
          } else if (isTurnCurrent() && canPresentPet()) {
            if (res.text) petHost.webContents.send("chat-reply-display", { text: res.text, packId: pack.id });
            if (pack.kind === "pet" && surfaceCapabilities(pack, { surface: petLease.endpoint }).performances.includes("happy")) pet.sendPlay("happy", null);
          }
          if (!isTurnCurrent()) return { text: "", stale: true };
        } else {
          const proof = require("./chat-presentation").offer({ ...receipt, window: displayWindow, actions: plan?.actions,
            onDisplayed() {
              receipt.onDisplayed();
              if (res.text) require("./pet-space-runtime").getActive()?.tree?.noteSpeech?.(pack.id);
            },
            presentation: fromChat ? null : canPresentPet() ? require("./reply-service").capturePetPresentation() : petLease });
          res.presentation = proof;
          if (proof && plan) res.displayPlan = { beats: plan.beats };
          if (proof && !fromChat) displayWindow.webContents.send("chat-reply-display", {
            text: res.text, proof, choices: res.choices, tarotCard: res.tarotCard, dailyReading: res.dailyReading, speechLeadMs: res.speechLeadMs, displayPlan: res.displayPlan });
        }
      }
      if (res.expressionId && (fromChat || canPresentPet())) {
        if (expressions.record(res, pack.id, { ...chatMeta, source: "chat", chat: fromChat }) && !res.text) {
          agent.pushHistory(pack.id, "user", userText, { ref: messageIds.user, date: chatMeta.event_date, at: chatMeta.at });
          agent.pushHistory(pack.id, "assistant", require("../lib/model-expressions").tag(res.expressionId));
        }
      }
      if (canPresentPet()) presentReplyNotice(res, note => fromWallpaper
        ? e.sender.send("wallpaper-tip", { text: note }) : pet.floatText(note));
      if (state.chatWindow && !state.chatWindow.isDestroyed() && from !== state.chatWindow.webContents) {
        state.chatWindow.webContents.send("chat-turn", { user: userText, reply: res });
      }
      if (!fromChat && !canPresentPet()) return { text: "", stale: true };
      preserveReaction = true;
      return res;
    } finally {
      stopThinkingExpression();
      petLease?.release?.();
      endThinking(token);
      // Whatever ended the turn (reply, failure, stop, a newer line from anywhere, settings changing) the wait
      // is told. The page matches the turn id, so an older turn's end never clears a newer turn.
      tellStage({ phase: "end", turn: token.turnId });
      chatTurns.finish(token, { preserveReaction });
      try {
        const autonomy = require("./autonomy");
        if (chatTaskToken && typeof autonomy.endUserTask === "function") {
          autonomy.endUserTask(chatTaskToken);
        } else {
          autonomy.notifyBusy("chat", false);
        }
      } catch (_) {}
    }
  };
  ipcMain.handle("chat", (event, text, owner, epoch) => handleChat(event, text, owner, null, epoch));
  ipcMain.handle("answer-choice", (event, input) => {
    if (!ownsWindow(event, state.wallpaperInputWindow) && !ownsWindow(event, state.stageWindow) && !require("./tarot").allowedSender(event)) {
      return { stale: true, text: t("errors.sender.chat_request") };
    }
    if (!isCurrentInput(event)) return { reason: "stale-choices", text: "" };
    let answer;
    try {
      answer = require("./reply-service").choices.consume(input, { canAnswer: () => modelStatus.modelAvailability(loadSettings()) === "ready", stopDailyTarot: () => {
        if (!features.tarot.available()) throw Object.assign(new Error(), { reason: "stale-choices" });
        try { applySettingsPatch({ dailyTarotEnabled: false }); }
        catch (error) {
          errorLog.report("stop-daily-tarot", error);
          throw Object.assign(new Error(), { reason: "daily-tarot-save-failed" });
        }
        require("./daily-events").clearInvitation();
      } });
    }
    catch (error) {
      if (error.reason === "stale-choices") return { reason: "stale-choices", text: "" };
      if (error.reason === "daily-tarot-save-failed") return { reason: error.reason };
      throw error;
    }
    if (answer.dailyTarotStopped || answer.needsModel) return answer;
    return handleChat(event, answer.text, answer.owner, input.groupId, undefined, answer.dailyTarotAcceptance);
  });

  ipcMain.handle("open-chat", () => {
    require("./windows").revealPetChat({ history: true });
    return true;
  });

  ipcMain.handle("open-pet-menu", (event, pt) => {
    assertPetOrStageSender(event);
    require("./windows").openPetMenu(pt);
    return true;
  });

  ipcMain.handle("get-pet-menu", event => {
    if (!ownsWindow(event, state.petMenuWindow)) throw new Error(t("errors.sender.menu"));
    return require("./windows").getPetMenu();
  });

  ipcMain.handle("pet-menu-command", (event, command) => {
    if (!ownsWindow(event, state.petMenuWindow)) return { ok: false, error: t("errors.sender.menu_request") };
    return require("./windows").runPetMenuCommand(command);
  });

  ipcMain.on("mouse-passthrough", (_e, pass) => {
    try { assertPetSender(_e); } catch (_) { return; }
    if (typeof pass !== "boolean") return;
    require("./pet-window").setPetPassthrough(pass);
  });

  ipcMain.handle("voice-start", async (event, source) => {
    const windows = [[state.chatWindow, "chat"], [state.composeWindow, "compose"],
      [state.petWindow, "compose"], [state.wallpaperInputWindow, "wallpaper"]];
    const origin = windows.find(([win]) => win && !win.isDestroyed() && event?.sender === win.webContents &&
      event.senderFrame === event.sender.mainFrame);
    if (!origin) return { ok: false, ignored: true };
    if (modelStatus.modelAvailability(loadSettings()) !== "ready") return { ok: false, needsModel: true };
    return require("./voice").beginVoice(source || "hotkey", { surface: origin[1] });
  });
  ipcMain.handle("voice-ready", (event, sessionId) => {
    assertPetOrStageSender(event);
    return require("./voice").recordingReady(sessionId);
  });
  const voiceSender = event => [state.petWindow, state.stageWindow, state.chatWindow, state.composeWindow, state.wallpaperInputWindow]
    .some(win => win && !win.isDestroyed() && event?.sender === win.webContents && event.senderFrame === event.sender.mainFrame);
  ipcMain.handle("voice-stop", async (_e, sessionId, limitReached = false) => {
    if (!voiceSender(_e)) return { ok: false, ignored: true };
    if (sessionId === undefined || sessionId === null || sessionId === "") return { ok: false, ignored: true };
    if (typeof limitReached !== "boolean") return { ok: false, ignored: true };
    if (limitReached) assertPetOrStageSender(_e);
    return require("./voice").endVoice(sessionId, limitReached);
  });
  ipcMain.handle("voice-cancel", async (_e, sessionId) => voiceSender(_e) ? require("./voice").cancelVoice(sessionId) : { ok: false, ignored: true });

  ipcMain.handle("transcribe-audio", async (_e, payload) => {
    assertPetOrStageSender(_e);
    const voice = require("./voice");
    if (!voice.isActive(payload?.sessionId)) return { ok: false, error: "stale-session", text: "" };
    const data = payload?.data;
    const binary = require("node:util").types.isArrayBuffer(data) || ArrayBuffer.isView(data);
    const length = binary ? data.byteLength : NaN;
    if (!Number.isSafeInteger(length) || length < 0 || length > 8 * 1024 * 1024) throw new Error(t("errors.voice.data_invalid"));
    try {
      const bytes = ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data);
      if (bytes.length < 200) {
        const finished = voice.finishVoice(payload?.sessionId);
        if (!finished.ok) return { ok: false, error: "stale-session", text: "" };
        voice.notifyVoice("idle");
        return { ok: false, error: "too-short", text: "" };
      }
      const text = await stt.transcribeBuffer(bytes);
      if (!voice.isActive(payload?.sessionId)) return { ok: false, error: "stale-session", text: "" };
      const result = await voice.handleTranscribedText(text, {
        autoSend: false,
        sessionId: payload?.sessionId,
      });
      if (result.stale) return { ok: false, error: "stale-session", text: "" };
      voice.settleTranscribed(payload?.sessionId, result);
      return { ok: true, ...result };
    } catch (err) {
      // voice-diagnostics records it once; the console capture then skips the same object.
      require("./voice-diagnostics").record("transcribe", err, payload?.data?.length);
      console.warn("transcribe failed", err);
      const message = require("../lib/user-errors").sttFailureMessage(err);
      const finished = voice.failTranscribe(payload?.sessionId, message);
      if (!finished.ok) return { ok: false, error: "stale-session", text: "" };
      return { ok: false, error: message, text: "" };
    }
  });

  ipcMain.handle("win-min", (e) => {
    if (e.senderFrame !== e.sender.mainFrame) return;
    workspace.nativeWindowFor(e.sender)?.minimize();
  });

  ipcMain.handle("win-close", (e) => {
    if (e.senderFrame !== e.sender.mainFrame) return;
    const win = workspace.nativeWindowFor(e.sender);
    if (win === state.composeWindow) require("./compose").closeComposeWindow();
    else if (win && win !== state.petWindow) win.close();
  });

  const helpPages = ["chat", "settings"].map(key => ({
    key,
    url: pathToFileURL(path.join(paths.appDir(), "renderer", key + ".html")).href,
  }));
  const helpDirectory = new URL("https://findahelpline.com/");
  ipcMain.handle("open-help-directory", (event, ...args) => {
    const allowed = helpPages.some(({ key, url }) =>
      ownsWindow(event, state[key + "Window"]) && event.senderFrame.url?.split(/[?#]/, 1)[0] === url);
    if (!allowed) throw new Error("help directory: invalid sender");
    if (args.length || helpDirectory.protocol !== "https:" || helpDirectory.hostname !== "findahelpline.com") {
      throw new Error("help directory: invalid request");
    }
    return shell.openExternal(helpDirectory.href);
  });

  const modelsPageUrl = pathToFileURL(path.join(paths.appDir(), "renderer", "models.html")).href;
  ipcMain.handle("model-connection:open-key-page", (event, providerId, regionId) => {
    if (!ownsWindow(event, state.modelsWindow) || event.senderFrame.url?.split(/[?#]/, 1)[0] !== modelsPageUrl) {
      throw new Error("model key page: invalid sender");
    }
    const url = require("../lib/model-providers").providerKeyPage(providerId, regionId);
    if (!url || new URL(url).protocol !== "https:") throw new Error("model key page: invalid provider or region");
    return shell.openExternal(url);
  });
  require("./model-connection-test").registerModelConnectionTestIpc({
    ipcMain,
    getPage(event) {
      const page = state.modelsWindow;
      return ownsWindow(event, page) && page.webContents.getURL().split(/[?#]/)[0] === modelsPageUrl ? page : null;
    },
    loadSnapshot: require("./state").modelConnectionSnapshot,
  });

  ipcMain.handle("get-settings", (event) => {
    appPageOnly(event);
    const { pack, settings } = resolveActive();
    return {
      ...presentSettings(settings),
      ...(workspace.pageForContents(event.sender)?.key === "settings"
        ? { loginStartup: require("./login-startup").loginStartup().snapshot() } : {}),
      ...require("./pet-window").petScaleGeometry(pack, settings),
      wallpaperAvailable: Boolean(pack?.wallpaper),
      wallpaperDisplays: (screen?.getAllDisplays?.() || []).map((display, index) => ({
        id: String(display.id), label: display.label || t("settings.display.fallback_label", { n: index + 1 }),
      })),
    };
  });

  const habitsSettings = new Set(["hidden", "wallpaperEnabled", "wallpaperDisplayId", "alwaysOnTop", "petScale",
    "petIdleActivity", "hideOnFullscreen", "visionEnabled", "autonomyEnabled", "dailyTarotEnabled", "screenRulesVersion", "hideHotkey", "voiceHotkey"]);
  const modelSettings = new Set(["deepseekEnabled", "modelProvider", "modelConnectionProvider", "modelRegion", "modelProtocol",
    "modelWorkspaceId", "modelOrganization", "modelProject", "modelAppId", "modelToolCapability", "deepseekModel", "visionModel", "customBaseUrl",
    "deepseekApiKey", "audioInputDeviceId"]);
  ipcMain.handle("save-settings", (e, partial, roleId) => {
    workspaceOnly(e);
    const page = workspace.pageForContents(e.sender)?.key;
    if (page === "settings" && partial && typeof partial === "object" && !Array.isArray(partial) &&
        Object.keys(partial).length === 1 && Object.hasOwn(partial, "loginStartupEnabled") &&
        typeof partial.loginStartupEnabled === "boolean") {
      try {
        return { loginStartup: require("./login-startup").loginStartup().set(partial.loginStartupEnabled) };
      } catch (error) {
        console.warn("login startup setting failed", error);
        throw new SettingsError("settings.login_startup.failed");
      }
    }
    const allowed = page === "habits" ? habitsSettings : page === "models" ? modelSettings : null;
    if (!allowed || !partial || typeof partial !== "object" || Array.isArray(partial) ||
        !Object.keys(partial).length || Object.keys(partial).some(key => !allowed.has(key)) ||
        Object.hasOwn(partial, "dailyTarotEnabled") && !features.tarot.available()) {
      throw new SettingsError("errors.sender.settings_page");
    }
    return applySettingsPatch(partial, roleId);
  });

  function applySettingsPatch(partial, roleId) {
    const tray = require("./tray");
    const { previous: previousSettings, saved: next } = saveSettingsChange(partial, roleId ?? null);
    if (!isDeepStrictEqual(previousSettings.modelConnection, next.modelConnection) ||
        ["memoryEnabled", "deepseekEnabled", "deepseekApiKey", "deepseekBaseUrl", "deepseekModel", "visionModel", "modelProvider", "customBaseUrl", "visionEnabled"]
        .some(key => previousSettings[key] !== next[key])) invalidateChat("permissions-changed");
    const pet = require("./pet-window");
    let petScaleGeometry;
    const scaled = Object.hasOwn(partial || {}, "petScale") ? activePack() : undefined;
    if (scaled !== undefined && next.petScale !== previousSettings.petScale) petScaleGeometry = pet.resizePetToPack(scaled, { petScale: next.petScale });
    if (scaled !== undefined && !petScaleGeometry) petScaleGeometry = pet.petScaleGeometry(scaled, next);
    tray.applyAlwaysOnTop(next.alwaysOnTop);
    const hotkeyBind = tray.registerHotkeys(next);
    tray.notifySettings(next);
    tray.rebuildTrayMenu();
    return { ...presentSettings(next), ...petScaleGeometry, hotkeyBind };
  }

  ipcMain.handle("set-compose-open", (_e, open) => {
    assertPetOrStageSender(_e);
    const compose = require("./compose");
    const on = open && typeof open === "object" ? Boolean(open.compose) : Boolean(open);
    if (on) compose.openComposeWindow();
    else compose.closeComposeWindow();
    return { ok: true, composeOpen: on };
  });

  ipcMain.on("pet-compose-hover", (_e, hovered, dismissLauncher = false) => {
    try { assertPetOrStageSender(_e); } catch (_) { return; }
    if (typeof hovered !== "boolean" || typeof dismissLauncher !== "boolean") return;
    const compose = require("./compose");
    if (hovered && (!require("./pet-host").petHost(state)?.isVisible() || state.hiddenByFullscreen)) return;
    const was = state.petComposeHover;
    state.petComposeHover = Boolean(hovered);
    if (state.petComposeHover) compose.openComposeWindow({ focus: false });
    else if (dismissLauncher && compose.hideLauncher()) return;
    else if (was === true) compose.pointerLeftCompose();
  });

  ipcMain.on("compose-hover", (_e, hovered) => {
    if (_e.sender !== state.composeWindow?.webContents || _e.senderFrame !== _e.sender.mainFrame || typeof hovered !== "boolean") return;
    const compose = require("./compose");
    const was = state.composerHover;
    state.composerHover = Boolean(hovered);
    if (state.composerHover) clearTimeout(state.composeHoverCloseTimer);
    else if (was === true) compose.pointerLeftCompose();
  });

  ipcMain.on("compose-expanded", (e, expanded) => {
    if (!state.composeWindow || state.composeWindow.isDestroyed()) return;
    if (e.sender !== state.composeWindow.webContents || e.senderFrame !== e.sender.mainFrame) return;
    const compose = require("./compose");
    const was = state.composeExpanded;
    try { require("./autonomy").notifyBusy("compose", Boolean(expanded)); } catch (_) {}
    state.composeExpanded = Boolean(expanded);
    if (state.composeExpanded) compose.markComposeInteraction();
    compose.positionComposeBesidePet();
    if (state.composeExpanded && !was) compose.armDismiss();
    compose.syncOutsideWatch();
  });

  ipcMain.on("compose-field-height", (e, height) => {
    if (!state.composeWindow || state.composeWindow.isDestroyed()) return;
    if (e.sender !== state.composeWindow.webContents || e.senderFrame !== e.sender.mainFrame) return;
    require("./compose").setComposeFieldHeight(height);
  });

  ipcMain.on("compose-hint-text", (e, text, source) => {
    if (!state.composeWindow || state.composeWindow.isDestroyed()) return;
    if (e.sender !== state.composeWindow.webContents || e.senderFrame !== e.sender.mainFrame) return;
    if (typeof text !== "string") return;
    state.composeHintText = text.slice(0, 4096);
    state.composeHintIsNote = source === "note";
    if (state.composeExpanded) require("./compose").positionComposeBesidePet();
  });

  ipcMain.on("compose-hold", (_e, on) => {
    if (!ownsWindow(_e, state.composeWindow) || typeof on !== "boolean") return;
    const compose = require("./compose");
    state.composeVoicePin = Boolean(on);
    if (!on) compose.scheduleComposeHoverClose();
    compose.syncOutsideWatch();
  });

  ipcMain.on("float-text", (_e, text) => {
    try { appPageOnly(_e); } catch (_) { return; }
    if (typeof text !== "string") return;
    require("./pet-window").floatText(text);
  });

  ipcMain.on("pet-drag-by", (_e, delta) => {
    try { assertPetSender(_e); } catch (_) { return; }
    require("./pet-window").nudgePetWindow(delta, { closeMenu: true });
  });
  ipcMain.on("report-pet-facing", (event, direction) => {
    try { assertPetSender(event); } catch (_) { return; }
    if (direction === "left" || direction === "right") require("./pet-window").reportPetFacing(direction);
  });

  ipcMain.on("pet-nudge-by", (_e, delta) => {
    try { assertPetSender(_e); } catch (_) { return; }
    require("./pet-window").nudgePetWindow(delta);
  });

  ipcMain.handle("get-work-area", (event) => {
    assertPetSender(event);
    const { screen } = require("electron");
    if (!state.petWindow || state.petWindow.isDestroyed()) return null;
    const b = state.petWindow.getBounds();
    const work = (screen.getDisplayMatching?.(b) || screen.getPrimaryDisplay()).workArea;
    return {
      win: { x: b.x, y: b.y, width: b.width, height: b.height },
      work: { x: work.x, y: work.y, width: work.width, height: work.height },
    };
  });

  const assertChatSender = (event) => {
    const win = state.chatWindow;
    if (!event || !win || win.isDestroyed() || event?.sender !== win.webContents ||
        !win.webContents.mainFrame || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error(t("errors.sender.chat_only"));
    }
  };

  const chatLogBefore = (request) => {
    if (request == null) return null;
    if (typeof request !== "object" || Array.isArray(request)) {
      throw new Error(chatLog.CHAT_PAGE_BAD);
    }
    const keys = Object.keys(request);
    if (!keys.length) return null;
    if (keys.length !== 1 || keys[0] !== "before") throw new Error(chatLog.CHAT_PAGE_BAD);
    return request.before == null ? null : request.before;
  };

  ipcMain.handle("get-chat-log", (event, request) => {
    assertChatSender(event);
    const before = chatLogBefore(request);
    const pack = currentPack();
    if (!pack) return { messages: [], cursor: null, hasMore: false };
    return chatLog.loadChatPage(userData(), pack.id, before);
  });

  const assertSettingsSender = (event) => {
    const win = state.settingsWindow;
    if (!event || !win || win.isDestroyed() || event?.sender !== win.webContents ||
        !win.webContents.mainFrame || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error(t("errors.sender.settings_only"));
    }
  };

  ipcMain.handle("open-privacy", event => {
    assertSettingsSender(event);
    return require("./privacy-window").open();
  });
  ipcMain.handle("close-privacy", event => require("./privacy-window").close(event));
  ipcMain.handle("export-diagnostic", event => {
    assertSettingsSender(event);
    return require("./diagnostic-export").exportDiagnostic(workspace.nativeWindowFor(event.sender));
  });
  ipcMain.handle("diagnostic-status", event => {
    assertSettingsSender(event);
    return require("./diagnostic-export").getDiagnosticStatus();
  });
  ipcMain.handle("open-diagnostic-folder", event => {
    assertSettingsSender(event);
    return require("./diagnostic-export").openLastDiagnostic();
  });
  ipcMain.handle("report-voice-error", (event, detail) => {
    try { assertPetOrStageSender(event); } catch (error) { console.warn("voice diagnostic sender rejected", error.message); throw new Error(t("errors.sender.voice_diagnostic")); }
    if (typeof detail !== "string" || detail.length > 1000) throw new Error(t("errors.voice.diagnostic_invalid"));
    require("./voice-diagnostics").record("microphone", detail);
    return { ok: true };
  });

  ipcMain.handle("get-current-pack", (event) => {
    assertSettingsSender(event);
    const pack = currentPack();
    return pack ? { id: pack.id, name: pack.persona?.displayName || pack.name || pack.id } : null;
  });

  ipcMain.handle("clear-memory", (event, request) => {
    assertSettingsSender(event);
    const tarotAvailable = features.tarot.available();
    const failure = (errorKey, errorParams, progress) => ({
      ok: false, ...progress, error: statusText(errorKey, errorParams), errorKey,
      ...(errorParams && { errorParams }),
    });
    const phrase = request?.phrase;
    if (typeof phrase !== "string" || phrase.trim().toLowerCase() !== "goodbye") {
      return failure("memories.clear.need_phrase", { phrase: "goodbye" });
    }
    const pack = currentPack();
    if (!pack) return failure("memories.clear.no_role");
    if (request.packId !== pack.id) {
      return failure("memories.clear.role_changed");
    }
    invalidateChat("memory-cleared");
    resetScheduleForPrivacy(pack.id);
    const chatWindows = [state.chatWindow, state.composeWindow, state.stageWindow, state.wallpaperInputWindow];
    const failed = result => {
      const draft = { roleId: pack.id, version: agent.sessionVersion(pack.id) };
      for (const window of chatWindows) if (window && !window.isDestroyed()) window.webContents.send("chat-session-renewed", draft);
      return result;
    };
    try { agent.clearSession(pack.id, userData()); }
    catch (_) { return failed(failure("memories.clear.context_failed")); }
    try { diaryMain.clearDiaryForPack(userData(), pack.id); }
    catch (_) { return failed(failure("memories.clear.diary_failed")); }
    try { require("./tarot").clearFor(pack.cardId || pack.id); }
    catch (_) { return failed(failure(tarotAvailable ? "memories.clear.tarot_failed" : "memories.clear.local_data_failed",
      undefined, { partial: true, diaryCleared: true })); }
    try {
      memory.clearMemory(userData(), pack.id);
      try { require("./autonomy").notifyMemoryChanged(pack.id); } catch (_) {}
    } catch (err) {
      return failed(failure(tarotAvailable ? "memories.clear.memory_unconfirmed" : "memories.clear.memory_unconfirmed_basic", undefined, {
        memoryCleared: null, chatCleared: false, diaryCleared: true, tarotCleared: true,
      }));
    }
    try {
      const schedules = require("./scheduled-events");
      schedules.cancel("memory-cleared", pack.id);
      const store = schedules.getStore() || createScheduleStore({ userData: userData(), currentRoleId: () => currentPack()?.id });
      if (store.clear(pack.id).status !== "ready") throw new Error("Schedule clear failed");
    } catch (_) {
      return failed(failure(tarotAvailable ? "memories.clear.schedule_failed" : "memories.clear.schedule_failed_basic", undefined, {
        partial: true, diaryCleared: true, tarotCleared: true, memoryCleared: true, scheduleCleared: false, chatCleared: false,
      }));
    }
    let cleared;
    try {
      cleared = chatLog.clearChat(userData(), pack.id);
    } catch (err) {
      return failed(failure("memories.clear.chat_failed", undefined, {
        partial: true, memoryCleared: true, chatCleared: false,
      }));
    }
    const progress = { memoryCleared: true, chatCleared: true };
    let filterError;
    try { diaryMain.releaseBlockedSourcesAfterChatClear(userData(), pack.id); }
    catch (_) {
      filterError = failure("memories.clear.source_filter_failed", undefined, { partial: true, ...progress });
    }
    // Only once the chat is really gone does the card that belonged to it go too.
    if (state.dailyCardWindow) require("./daily-card").closeDailyCard();
    for (const window of chatWindows) {
      if (window && !window.isDestroyed()) window.webContents.send("chat-cleared");
    }
    state.updateService?.offerBackupDeletion(pack.id);
    if (filterError) return filterError;
    if (cleared && cleared.backedUp) {
      return {
        ok: true,
        ...progress,
        notice: chatLog.CHAT_CLEARED_BACKUP_NOTE,
        noticeKey: "chat.log.cleared_backup",
      };
    }
    return { ok: true, ...progress };
  });

  ipcMain.handle("clear-last-import-dir", (event) => {
    if (ownsWindow(event, state.charactersWindow)) managerOnly(event);
    else assertSettingsSender(event);
    assertEditable();
    try {
      require("./windows").clearLastImportDir();
    } catch (_err) {
      return { ok: false, error: t("characters.clear_failed") };
    }
    return { ok: true };
  });

  ipcMain.handle("import-pack", async (event, selectedId) => {
    if (!(BrowserWindow.fromWebContents(event.sender) || workspace.pageForContents(event.sender)) || !event.sender.mainFrame ||
        event.senderFrame !== event.sender.mainFrame) throw new Error(t("errors.sender.pack_import"));
    assertEditable();
    if (event.sender === state.charactersWindow?.webContents) {
      managerOnly(event);
      if (selectedId != null) characterId(selectedId);
      if (importingPack) throw new Error(t("pack.import.busy"));
      importingPack = true;
      const asyncDpet = require("../lib/dpet-prepare-async");
      asyncDpet.installQuitGuard(require("electron").app);
      try { return await asyncDpet.withDpetImport(async () => {
        const picked = await dialog.showOpenDialog(workspace.nativeWindowFor(state.charactersWindow), {
          title: t("pack.import.picker_title"), defaultPath: paths.bundledPacksDir(), properties: ["openFile"],
          filters: [{ name: t("pack.import.filter"), extensions: ["dpet", "json", "png"] }],
        });
        if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
        managerOnly(event);
        const packsApi = require("../lib/packs");
        const source = picked.filePaths[0];
        const extension = path.extname(source).toLowerCase();
        if (extension === ".json" || extension === ".png") return importCardFile(source);
        if (extension !== ".dpet") throw new Error(t("pack.import.wrong_type"));
        const controller = new AbortController();
        const abortImport = () => controller.abort();
        event.sender.once("destroyed", abortImport);
        try {
        const preview = await packsApi.previewDpetPackAsync(source, cacheDir(), { signal: controller.signal });
        managerOnly(event);
        if (!preview) throw new Error(t("pack.import.unusable"));
        const before = rawPacks();
        const previous = before.find((pack) => pack.id === preview.id);
        const settings = loadSettings();
        const cardRows = characters.listCards(userData(), before, settings);
        const users = cardRows
          .filter((row) => row.resourcePackId === preview.id);
        const importedRoot = importedDir();
        const managedName = packsApi.importTargetName(importedRoot, preview.id,
          previous?.sourceFile && require("path").dirname(previous.sourceFile) === importedRoot
            ? require("path").basename(previous.sourceFile) : undefined);
        const targetPath = require("path").resolve(importedRoot, managedName);
        const expectedTargetIdentity = packsApi.dpetFileIdentity(targetPath, true);
        const expectedSources = packsApi.findInstalledPackSources(importedRoot, preview.id);
        const replacingPack = Boolean(previous) || expectedTargetIdentity !== null || expectedSources.length > 0;
        const relevantBindings = (rows) => rows
          .filter((row) => row.id === selectedId || row.resourcePackId === preview.id)
          .map((row) => [row.id, row.resourcePackId ?? null])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
        const frozenBindings = JSON.stringify(relevantBindings(cardRows));
        const assertImportTargetsUnchanged = () => {
          managerOnly(event);
          const currentSettings = loadSettings();
          const currentRows = characters.listCards(userData(), before, currentSettings);
          if (JSON.stringify(relevantBindings(currentRows)) !== frozenBindings) {
            throw new Error(t("pack.import.binding_changed"));
          }
          if (packsApi.dpetFileIdentity(targetPath, true) !== expectedTargetIdentity ||
              !isDeepStrictEqual(packsApi.findInstalledPackSources(importedRoot, preview.id), expectedSources)) {
            throw new Error(t("pack.import.target_changed"));
          }
          return currentSettings;
        };
        const description = importPreviewDescription(preview);
        const appearanceOnly = !preview.persona && !preview.characterCard;
        const appearanceTarget = appearanceOnly
          ? cardRows.find((row) => row.id === selectedId) : null;
        if (appearanceOnly && !users.length && !appearanceTarget) {
          throw new Error(t("characters.import_appearance_select"));
        }
        const appearanceImpact = (key) => appearanceTarget
          ? "\n" + t(key, { name: appearanceTarget.card.data.name || t("characters.unnamed") }) : "";
        let create = true;
        if (!users.length && (appearanceOnly || replacingPack)) {
          const detail = description + (replacingPack ? "\n" + t("pack.import.replace_detail") : "") +
            appearanceImpact("characters.import_appearance_bind");
          const answer = await dialog.showMessageBox(workspace.nativeWindowFor(state.charactersWindow), packImportConfirmation(preview, detail));
          if (answer.response !== 1) return { canceled: true };
        }
        if (users.length) {
          if (appearanceOnly) {
            const alreadyBound = appearanceTarget?.resourcePackId === preview.id;
            if (!appearanceTarget || alreadyBound) {
              const answer = await dialog.showMessageBox(workspace.nativeWindowFor(state.charactersWindow), packUpdateOnlyConfirmation(description));
              if (answer.response !== 0) return { canceled: true };
              create = false;
            } else {
              const answer = await dialog.showMessageBox(workspace.nativeWindowFor(state.charactersWindow), {
                type: "question", title: t("pack.duplicate.title"), message: t("pack.duplicate.message"),
                detail: description + "\n" + t("pack.duplicate.detail") +
                  appearanceImpact("characters.import_appearance_rebind"),
                buttons: [t("pack.duplicate.update_and_bind"), t("pack.duplicate.update_only"), t("characters.cancel")], defaultId: 1, cancelId: 2, noLink: true,
              });
              if (answer.response === 2) return { canceled: true };
              create = answer.response === 0;
            }
          } else {
            const answer = await dialog.showMessageBox(workspace.nativeWindowFor(state.charactersWindow), {
              type: "question", title: t("pack.duplicate.title"), message: t("pack.duplicate.message"),
              detail: description + "\n" + t("pack.duplicate.detail"),
              buttons: [t("pack.duplicate.create_new"), t("pack.duplicate.update_only"), t("characters.cancel")], defaultId: 1, cancelId: 2, noLink: true,
            });
            if (answer.response === 2) return { canceled: true };
            create = answer.response === 0;
          }
        }
        assertImportTargetsUnchanged();
        if (appearanceOnly && create && !characters.getCard(userData(), rawPacks(), loadSettings(), selectedId)) {
          throw new Error(t("characters.import_appearance_select"));
        }
        let row, commitSettings;
        // Metadata is obtained only through pack APIs; the installer owns rollback and paths.
        const metadata = (pack) => JSON.stringify([pack.id, pack.version, pack.persona, pack.characterCard, pack.behaviors, pack.emotions]);
        const pack = await packsApi.importDpetAsync(source, importedDir(), cacheDir(), {
          expectedSha: preview.archiveSha256, expectedTargetIdentity, expectedSources, signal: controller.signal,
          beforeCommit() { commitSettings = assertImportTargetsUnchanged(); },
          managedName,
          commitPack(installed) {
            if (metadata(installed) !== metadata(preview)) throw new Error(t("pack.import.changed"));
            row = characters.importPackCard(userData(), [...before.filter((p) => p.id !== installed.id), installed],
              commitSettings, installed, selectedId, create, !before.some((p) => p.id === installed.id));
          },
        });
        importedResourceChanged(pack);
        const systemTip = row ? controlTagImportTip(row.card) : t("pack.import.appearance_updated");
        return { id: row?.id || selectedId, created: Boolean((pack.persona || pack.characterCard) && row),
          systemTip };
        } finally { event.sender.removeListener("destroyed", abortImport); }
      }); } finally { importingPack = false; }
    }
    if (selectedId !== undefined) throw new Error(t("pack.import.params_invalid"));
    await require("./windows").importPackDialog();
    return presentSettings(loadSettings());
  });

  ipcMain.handle("import-pack-folder", async (event) => {
    const assertSender = () => {
      if (!(BrowserWindow.fromWebContents(event.sender) || workspace.pageForContents(event.sender)) || !event.sender.mainFrame ||
          event.senderFrame !== event.sender.mainFrame) throw new Error(t("errors.sender.pack_import"));
    };
    assertSender();
    assertEditable();
    const fromManager = ownsWindow(event, state.charactersWindow);
    const assertOwner = fromManager ? () => managerOnly(event) : assertSender;
    const pack = await require("./windows").importPackFolder({
      activate: !fromManager, parent: fromManager ? state.charactersWindow : null, assertOwner,
    });
    if (fromManager && pack) importedResourceChanged(pack);
    return pack;
  });

  if (hotEdit) {
    const assertHotEditSender = (event) => {
      const win = state.promptHotEditWindow;
      if (!event || !event.sender || !win || win.isDestroyed() || event?.sender !== win.webContents ||
          !event.sender.mainFrame || event.senderFrame !== event.sender.mainFrame) {
        throw new Error(hotEdit.MESSAGES.sender);
      }
      if (paths.isPackaged()) throw new Error(hotEdit.MESSAGES.packaged);
    };
    ipcMain.handle("prompt-hot-edit-list", (event) => {
      assertHotEditSender(event);
      return hotEdit.listMidFiles();
    });
    ipcMain.handle("prompt-hot-edit-read", (event, id) => {
      assertHotEditSender(event);
      return hotEdit.readMidFile(id);
    });
    ipcMain.handle("prompt-hot-edit-save", (event, id, text) => {
      assertHotEditSender(event);
      return hotEdit.saveMidFile(id, text);
    });
    ipcMain.handle("prompt-hot-edit-reset", async (event, id) => {
      assertHotEditSender(event);
      const response = await dialog.showMessageBox(state.promptHotEditWindow, {
        type: "warning", title: t("prompts.reset.title"), message: t("prompts.reset.message"),
        detail: t("prompts.reset.detail"),
        buttons: [t("prompts.reset.keep"), t("common.restore_default")], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (response.response !== 1) return { canceled: true };
      assertHotEditSender(event);
      return hotEdit.resetMidFile(id);
    });
    ipcMain.handle("prompt-hot-edit-cancel", (event) => {
      assertHotEditSender(event);
      return hotEdit.cancelHotEdit();
    });
  }
  diaryMain.registerDiaryIpc(ipcMain, { userData, currentPack, loadSettings, state });
  registerScheduleControlsIpc(ipcMain, { clock: chatClock, state, dialog, nativeWindowFor: workspace.nativeWindowFor,
    currentRoleId: () => activePack()?.id, getStore: () => require("./scheduled-events").getStore(),
    pendingWithdrawal: (...args) => require("./scheduled-events").pendingWithdrawal(...args),
    cancelReminder: (...args) => require("./scheduled-events").cancel(...args) });
}

module.exports = { registerIpc, registerPetTravelIpc, notifyCapture, invalidateChat, withdrawToolConfirmation, switchPack };
