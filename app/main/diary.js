/**
 * Diary / autonomy main-process wiring (A4 integration surface).
 * UI files diary.html/css/js are owned by Codex — do not create them here.
 */
"use strict";

const { BrowserWindow, screen } = require("electron");
const { createDiaryRuntime } = require("../lib/diary-runtime");
const { hardenWindow } = require("./window-guard");
const { createDiaryWindow } = require("./diary-window");
const { appFile } = require("./state");
const { t } = require("../lib/i18n");

let runtime = null;
let diaryWindow = null;
let activeReader = null;
let integrationContext = null;

function getRuntime(userData) {
  if (!runtime) runtime = createDiaryRuntime(userData);
  return runtime;
}

function resetRuntimeForTests() {
  closeDiaryWindow();
  runtime = null;
  activeReader = null;
  diaryWindow = null;
  integrationContext = null;
}

function applySettings(settings) {
  if (!runtime) return null;
  return runtime.onSettings(settings);
}

function registerDiaryIpc(ipcMain, ctx) {
  const { userData, currentPack } = ctx;
  integrationContext = ctx;

  function ownReader(event) {
    if (!activeReader || !diaryWindow || diaryWindow.isDestroyed()) return false;
    const wc = diaryWindow.webContents;
    if (event?.sender !== wc || !wc.mainFrame || event.senderFrame !== wc.mainFrame) {
      throw new Error(t("diary.read_sender"));
    }
    if (!readerCurrent(activeReader)) {
      closeDiaryWindow();
      throw new Error(t("diary.reader_stale"));
    }
    return true;
  }

  ipcMain.handle("diary-bootstrap", (event) => {
    if (!ownReader(event)) {
      return { ok: false, error: "no-diary-window" };
    }
    return activeReader.bootstrap;
  });

  ipcMain.handle("diary-read-pages", (event, request) => {
    if (!ownReader(event)) {
      return { ok: false, error: "no-diary-window" };
    }
    if (!request || typeof request !== "object" || Array.isArray(request) ||
        Object.keys(request).length !== 1 || typeof request.cursor !== "string") {
      throw new Error(t("diary.page_request"));
    }
    const rt = getRuntime(userData());
    return rt.readPages(activeReader.readerId, request?.cursor);
  });

  // While the book is closed most of the window is transparent: the renderer hit-tests
  // the pointer and lets clicks outside the book reach the desktop.
  ipcMain.handle("diary-pass-through", (event, pass) => {
    const wc = diaryWindow && !diaryWindow.isDestroyed() ? diaryWindow.webContents : null;
    if (!wc || event?.sender !== wc || !wc.mainFrame || event.senderFrame !== wc.mainFrame) {
      throw new Error("diary pass-through sender invalid");
    }
    if (typeof pass !== "boolean") throw new Error("diary pass-through flag invalid");
    diaryWindow.setIgnoreMouseEvents(pass, { forward: true });
    return { ok: true };
  });

  ipcMain.handle("diary-close", (event) => {
    const wc = diaryWindow && !diaryWindow.isDestroyed() ? diaryWindow.webContents : null;
    if (wc && event?.sender === wc && wc.mainFrame && event.senderFrame === wc.mainFrame) {
      closeDiaryWindow();
      return { ok: true };
    }
    throw new Error(t("diary.close_sender"));
  });

  ctx.openDiaryFromTool = async function openDiaryFromTool(request = {}) {
    if (typeof request.canOpen !== "function" || !safeCanOpen(request)) {
      return { ok: false, reason: "canOpen-false" };
    }
    const pack = currentPack();
    if (!pack || pack.id !== request.roleId) return { ok: false, error: "no-pack" };
    closeDiaryWindow();
    const rt = getRuntime(userData());
    const roleStore = rt.storeFor(pack.id);
    if (roleStore.getIssuedId() == null) rt.upgradeLegacyIdentity(pack.id);
    const opened = rt.openReader({
      roleId: pack.id,
      roleName: pack.persona?.displayName || pack.name || t("diary.role_fallback"),
      senderId: "tool",
      date: request.date,
      entryId: request.entry_id,
    });
    const store = rt.storeFor(pack.id);
    const owner = Object.assign(opened, {
      roleId: pack.id, rt, closed: false, busyToken: null,
      issuedId: store.getIssuedId(), revokeRevision: store.getRevokeRevision(),
    });
    activeReader = owner;
    const autonomy = require("./autonomy");
    try {
      owner.busyToken = autonomy.beginUserTask("diaryReading", owner.readerId);
      if (!owner.busyToken) autonomy.notifyBusy("diaryReading", true);
      const shown = await new Promise((resolve, reject) => {
        owner.resolveOpen = resolve;
        owner.rejectOpen = reject;
        owner.openTimer = setTimeout(() => {
          owner.openError = new Error(t("diary.open_timeout"));
          if (activeReader === owner) closeDiaryWindow();
          resolve(false);
        }, 15_000);
        owner.openTimer.unref?.();
        const win = ensureDiaryWindow(request, owner);
        if (!win || win.isDestroyed()) return resolve(false);
        win.once("show", () => resolve(true));
      });
      clearTimeout(owner.openTimer);
      if (owner.openError) throw owner.openError;
      if (!shown || owner.closed || !readerCurrent(owner) || !safeCanOpen(request)) {
        if (activeReader === owner) closeDiaryWindow();
        return { ok: false, reason: "canOpen-false" };
      }
      return { ok: true, opened: true, empty: Boolean(opened.bootstrap.empty) };
    } catch (error) {
      clearTimeout(owner.openTimer);
      if (activeReader === owner) closeDiaryWindow();
      throw error;
    }
  };
}

function safeCanOpen(request) {
  try { return !request.signal?.aborted && request.canOpen() === true; }
  catch { return false; }
}

function readerCurrent(owner) {
  try {
    if (!owner || owner.closed || activeReader !== owner ||
        integrationContext?.currentPack()?.id !== owner.roleId) return false;
    const st = owner.rt.storeFor(owner.roleId).getState();
    return !st.readBlocked && owner.issuedId != null && st.issuedId === owner.issuedId &&
      st.revokeRevision === owner.revokeRevision;
  } catch { return false; }
}

function releaseReader(owner) {
  if (!owner || owner.closed) return;
  owner.closed = true;
  clearTimeout(owner.openTimer);
  owner.resolveOpen?.(false);
  try { owner.rt.closeReader(owner.readerId); }
  finally {
    const autonomy = require("./autonomy");
    if (owner.busyToken) autonomy.endUserTask(owner.busyToken);
    else if (activeReader === owner) autonomy.notifyBusy("diaryReading", false);
  }
}

function ensureDiaryWindow(request = {}, owner = activeReader) {
  if (!owner || typeof request.canOpen !== "function") return null;
  const win = createDiaryWindow({
    BrowserWindow, screen, hardenWindow,
    source: appFile("renderer", "diary.html"), preload: appFile("preload.js"),
    canShow: () => safeCanOpen(request) && readerCurrent(owner),
    title: t("diary.window_title", { role: owner.bootstrap?.role?.name || "" }),
    onClosed(closed) {
      releaseReader(owner);
      if (diaryWindow === closed) diaryWindow = null;
      if (activeReader === owner) activeReader = null;
      if (integrationContext?.state?.diaryWindow === closed) integrationContext.state.diaryWindow = null;
    },
    onError(error) { owner.openError = error; owner.rejectOpen?.(error); },
  });
  diaryWindow = win;
  if (integrationContext?.state) integrationContext.state.diaryWindow = win;
  if (request.signal && win) {
    const cancel = () => { if (activeReader === owner && !win.isVisible()) closeDiaryWindow(); };
    request.signal.addEventListener("abort", cancel, { once: true });
    win.once("closed", () => request.signal.removeEventListener("abort", cancel));
  }
  return win;
}

function closeDiaryWindow() {
  const owner = activeReader;
  const win = diaryWindow;
  releaseReader(owner);
  if (win && !win.isDestroyed()) win.close();
  if (integrationContext?.state?.diaryWindow === win) integrationContext.state.diaryWindow = null;
  if (activeReader === owner) activeReader = null;
  if (diaryWindow === win) diaryWindow = null;
}

function clearDiaryForPack(userDataPath, packId) {
  const rt = getRuntime(userDataPath);
  if (activeReader?.roleId === packId) closeDiaryWindow();
  return rt.clearRole(packId);
}

function releaseBlockedSourcesAfterChatClear(userDataPath, packId) {
  getRuntime(userDataPath).storeFor(packId).releaseBlockedSourcesAfterChatClear();
}

/**
 * Trusted-host source-ref revoke for one pack/role.
 * Closes that role's diary window when it is the active reader; other roles untouched.
 */
function revokeSourcesForPack(userDataPath, packId, refs) {
  const rt = getRuntime(userDataPath);
  const id = String(packId || "");
  if (activeReader && String(activeReader.roleId || (activeReader.bootstrap && activeReader.bootstrap.role && activeReader.bootstrap.role.id)) === id) {
    closeDiaryWindow();
  }
  return rt.revokeSources(id, refs);
}

function bumpWriterMemoryRev(userDataPath, roleId) {
  if (!userDataPath || !roleId) return null;
  const rt = getRuntime(userDataPath);
  if (typeof rt.bumpWriterMemoryRev === "function") return rt.bumpWriterMemoryRev(roleId);
  return null;
}

function bootstrapDevHooks(env = process.env, argv = process.argv) {
  const enabled = env.PET_DEV_HOOKS === "1" || (Array.isArray(argv) && argv.includes("--pet-dev-hooks"));
  return { devHooks: Boolean(enabled) };
}

module.exports = {
  openDiaryFromTool: request => {
    if (typeof integrationContext?.openDiaryFromTool !== "function") {
      return Promise.resolve({ ok: false, error: "host-not-ready" });
    }
    return integrationContext.openDiaryFromTool(request);
  },
  getRuntime,
  resetRuntimeForTests,
  applySettings,
  registerDiaryIpc,
  openDiaryWindow: ensureDiaryWindow,
  closeDiaryWindow,
  clearDiaryForPack,
  releaseBlockedSourcesAfterChatClear,
  revokeSourcesForPack,
  bumpWriterMemoryRev,
  bootstrapDevHooks,
};
