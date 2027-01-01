const { t, tOr } = require("../lib/i18n");
const taskbarWindow = require("./taskbar-window");
const { menuEntries } = require("../lib/capability-catalog");
const promptConfig = require("../lib/prompt-config");
const fs = require("fs");
const path = require("path");
const { BrowserWindow, screen, dialog } = require("electron");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { createControlPresenter } = require("./control-presenter");
const { MENU_WIDTH, MENU_HEIGHT, petMenuSize, trayAnchor, positionPetMenu } = require("./pet-menu-placement");
const paths = require("../lib/paths");
const hotEdit = require("../lib/prompt-hot-edit");
const { isDeepStrictEqual } = require("node:util");
const { modelAvailability } = require("../lib/model-availability");
const agent = require("../lib/agent");
const chatLog = require("../lib/chat-log");
const memoryLib = require("../lib/memory");
const { writeRevision: settingsWriteRevision } = require("../lib/settings");
const { withPromptSnapshot } = require("../lib/prompt-overrides");
const behaviorContext = require("./behavior-context");
const { createFreshness, sameOwner, validOwner } = require("../lib/freshness");
const { chatterTurnExtras, loadRecentChatterHistory, RECENT_MESSAGES } = require("../lib/chatter");
const { deliverPetFloat, reportUserDataNotice, reportSettingsSaveFailure } = require("./user-data-notice");
const { importDpetAsync, previewDpetPackAsync, importTargetName, importFolder, previewFolderImport, findInstalledPackSources } = require("../lib/packs");
const {
  state,
  appFile,
  currentPack,
  loadSettings,
  saveSettings,
  userData,
  importedDir,
  cacheDir,
  chatterContext,
} = require("./state");
let chatterFreshness;
const pendingPokes = new Set();
const EVENT_REPLY_MS = 15_000;

function showCorruptUserDataNote(text, key) {
  return reportUserDataNotice(text, {
    showMessageBox: options => dialog.showMessageBox(options),
    showErrorBox: (title, message) => dialog.showErrorBox(title, message),
  }, key);
}
if (typeof chatLog.setCorruptNotice === "function") chatLog.setCorruptNotice(showCorruptUserDataNote);
if (typeof memoryLib.setCorruptNotice === "function") memoryLib.setCorruptNotice(showCorruptUserDataNote);

function dialogWindowOptions(extra = {}) {
  return {
    frame: false,
    show: false,
    backgroundColor: require("./appearance").background("#FDF8F0"),
    autoHideMenuBar: true,
    minimizable: true,
    maximizable: false,
    resizable: true,
    hasShadow: true,
    thickFrame: true,
    webPreferences: browserWebPreferences(),
    ...extra,
  };
}

function createDialog(opts, { waitForPaint = true } = {}) {
  const win = hardenWindow(taskbarWindow.create(BrowserWindow, dialogWindowOptions(opts)));
  if (waitForPaint) win.once("ready-to-show", () => win.show());
  return win;
}

let menuPendingShow = false;
let menuLoaded = false;
let menuBlurArmed = false;
let menuBlurTimer = null;
let menuPresenter = null;
let menuSize = null;
let menuSource = "pet";
let menuPlacement = {};
let menuRevision = 0;
let menuOpenGeneration = 0;
let menuSession = null;

function getPetMenu() {
  return menuSession ? { ...menuSession.view, revision: menuRevision, placement: menuPlacement } : { items: [], revision: menuRevision };
}

const menuFailure = errorKey => ({ ok: false, error: t(errorKey), errorKey });

async function runPetMenuCommand(command) {
  if (command?.revision !== menuRevision || !menuPendingShow) return menuFailure("menu.updated");
  if (command.id === "close") { closePetMenu(); return { ok: true }; }
  if (menuSource === "tray" && require("./pet-space-runtime").getActive()?.space?.snapshot().travel) {
    closePetMenu();
    return { ok: true };
  }
  if (command.id === "model-setup" && menuSession?.setup) {
    const choice = menuSession.setup;
    closePetMenu();
    require("./model-feature-entry").openModelSettings(choice);
    return { ok: true };
  }
  const openGeneration = menuOpenGeneration;
  const run = menuSession?.commands.get(command.id);
  if (!run) return menuFailure("menu.command_unavailable");
  try {
    const result = await run();
    if (result?.ok === false) {
      const { error, errorKey, errorReasonKey } = result;
      return error ? { ok: false, error, ...(errorKey && { errorKey }), ...(errorReasonKey && { errorReasonKey }) }
        : menuFailure("menu.command_failed");
    }
    if (openGeneration !== menuOpenGeneration || !menuPendingShow) return { ok: true };
    if (result?.setup) {
      menuSession.setup = result.setup;
      return { ok: true, setup: result.setup.text, setupKey: result.setup.textKey };
    }
    closePetMenu();
    return { ok: true };
  } catch (error) {
    reportSettingsSaveFailure(error, { state, floatText: require("./pet-window").floatText });
    return error?.message ? { ok: false, error: error.message } : menuFailure("menu.command_failed");
  }
}

function refreshPetMenu({ notify = true, preserveStatus = false } = {}) {
  if (!menuPendingShow) return;
  menuSession = require("./pet-menu-model").build(menuSource);
  menuRevision += 1;
  const win = state.petMenuWindow;
  if (notify && menuLoaded && win && !win.isDestroyed()) win.webContents.send("pet-menu-refresh", preserveStatus);
}

function closePetMenu() {
  menuPendingShow = false;
  menuSession = null;
  menuBlurArmed = false;
  clearTimeout(menuBlurTimer);
  menuPresenter?.cancel();
  const win = state.petMenuWindow;
  if (win && !win.isDestroyed() && win.isVisible()) win.hide();
}

function disposePetMenuWindow() {
  closePetMenu();
  const win = state.petMenuWindow;
  if (win && !win.isDestroyed()) win.close();
}

// Prewarmed controls belong to the desktop host, not to the tray lifetime.
function disposePetControls() {
  if ([state.petWindow, state.stageWindow].some(win => win && !win.isDestroyed())) return;
  require("./compose").disposeComposeWindow();
  disposePetMenuWindow();
}

function menuActions(current = currentPack()) {
  const surface = require("./pet-space-runtime").getActive()?.space?.snapshot()?.activeSurface || "pet";
  return menuEntries(current, { ...loadSettings(), surface });
}

function prewarmPetMenuWindow() {
  if (state.petMenuWindow && !state.petMenuWindow.isDestroyed()) return state.petMenuWindow;
  const width = MENU_WIDTH;
  const height = MENU_HEIGHT;
  const win = new BrowserWindow({
    width,
    height,
    frame: false,
    transparent: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    hasShadow: false,
    focusable: true,
    show: false,
    webPreferences: browserWebPreferences(),
  });
  state.petMenuWindow = hardenWindow(win);
  menuSize = [width, height];
  menuPresenter = createControlPresenter(win, appFile("renderer", "pet-menu.html"));
  win.setAlwaysOnTop(true, "screen-saver");
  win.once("ready-to-show", () => {
    menuLoaded = true;
    if (menuPendingShow) showPetMenu(win);
  });
  win.on("blur", () => {
    if (!menuBlurArmed) return;
    closePetMenu();
  });
  win.on("closed", () => {
    if (state.petMenuWindow === win) state.petMenuWindow = null;
    menuLoaded = false;
    menuPendingShow = false;
    menuBlurArmed = false;
    clearTimeout(menuBlurTimer);
  });
  win.loadFile(appFile("renderer", "pet-menu.html"));
  return win;
}

function showPetMenu(win) {
  if (!menuPendingShow || win.isDestroyed()) return;
  menuBlurArmed = false;
  clearTimeout(menuBlurTimer);
  menuPresenter.request(() => {
    refreshPetMenu();
  }, reveal => {
    if (!menuPendingShow || state.petMenuWindow !== win) return;
    reveal();
    win.focus();
    menuBlurTimer = setTimeout(() => {
      menuBlurArmed = true;
    }, 120);
  });
}

function openPetMenu(pt, { source = "pet", bounds } = {}) {
  const point = Number.isFinite(pt?.x) && Number.isFinite(pt?.y)
    ? { x: Math.round(pt.x), y: Math.round(pt.y) } : screen.getCursorScreenPoint();
  const anchor = source === "tray" ? trayAnchor(point, bounds) : point;
  const display = screen.getDisplayNearestPoint(anchor), work = display.workArea;
  const { width, height } = petMenuSize(work);
  const { x, y, side, edge } = positionPetMenu({ point: anchor, work, width, height, source });
  const win = prewarmPetMenuWindow();
  if (menuSize[0] !== width || menuSize[1] !== height) {
    // On Windows a non-resizable menu can keep its prewarmed height with setSize().
    win.setBounds({ x, y, width, height });
    menuSize = [width, height];
  } else {
    win.setPosition(x, y);
  }
  menuPlacement = { side, edge };
  menuSource = source;
  menuOpenGeneration += 1;
  menuPendingShow = true;
  if (menuLoaded) showPetMenu(win);
}

// `userInitiated`: the person asked for this line (menu entry). Anything else is background:
// a failure there goes to the error log only, never above the pet.
// Poke-specific wake eligibility and cooldown live in behavior-wake.js, separate from modelAvailability.
async function runChatter(reason = "chatter", { userInitiated = false } = {}) {
  const { pack, settings } = chatterContext();
  if (!pack) return;
  const runtime = require("./pet-space-runtime").getActive();
  const quiet = userInitiated ? null : runtime?.quiet;
  if (quiet?.isActive()) return;
  const quietRevision = quiet?.revision();
  if (modelAvailability(settings) !== "ready") return;
  const version = agent.sessionVersion(pack.id);
  const dir = userData();
  const memoryVersion = settings.memoryEnabled ? memoryLib.memoryRevision(dir, pack.id) : null;
  const memoryIsCurrent = () => memoryVersion === null || memoryLib.memoryRevision(dir, pack.id) === memoryVersion;
  const settingsVersion = settingsWriteRevision();
  const presentation = require("./reply-service").capturePetPresentation();
  const canPresent = () => presentation?.isCurrent() === true;
  const pet = require("./pet-window");
  const shortReaction = reason === "poke" || reason === "food";
  const showFailure = userInitiated && !shortReaction;
  const logFailure = error => error?.name !== "AbortError" && require("../lib/error-log").report("chatter", error, { context: { reason } });
  const autonomy = require("./autonomy");
  const tree = shortReaction ? runtime?.tree : null;
  const poke = reason === "poke";
  if (poke && pendingPokes.has(pack.id)) { presentation?.release?.(); return; }
  const readOwner = roleId => {
    const body = require("./pet-life").getActive()?.snapshot();
    if (body) return body.roleId === roleId ? body : null;
    return shortReaction ? null : { roleId, surface: "chatter", generation: agent.sessionVersion(roleId), epoch: 0 };
  };
  const owner = readOwner(pack.id);
  if (!validOwner(owner)) { presentation?.release?.(); return; }
  const task = poke && !tree?.scriptsEnabled?.() && !runtime?.scriptSchedule?.ownsIdle()
    ? autonomy.beginUserTask("poke", require("node:crypto").randomUUID()) : null;
  const freshness = autonomy.getActiveController?.()?.gate?.eventFreshness ?? (chatterFreshness ??= createFreshness());
  const ticket = freshness.issue("event", owner);
  const cancellation = shortReaction ? new AbortController() : null;
  let dropped = false, timedOut = false, modelSettled = false, timer, receiptOwner;
  const ticketCurrent = current => {
    if (dropped || freshness.isCurrent(ticket, current)) return !dropped;
    dropped = true;
    require("./behavior-log").report("script_stale_dropped", { channel: ticket.channel, seq: ticket.seq });
    return false;
  };
  const isTurnCurrent = ({ forReceipt = false } = {}) => {
    // A model may ignore cancellation until after quiet mode has ended.
    if (quiet && (quiet.isActive() || quiet.revision() !== quietRevision)) return false;
    const context = chatterContext(), live = context.settings;
    const current = readOwner(context.pack?.id);
    // An acknowledged, turn-owned move may deliver its legacy tool receipt.
    // Publishing the reply and committing records still require the original body.
    return ticketCurrent(forReceipt && sameOwner(current, receiptOwner) ? undefined : current) &&
      agent.isSessionCurrent(pack.id, version) &&
      settingsWriteRevision() === settingsVersion &&
      memoryIsCurrent() &&
      isDeepStrictEqual(live.modelConnection, settings.modelConnection) &&
      ["deepseekEnabled", "deepseekApiKey", "deepseekBaseUrl", "deepseekModel", "memoryEnabled"].every(key => live[key] === settings[key]);
  };
  const fallback = () => { if (canPresent()) void tree?.fallbackReaction?.(reason); };
  if (poke) pendingPokes.add(pack.id);
  try {
    const ask = async () => {
      const memorySnapshot = settings.memoryEnabled ? await memoryLib.loadMemoryForChatter(dir, pack.id) : memoryLib.emptyMemory();
      if (!isTurnCurrent()) return;
      const recentHistory = settings.memoryEnabled
        ? await loadRecentChatterHistory(dir, pack.id, cancellation?.signal).catch(error => { logFailure(error); return []; })
        : agent.getHistory(pack.id).slice(-RECENT_MESSAGES);
      if (!isTurnCurrent()) return;
      return withPromptSnapshot(() => behaviorContext.runAgentTurn({
        pack,
        settings,
        memorySnapshot,
        recentHistory,
        currentRoleId: () => chatterContext().pack?.id,
        turnSource: reason,
        backgroundBehavior: true,
        turnOwner: { roleId: pack.id, sessionVersion: version, turnId: require("node:crypto").randomUUID(),
          sourceGeneration: null },
        signal: cancellation?.signal,
        isTurnCurrent,
        isReceiptCurrent: () => isTurnCurrent({ forReceipt: true }),
        onSpaceReceipt: to => {
          const current = readOwner(chatterContext().pack?.id);
          if (current?.roleId === owner.roleId && current.epoch === owner.epoch + 1 &&
              current.surface === (to === "desktop" ? "pet" : "wallpaper")) receiptOwner = current;
        },
        userText: promptConfig.loadText(reason === "food" ? "chat-food-task.md" :
          reason === "poke" ? "chat-poke-task.md" : "chat-chatter-task.md"),
        allowEmptyReply: shortReaction,
        userData: dir,
        ...chatterTurnExtras(),
        deferHistory: true,
        applyPlay: (action, line, move, meta) => {
          if (canPresent() && isTurnCurrent() && (action || move)) {
            return pet.sendPlay(action, null, move, { background: true, pausedScript: meta?.pausedScript, signal: meta?.signal,
              canProceed: () => canPresent() && isTurnCurrent() });
          }
        },
        applyMove: (dir, dist) => {
          if (canPresent() && isTurnCurrent()) return pet.movePet(dir, dist, { background: true, canProceed: () => canPresent() && isTurnCurrent() });
        },
      }));
    };
    const pending = ask();
    const res = cancellation ? await Promise.race([
      pending.finally(() => { if (timedOut) ticketCurrent(readOwner(chatterContext().pack?.id)); }),
      new Promise(resolve => {
        timer = setTimeout(() => {
          if (isTurnCurrent()) {
            timedOut = true;
            freshness.bump("event", pack.id);
            cancellation.abort();
          }
          resolve(undefined);
        }, EVENT_REPLY_MS);
      }),
    ]) : await pending;
    modelSettled = true;
    if (timedOut) { fallback(); return; }
    if (!isTurnCurrent() || !res || res.stale) return;
    if (res.error || res.source === "model-unavailable") {
      if (shortReaction) fallback();
      if (showFailure) require("./reply-service").reportFailure(res.error, { roleId: pack.id, presentation });
      return;
    }
    require("./reply-service").prepare(res, pack.id, version);
    if (res?.text) {
      const id = require("node:crypto").randomUUID();
      chatLog.appendChatRow(userData(), pack.id, "bot", res.text, { messageId: id, source: "chatter", display_status: "UNCERTAIN" });
      const target = require("./reply-service").selectedWindow();
      const proof = require("./chat-presentation").offer({ roleId: pack.id, version, messageId: id, window: target,
        presentation: target === state.chatWindow ? null : canPresent() ? require("./reply-service").capturePetPresentation() : presentation,
        onDisplayed: () => { if (memoryIsCurrent()) agent.pushHistory(pack.id, "assistant", res.text); } });
      if (proof && (target === state.chatWindow || canPresent())) target.webContents.send(target === state.chatWindow ? "chat-turn" : "chat-reply-display",
        target === state.chatWindow ? { user: "", reply: { ...res, expressionId: null, presentation: proof } }
          : { text: res.text, proof, choices: res.choices, tarotCard: res.tarotCard, dailyReading: res.dailyReading });
    }
    if (res.expressionId && canPresent()) {
      const expressions = require("./pet-expression");
      if (expressions.record(res, pack.id, { source: "chatter" })) expressions.notifyChat(res.expressionId);
    }
    if (!shortReaction && canPresent()) {
      const { noteFromReply, chatterNoteIfFresh } = require("../lib/user-errors");
      const note = chatterNoteIfFresh(noteFromReply(res));
      if (note) pet.floatText(note);
    }
  } catch (error) {
    if (shortReaction && !modelSettled && isTurnCurrent()) fallback();
    if (!showFailure) logFailure(error);
    else if (isTurnCurrent()) require("./reply-service").reportFailure(error, { roleId: pack.id, presentation });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (poke) pendingPokes.delete(pack.id);
    presentation?.release?.();
    if (task) autonomy.endUserTask(task);
  }
}

/** Foreground interactive busy: only focus/visible blocks autonomy. */
function bindInteractiveBusy(win, name) {
  if (!win || typeof win.on !== "function") return;
  const key = "focus:" + name;
  const set = (on) => {
    try { require("./autonomy").notifyBusy(key, Boolean(on)); } catch (_) {}
  };
  const refresh = () => {
    try {
      const interactive =
        !win.isDestroyed() &&
        win.isVisible() &&
        typeof win.isFocused === "function" &&
        win.isFocused();
      set(interactive);
    } catch (_) {
      set(false);
    }
  };
  win.on("focus", () => set(true));
  win.on("blur", () => set(false));
  win.on("hide", () => set(false));
  win.on("show", refresh);
  win.on("closed", () => set(false));
}

function defaultChatBounds() {
  const work = screen.getPrimaryDisplay().workArea;
  return { x: work.x + 48, y: work.y + 48, width: 360, height: 520 };
}

function openChatWindow() {
  const page = require("./workspace").openPage("chat");
  return page;
}

function revealPetChat({ history = false } = {}) {
  if (history) {
    openChatWindow();
    return;
  }
  const body = require("./pet-space-runtime").getActive()?.presentation();
  if (body?.endpoint === "wallpaper") require("./wallpaper").getActive()?.openInput();
  else require("./compose").openComposeWindow();
}

function openSettingsWindow() {
  const page = require("./workspace").openPage("settings");
  return page;
}

function openPromptHotEdit(fileName) {
  if (!hotEdit || paths.isPackaged()) return;
  let id = "";
  if (fileName != null && fileName !== "") {
    id = hotEdit.knownId(fileName);
    if (!id) return;
  }
  const existing = state.promptHotEditWindow;
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    if (id) existing.webContents.send("prompt-hot-edit-open", id);
    return;
  }
  state.promptHotEditWindow = createDialog({
    width: 860,
    height: 720,
    minWidth: 640,
    minHeight: 480,
    title: t("prompt_edit.window_title"),
  });
  const page = appFile("renderer", "prompt-hot-edit.html");
  if (id) state.promptHotEditWindow.loadFile(page, { query: { file: id } });
  else state.promptHotEditWindow.loadFile(page);
  state.promptHotEditWindow.on("closed", () => {
    state.promptHotEditWindow = null;
  });
}

function openCharacterManager() {
  return require("./workspace").openPage("characters");
}

function lastImportDirFile() {
  return path.join(userData(), "last-import-dir.txt");
}

function readLastImportDir() {
  try {
    const dir = fs.readFileSync(lastImportDirFile(), "utf8").trim();
    if (dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
  } catch (_) {}
  return "";
}

function clearLastImportDir() {
  try {
    fs.rmSync(lastImportDirFile(), { force: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    console.warn("clear import dir", err && err.code ? err.code : "failed");
    throw err;
  }
}

function rememberChosenImport(chosen) {
  writeLastImportDir(path.dirname(chosen));
}

function writeLastImportDir(dir) {
  if (!dir) return;
  try {
    fs.mkdirSync(userData(), { recursive: true });
    fs.writeFileSync(lastImportDirFile(), dir, "utf8");
  } catch (err) {
    console.warn("remember import dir", err && err.message ? err.message : err);
  }
}

function importOpenOptions(extra) {
  const opts = { ...extra };
  const start = readLastImportDir() || paths.bundledPacksDir();
  if (start) opts.defaultPath = start;
  return opts;
}

function importedPackMessage(pack) {
  const name = (pack && (pack.name || pack.persona?.displayName)) || t("import.unnamed_role");
  return t("import.switched", { name });
}

function importedPackNotSwitched() {
  return tOr("import.not_switched", undefined, "Character imported. Select it again from the system tray to switch.");
}

function finishImportedPack(pack) {
  const pet = require("./pet-window");
  try {
    require("./ipc").switchPack(pack.id);
  } catch (err) {
    reportSettingsSaveFailure(err, { float: false });
    require("./tray").rebuildTrayMenu();
    deliverPetFloat(importedPackNotSwitched(), {
      state,
      floatText: (label) => pet.floatText(label),
    });
    return;
  }
  dialog.showMessageBox({
    type: "info",
    message: importedPackMessage(pack),
  });
}

async function importPackDialog() {
  require("./fixed-role").assertEditable();
  const picked = await dialog.showOpenDialog(
    importOpenOptions({
      title: t("import.file_title"),
      properties: ["openFile"],
      filters: [
        { name: t("import.dpet_filter"), extensions: ["dpet"] },
        { name: t("import.all_files_filter"), extensions: ["*"] },
      ],
    })
  );
  if (picked.canceled || !picked.filePaths[0]) return;
  const chosen = picked.filePaths[0];
  rememberChosenImport(chosen);
  try {
    const jobs = require("../lib/dpet-prepare-async");
    jobs.installQuitGuard(require("electron").app);
    await jobs.withDpetImport(async () => {
      const preview = await previewDpetPackAsync(chosen, cacheDir());
      if (!preview) throw new Error(t("pack.import.unusable"));
      const managedName = importTargetName(importedDir(), preview.id, path.basename(chosen));
      // Older copies of this role move to the manual backup, so only the new one can load.
      const expectedSources = findInstalledPackSources(importedDir(), preview.id);
      return finishImportedPack(await importDpetAsync(chosen, importedDir(), cacheDir(),
        { managedName, expectedSources, expectedSha: preview.archiveSha256, beforeCommit() {
          // Another window may have installed this role while the archive was being checked.
          if (!isDeepStrictEqual(findInstalledPackSources(importedDir(), preview.id), expectedSources)) {
            throw new Error(t("pack.import.target_changed"));
          }
        } }));
    });
  } catch (err) {
    reportImportFailure(err);
  }
}

function folderImportContext(root, id) {
  const sources = findInstalledPackSources(root, id);
  const bundled = findInstalledPackSources(paths.bundledPacksDir(), id);
  const existing = sources.length || bundled.length;
  const { cards, hiddenPackIds } = require("../lib/character-cards").readStore(userData(), fs, { readOnly: true });
  const hidden = new Set(hiddenPackIds);
  const ownCard = cards.some(row => row.id === id);
  const boundIds = cards.filter(row => !hidden.has(row.id) && row.resourcePackId === id).map(row => row.id);
  if (existing && !ownCard && !hidden.has(id)) boundIds.push(id);
  return { sources, bundled, boundIds: boundIds.sort(), createsRole: !existing && !ownCard && !hidden.has(id) };
}

async function confirmFolderReplacement(host, pack, hasBindings, activate) {
  const { importPreviewDescription, packImportConfirmation, packUpdateOnlyConfirmation } = require("../lib/pack-kind");
  const detail = importPreviewDescription(pack, { activate }) + "\n" + t("pack.import.replace_detail");
  const options = hasBindings ? packUpdateOnlyConfirmation(detail) : packImportConfirmation(pack, detail);
  const answer = await (host ? dialog.showMessageBox(host, options) : dialog.showMessageBox(options));
  return answer.response === options.defaultId;
}

async function importPackFolder({ activate = true, parent = null, assertOwner = () => {} } = {}) {
  require("./fixed-role").assertEditable();
  const options = importOpenOptions({
      title: t("import.folder_title"),
      properties: ["openDirectory"],
    });
  const host = parent ? require("./workspace").nativeWindowFor(parent) : null;
  const picked = await (host ? dialog.showOpenDialog(host, options) : dialog.showOpenDialog(options));
  if (picked.canceled || !picked.filePaths[0]) return null;
  const chosen = picked.filePaths[0];
  try {
    assertOwner();
    const root = paths.importedPacksDir(userData());
    const { pack: preview, targetIdentity } = previewFolderImport(chosen, root);
    const before = folderImportContext(root, preview.id);
    if (targetIdentity !== null || before.sources.length || before.bundled.length) {
      if (!await confirmFolderReplacement(host, preview, before.boundIds.length > 0, activate)) return null;
      assertOwner();
      const after = folderImportContext(root, preview.id);
      if (!isDeepStrictEqual(before.sources, after.sources) || !isDeepStrictEqual(before.bundled, after.bundled)) {
        throw new Error(t("pack.import.target_changed"));
      }
      if (!isDeepStrictEqual(before.boundIds, after.boundIds)) throw new Error(t("pack.import.binding_changed"));
    }
    if (state.updatePreparing) throw new Error(t("errors.update_preparing"));
    const pack = importFolder(chosen, root, {
      expectedId: preview.id, expectedTargetIdentity: targetIdentity, expectedSources: before.sources,
    });
    rememberChosenImport(chosen);
    if (activate) finishImportedPack(pack);
    return activate ? pack : { ...pack, created: before.createsRole && targetIdentity === null };
  } catch (err) {
    if (!activate) throw err;
    reportImportFailure(err);
    return null;
  }
}

function reportImportFailure(error) {
  console.error("resource import failed", require("../lib/user-errors").safeErrorDetails(error));
  const title = tOr("import.error_title", undefined, "Import Failed");
  dialog.showErrorBox(title, require("../lib/operation-error").operationErrorMessage(error, "import"));
}

module.exports = {
  disposePetControls,
  closePetMenu,
  disposePetMenuWindow,
  menuActions,
  prewarmPetMenuWindow,
  openPetMenu,
  getPetMenu,
  refreshPetMenu,
  runPetMenuCommand,
  runChatter,
  finishImportedPack,
  get IMPORTED_PACK_NOT_SWITCHED() { return importedPackNotSwitched(); },
  openChatWindow,
  revealPetChat,
  openSettingsWindow,
  openPromptHotEdit,
  openCharacterManager,
  importPackDialog,
  importPackFolder,
  clearLastImportDir,
  rememberChosenImport,
  readLastImportDir,
};
