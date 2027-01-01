"use strict";
const { EventEmitter } = require("node:events");
const { BrowserWindow, WebContentsView, screen, app } = require("electron");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const { t } = require("../lib/i18n");
const { windowTitle } = require("../lib/brand");
const { product, isMochi } = require("../lib/independent");
const taskbarWindow = require("./taskbar-window");
const { state, appFile, currentPack, loadSettings, saveSettings } = require("./state");
const { modelAvailability } = require("../lib/model-availability");
const { SettingsError, statusText } = require("../lib/user-errors");
const { workspaceWindowSize, workspacePageBounds } = require("../lib/workspace-layout");
const agent = require("../lib/agent");
const WORKSPACE_BACKGROUND = product && isMochi(product) ? require("../lib/mochi-shell.json") : "#EFECE6";
const modelStateKeys = {
  disabled: "workspace.model_disabled", "unreadable-key": "workspace.model_unreadable", "missing-key": "workspace.model_missing",
  "incomplete-connection": "workspace.model_incomplete", ready: "workspace.model_ready",
};
const { WORKSPACE_PAGES: PAGES } = require("../lib/workspace-pages");
const registry = new Map();
const EDITORS = new Set(["characters", "habits", "models", "settings"]);
let windowStatus;
let activePage = "chat";
let locationSequence = 0;
let pendingDraft = null;
let draftSequence = 0;
let flushPending = null;
let closeApproved = false;
let quitApproved = false;
let quitWaiting = false;
let quitBound = false;
function releaseEditors() {
  for (const page of registry.values()) if (!page.isDestroyed()) page.webContents.send("workspace-flush-release");
}
function finishFlush(error) {
  const pending = flushPending; if (!pending) return;
  flushPending = null; clearTimeout(pending.timer);
  if (error) { releaseEditors(); pending.reject(error); } else pending.resolve();
}
function finishEditor(contents, error) {
  const pending = flushPending;
  if (!pending?.remaining.delete(contents)) return;
  if (error && !pending.error) pending.error = error;
  if (!pending.remaining.size) finishFlush(pending.error);
}
function flushEditors() {
  if (flushPending) return flushPending.promise;
  const pages = [...registry.values()].filter(page => EDITORS.has(page.key) && !page.isDestroyed() && !page.webContents.isLoading());
  if (!pages.length) return Promise.resolve();
  const id = require("node:crypto").randomUUID();
  const pending = { id, remaining: new Set(pages.map(page => page.webContents)) };
  pending.promise = new Promise((resolve, reject) => { pending.resolve = resolve; pending.reject = reject; });
  pending.timer = setTimeout(() => finishFlush(pending.error || Object.assign(new SettingsError("errors.workspace.save_timeout"),
    { pageKey: registry.get([...pending.remaining][0])?.key })), 3000);
  flushPending = pending;
  for (const page of pages) page.webContents.send("workspace-flush-request", { id });
  return pending.promise;
}
function flushResult(event, result) {
  if (!flushPending || result?.id !== flushPending.id || !flushPending.remaining.has(event?.sender) || event.senderFrame !== event.sender.mainFrame) return { ok: false };
  if (result.ok !== true) {
    const page = registry.get(event.sender);
    const error = new SettingsError(result.reason === "unsaved-model" && page?.key === "models"
      ? "errors.workspace.model_unsaved"
      : "errors.workspace.save_failed");
    error.pageKey = page?.key;
    finishEditor(event.sender, error);
    return { ok: false };
  }
  finishEditor(event.sender);
  return { ok: true };
}
function closeAnyway(error) {
  console.warn("workspace: closing although an editor did not save:", error?.key || error?.message || error);
}
function readWindowStatus(settings = loadSettings()) {
  const pack = currentPack();
  const availability = modelAvailability(settings);
  windowStatus = { railPreference: settings.workspaceRailCollapsed === true,
    ...(product ? { independent: product } : {}),
    modelConfigured: availability === "ready",
    modelStateKey: modelStateKeys[availability],
    modelName: settings.deepseekModel || "", currentRole: pack ? { id: pack.id, name: pack.name } : null,
    settings: { petDisplayEnabled: !settings.hidden, wallpaperEnabled: settings.wallpaperEnabled, autonomyEnabled: settings.autonomyEnabled } };
}
function snapshot() {
  if (!windowStatus) readWindowStatus();
  return { ...windowStatus, activePage, railCollapsed: windowStatus.railPreference };
}
function publish(extra = {}) {
  const host = state.workspaceWindow;
  if (host && !host.isDestroyed()) host.webContents.send("workspace-state", { ...snapshot(), ...extra });
}
function notify(extra = {}) {
  const host = state.workspaceWindow;
  if (!host || host.isDestroyed()) return;
  readWindowStatus();
  publish(extra);
}
function nativeWindowFor(value) {
  if (!value) return null;
  if (value.nativeWindow) return value.nativeWindow;
  const page = registry.get(value.webContents || value);
  return page ? page.nativeWindow : (value.webContents ? value : require("electron").BrowserWindow.fromWebContents(value));
}
function isWorkspaceContents(contents) {
  return registry.has(contents) || Boolean(state.workspaceWindow && !state.workspaceWindow.isDestroyed() && state.workspaceWindow.webContents === contents);
}
function pageForContents(contents) { return registry.get(contents) || null; }
// Pages live in views, not windows, so a broadcast to every window misses them.
function sendToPages(channel, payload) {
  for (const page of registry.values()) if (!page.isDestroyed()) page.webContents.send(channel, payload);
}
function workspaceBackground() {
  return require("./appearance").background(WORKSPACE_BACKGROUND);
}

function refreshAppearance(payload) {
  const host = state.workspaceWindow;
  const color = workspaceBackground();
  if (host && !host.isDestroyed()) host.setBackgroundColor(color);
  for (const page of registry.values()) if (!page.isDestroyed()) page.view.setBackgroundColor(color);
  sendToPages("appearance-changed", payload);
}

function layout() {
  const host = state.workspaceWindow;
  if (!host || host.isDestroyed()) return;
  const [width, height] = host.getContentSize();
  // Windows can report a zero client area while minimized. Keep the last usable bounds.
  if (width <= 0 || height <= 0) return;
  const bounds = workspacePageBounds(width, height, snapshot());
  for (const page of registry.values()) {
    if (page.key !== activePage) continue;
    const old = page.view.getBounds();
    if (Object.keys(bounds).some(key => bounds[key] !== old[key])) page.view.setBounds(bounds);
  }
}
function createHost() {
  const work = screen.getPrimaryDisplay().workArea;
  const host = hardenWindow(taskbarWindow.create(BrowserWindow, { ...workspaceWindowSize(work),
    frame: false, show: false, backgroundColor: workspaceBackground(), title: windowTitle(t("workspace.window_title")),
    autoHideMenuBar: true, webPreferences: browserWebPreferences() }));
  state.workspaceWindow = host;
  readWindowStatus();
  closeApproved = false;
  let closeWaiting = false;
  host.on("close", event => {
    if (closeApproved || state.updatePreparing || ![...registry.values()].some(page => EDITORS.has(page.key) && !page.isDestroyed() && !page.webContents.isLoading())) return;
    event.preventDefault();
    // Closing is the user's command (rule 80): save what can be saved, then close anyway.
    if (closeWaiting) return;
    closeWaiting = true;
    flushEditors().catch(closeAnyway).then(() => { closeApproved = true; if (!host.isDestroyed()) host.close(); });
  });
  if (!quitBound && app?.on) {
    quitBound = true;
    app.on("before-quit", event => {
      if (event.defaultPrevented || quitApproved || state.updatePreparing || !state.workspaceWindow || state.workspaceWindow.isDestroyed()) return;
      event.preventDefault();
      if (quitWaiting) return;
      quitWaiting = true;
      flushEditors().catch(closeAnyway).then(() => { closeApproved = true; quitApproved = true; app.quit(); });
    });
  }
  host.loadFile(appFile("renderer", "workspace.html"));
  host.on("resize", layout);
  host.on("restore", layout);
  for (const event of ["show", "hide", "focus", "blur", "moved", "resized"]) {
    host.on(event, () => {
      for (const page of registry.values()) if (page.key === activePage || ["hide", "blur", "moved", "resized"].includes(event)) page.emit(event);
    });
  }
  host.on("closed", () => {
    for (const page of [...registry.values()]) {
      releasePage(page);
      if (!page.webContents.isDestroyed()) page.webContents.close({ waitForBeforeUnload: false });
    }
    finishDraft(false);
    state.workspaceWindow = null;
    windowStatus = null;
  });
  return host;
}
function releasePage(page) {
  if (page.released) return;
  page.released = true;
  if (pendingDraft?.page === page) finishDraft(false);
  if (flushPending?.remaining.has(page.webContents)) {
    finishEditor(page.webContents, Object.assign(new SettingsError("errors.workspace.editor_closed"), { pageKey: page.key }));
  }
  registry.delete(page.webContents);
  if (state[PAGES[page.key]] === page) state[PAGES[page.key]] = null;
  page.emit("closed");
}
function createPage(key, host) {
  const view = new WebContentsView({ webPreferences: browserWebPreferences() });
  view.setBackgroundColor(workspaceBackground());
  const page = new EventEmitter();
  Object.assign(page, { key, view, webContents: view.webContents, nativeWindow: host,
    isDestroyed: () => host.isDestroyed() || view.webContents.isDestroyed(),
    isVisible: () => !host.isDestroyed() && host.isVisible() && activePage === key,
    isFocused: () => !host.isDestroyed() && host.isFocused() && activePage === key,
    isMinimized: () => host.isMinimized(), restore: () => host.restore(),
    show: () => openPage(key), focus: () => { openPage(key); view.webContents.focus(); },
    getBounds: () => host.getBounds(), close: () => host.close(),
  });
  hardenWindow(page);
  const busy = on => { try { require("./autonomy").notifyBusy("focus:workspace:" + key, on); } catch (_) {} };
  const draftFlag = key === "chat" ? "chat-draft" : "workspace-editor:" + key;
  const releaseDraft = () => require("./autonomy").notifyBusy(draftFlag, false);
  view.webContents.on("destroyed", releaseDraft);
  view.webContents.on("render-process-gone", releaseDraft);
  const refreshBusy = () => busy(page.isVisible() && page.isFocused());
  page.on("show", refreshBusy); page.on("focus", refreshBusy);
  page.on("hide", () => {
    busy(false);
    if (!page.isDestroyed() && !page.webContents.isLoading()) page.webContents.send("workspace-page-hidden");
  });
  page.on("blur", () => busy(false)); page.on("closed", () => busy(false));
  view.webContents.on("destroyed", () => releasePage(page));
  view.webContents.on("render-process-gone", () => {
    if (pendingDraft?.page === page) finishDraft(false);
    if (flushPending?.remaining.has(page.webContents)) {
      finishEditor(page.webContents, Object.assign(new SettingsError("errors.workspace.editor_crashed"), { pageKey: key }));
    }
  });
  registry.set(view.webContents, page);
  state[PAGES[key]] = page;
  host.contentView.addChildView(view);
  view.webContents.on("did-finish-load", () => { notify(); deliverDraft(page); });
  view.webContents.loadFile(appFile("renderer", key + ".html"), { query: { workspace: "1" } });
  return page;
}
function openPage(key, field) {
  if (!Object.hasOwn(PAGES, key)) throw new Error(t("workspace.page_missing"));
  const host = state.workspaceWindow && !state.workspaceWindow.isDestroyed() ? state.workspaceWindow : createHost();
  const previous = state[PAGES[activePage]];
  const changed = activePage !== key;
  if (changed && previous) { previous.emit("blur"); previous.emit("hide"); }
  activePage = key;
  const page = state[PAGES[key]] && !state[PAGES[key]].isDestroyed() ? state[PAGES[key]] : createPage(key, host);
  for (const item of registry.values()) item.view.setVisible(item === page);
  if (host.isMinimized()) host.restore();
  layout();
  host.show(); host.focus(); page.webContents.focus();
  page.emit("show"); page.emit("focus");
  const sequence = ++locationSequence;
  if (field) {
    const locate = () => {
      if (sequence === locationSequence && activePage === key && !page.isDestroyed()) page.webContents.send("workspace-locate", field);
    };
    if (page.webContents.isLoading()) page.webContents.once("did-finish-load", locate);
    else locate();
  }
  notify();
  return page;
}
function currentDraftOwner(owner) {
  return Boolean(owner?.roleId && currentPack()?.id === owner.roleId && agent.isSessionCurrent(owner.roleId, owner.version));
}
function finishDraft(ok) {
  if (!pendingDraft) return;
  const { timer, resolve } = pendingDraft;
  pendingDraft = null;
  clearTimeout(timer);
  resolve(ok ? { ok: true } : { ok: false, error: t("workspace.draft_retained") });
}
function deliverDraft(page) {
  const draft = pendingDraft;
  if (!draft || draft.page !== page || draft.sent || page.isDestroyed()) return;
  if (!currentDraftOwner(draft.payload.owner) || !draft.sourceCurrent()) { finishDraft(false); return; }
  draft.sent = true;
  page.webContents.send("chat-draft", draft.payload);
}
function transferDraft(request, sourceCurrent = () => true) {
  if (!request || typeof request.text !== "string") return { ok: false, error: t("workspace.draft_invalid") };
  if (!request.text.trim()) { openPage("chat"); return { ok: true }; }
  if (!currentDraftOwner(request.owner)) return { ok: false, error: t("chat.draft.changed") };
  if (pendingDraft) return { ok: false, error: t("workspace.draft_pending") };
  const page = openPage("chat");
  return new Promise(resolve => {
    const payload = { text: request.text, owner: request.owner, transferId: ++draftSequence };
    const timer = setTimeout(() => finishDraft(false), 5000);
    pendingDraft = { page, payload, sourceCurrent, resolve, timer, sent: false };
    if (!page.webContents.isLoading()) deliverDraft(page);
  });
}
function setRailCollapsed(value) {
  if (typeof value !== "boolean") throw new Error(t("workspace.rail_invalid"));
  readWindowStatus(saveSettings({ workspaceRailCollapsed: value }));
  layout();
  publish();
  return snapshot();
}
function receivedDraft(event, id) {
  const draft = pendingDraft;
  return draft?.sent && event.sender === draft.page.webContents && event.sender.mainFrame &&
    event.senderFrame === event.sender.mainFrame && id === draft.payload.transferId ? draft : null;
}
function approveDraft(event, id) {
  const draft = receivedDraft(event, id);
  if (!draft || draft.approved) return { ok: false };
  draft.approved = currentDraftOwner(draft.payload.owner) && draft.sourceCurrent();
  if (!draft.approved) finishDraft(false);
  return { ok: draft.approved };
}
function completeDraft(event, id, applied) {
  if (receivedDraft(event, id)?.approved && typeof applied === "boolean") finishDraft(applied);
}
module.exports = { WORKSPACE_BACKGROUND, refreshAppearance, flushEditors, flushResult, releaseEditors, setRailCollapsed, openPage, snapshot, notify, nativeWindowFor, isWorkspaceContents, pageForContents, sendToPages, transferDraft, approveDraft, completeDraft };
