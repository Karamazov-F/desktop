"use strict";
const { BrowserWindow, screen } = require("electron");
const { state, appFile, loadSettings } = require("./state");
const { composePlacement, petDisplay, placementKeepingClear } = require("../lib/compose-placement");
const { movePetNative } = require("../lib/pet-native-position");
const { browserWebPreferences, hardenWindow } = require("./window-guard");
const art = require("../renderer/tarot-art-view");
const { t } = require("../lib/i18n");
const { DAILY_CARD_SIZE, dailyCardSize } = require("../lib/tarot-layout");
const { getCardNameLabel } = require("../lib/tarot-deck");
const { features } = require("../lib/feature-registry");
let currentCard = null, lastPetBounds = null, boundsHost = null, sawEnvelope = false, placed = null, sent = "";
let lastLayout = null;
let revision = 0, contentHeight = DAILY_CARD_SIZE.height, size = [], follow = null, ready = null;
const live = win => win && !win.isDestroyed();
function unavailable() {
  if (!features.tarot.available()) return "unavailable";
  if (state.hiddenByFullscreen) return "fullscreen";
  const runtime = require("./pet-space-runtime").getActive();
  if (runtime) return require("./reply-service").petPresentation() ? null : "pet-hidden";
  const host = live(state.petWindow) ? state.petWindow : state.stageWindow;
  if (!live(host) || !host.isVisible()) return "pet-hidden";
  if (!desktopPetBounds()) return "no-pet-bounds";
  return null;
}
// The card is attached UI (docs/specs/pet-attached-ui.md): it anchors on the
// pet's stable envelope, never on the current frame's mask, so a pet that only
// changes frames leaves it still. The stage reports that envelope as the fixed
// canvas layout compose follows; the wallpaper sends it as the pose's dock
// envelope the input dock follows. The per-frame box serves only until the
// first envelope arrives; while the stage has the pet on screen but its layout
// is missing or stale (a pack or work area changing), the last envelope holds.
function desktopPetBounds() {
  const stage = !live(state.petWindow) && live(state.stageWindow);
  const layout = stage ? state.stagePetLayout : null;
  if (layout?.rect && (!layout.isCurrent || layout.isCurrent())) return (lastLayout = { ...layout.rect }, { ...lastLayout });
  const visual = require("./pet-window").getPetVisualBounds();
  return visual && stage && lastLayout ? { ...lastLayout } : visual;
}
function wallpaperPetBounds() {
  if (boundsHost !== state.wallpaperWindow) {
    boundsHost = state.wallpaperWindow; lastPetBounds = null; sawEnvelope = false;
  }
  const controller = require("./wallpaper").getActive(), display = controller?.getDisplay(), scene = controller?.sceneSize();
  const pose = state.wallpaperPose, work = display?.bounds;
  if (pose?.dockBounds) sawEnvelope = true;
  // Entering or leaving the wallpaper sends no envelope: keep the last one, not its frames.
  const bounds = pose?.dockBounds || (sawEnvelope ? null : pose?.bounds);
  if (work && scene?.width > 0 && scene?.height > 0 && bounds) {
    const scale = Math.min(work.width / scene.width, work.height / scene.height);
    lastPetBounds = { x: work.x + (work.width - scene.width * scale) / 2 + bounds[0] * scale,
      y: work.y + (work.height - scene.height * scale) / 2 + bounds[1] * scale,
      width: (bounds[2] - bounds[0]) * scale, height: (bounds[3] - bounds[1]) * scale };
  }
  if (lastPetBounds) return lastPetBounds;
  return display ? { x: display.workArea.x + display.workArea.width - 1,
    y: display.workArea.y + display.workArea.height / 2, width: 1, height: 1 } : null;
}
// The card keeps clear of where the input box would open (its expanded size,
// on the side it prefers), whether or not it is open now: the hover pill and
// the input box come and go over the pet, and the card must not jump each
// time. Near a screen edge it goes beyond that place rather than onto the
// pet's head, where its line of speech shows. Only an open input box that
// grows past that place moves it.
// Once placed, the card follows the envelope at a constant offset. It is placed
// again only when the envelope's size, the screen or the card's size changes,
// or when the moved card would leave the screen or cover more of the pet, the
// input box's place or an open input box than it did when placed: an input box
// that opens beside the card or closes leaves it where it is, one that grows
// onto it, or a place that changes sides as the pet crosses the screen, moves it.
const overlapArea = (box, others) => others.reduce((sum, o) => sum +
  Math.max(0, Math.min(box.x + box.width, o.x + o.width) - Math.max(box.x, o.x)) *
  Math.max(0, Math.min(box.y + box.height, o.y + o.height) - Math.max(box.y, o.y)), 0);
function cardBounds(composeBounds) {
  const wallpaper = require("./pet-space-runtime").getActive()?.presentation()?.endpoint === "wallpaper";
  const pet = wallpaper ? wallpaperPetBounds() : desktopPetBounds();
  if (!pet) return null;
  const compose = wallpaper ? state.wallpaperInputWindow : state.composeWindow;
  const composeMod = require("./compose");
  const composeOpen = live(compose) && (typeof composeMod.isComposePresented === "function"
    ? composeMod.isComposePresented(compose)
    : compose.isVisible());
  const open = wallpaper ? (state.wallpaperInputBounds ? [state.wallpaperInputBounds] : [])
    : composeOpen ? [composeBounds || compose.getBounds()] : [];
  const display = petDisplay(pet, screen), work = display.workArea;
  const size = dailyCardSize(work, contentHeight);
  // The wallpaper's foot points are fractional, so its envelope's size wobbles in
  // the last float digits as the pet walks: whole pixels decide a new placement.
  const key = JSON.stringify([wallpaper, Math.round(pet.width), Math.round(pet.height), size, work, display.id, display.scaleFactor]);
  const reserved = composePlacement(pet, work, composeMod.COMPOSE_SIZE);
  const keepClear = [pet, reserved, ...open];
  if (placed?.key === key) {
    const box = { ...placed.box, x: Math.round(placed.box.x + pet.x - placed.pet.x),
      y: Math.round(placed.box.y + pet.y - placed.pet.y) };
    if (box.x >= work.x + 6 && box.y >= work.y + 6 && box.x + box.width <= work.x + work.width - 6 &&
        box.y + box.height <= work.y + work.height - 6 && overlapArea(box, keepClear) <= placed.overlap + 1e-6) {
      return { ...box, display };
    }
  }
  const box = placementKeepingClear(pet, work, size, reserved, open);
  placed = { key, pet: { ...pet }, box, overlap: overlapArea(box, keepClear) };
  return { ...box, display };
}
function positionDailyCard({ move = movePetNative, composeBounds } = {}) {
  const win = state.dailyCardWindow;
  if (!live(win) || !win.dailyReady) return;
  if (unavailable()) { if (win.isVisible()) win.hide(); sent = ""; return; }
  const box = cardBounds(composeBounds);
  if (!box) return;
  if (size[0] !== box.width || size[1] !== box.height) {
    win.setContentSize(box.width, box.height); size = [box.width, box.height];
  }
  // The wallpaper reports a pose every frame; an unmoved card needs no native call.
  const at = JSON.stringify([box.x, box.y, box.width, box.height, box.display?.id]);
  if (at !== sent || !win.isVisible()) { move(win, box.x, box.y, screen, box.display); sent = at; }
  if (win.dailyReady && !win.isVisible()) {
    win.showInactive();
    if (currentCard?.published) publishCard(win, currentCard, true);
  }
}
function scheduleDailyCard() {
  const win = state.dailyCardWindow;
  if (!live(win)) return;
  win.bindDailyHosts?.();
  // Revoke before coalescing follow: a full hide/restore can finish in this turn.
  if (unavailable() && win.isVisible()) win.hide();
  if (follow !== null) return;
  follow = setImmediate(() => { follow = null; positionDailyCard(); });
}
function followVisibleDailyCard(options) {
  const win = state.dailyCardWindow;
  if (!live(win) || !win.isVisible()) return;
  clearImmediate(follow);
  follow = null;
  positionDailyCard(options);
}
function closeDailyCard() {
  currentCard = null; lastPetBounds = null; sawEnvelope = false; placed = null; sent = ""; lastLayout = null; revision++;
  clearImmediate(follow); follow = null;
  const win = state.dailyCardWindow;
  state.dailyCardWindow = null; ready = null;
  if (live(win)) win.close();
}
function owns(event) {
  const win = state.dailyCardWindow;
  return live(win) && event?.sender === win.webContents && event.sender.mainFrame &&
    event.senderFrame === event.sender.mainFrame;
}
function onClose(event, ...args) {
  if (!owns(event)) return { ok: false, reason: "sender" };
  if (args.length) return { ok: false, reason: "arguments" };
  closeDailyCard(); return { ok: true };
}
function onSize(event, payload) {
  if (!owns(event)) return { ok: false, reason: "sender" };
  if (!payload || payload.revision !== revision || !Number.isInteger(payload.height) ||
      payload.height < 1 || payload.height > 100000) return { ok: false, reason: "size" };
  contentHeight = payload.height;
  scheduleDailyCard(); return { ok: true };
}
function createWindow(onFailed) {
  const win = new BrowserWindow({ ...DAILY_CARD_SIZE, title: t("tarot.daily.window_title"),
    frame: false, transparent: true, hasShadow: false, skipTaskbar: true, alwaysOnTop: true,
    resizable: false, minimizable: false, maximizable: false, show: false,
    webPreferences: browserWebPreferences() });
  state.dailyCardWindow = win; size = [DAILY_CARD_SIZE.width, DAILY_CARD_SIZE.height]; placed = null; sent = "";
  win.dailyFailure = onFailed;
  // Daily card renders no voice UI; rendererRecovery:false also skips voice.cancelForSurface in window-guard.
  hardenWindow(win, { rendererRecovery: false });
  win.setAlwaysOnTop(loadSettings().alwaysOnTop !== false, "screen-saver");
  let hosts = [];
  const liveHosts = () => [state.petWindow, state.stageWindow, state.wallpaperWindow, state.wallpaperInputWindow].filter(live);
  const onHostClosed = () => {
    if (state.dailyCardWindow !== win) return;
    if (!liveHosts().length) { closeDailyCard(); return; }
    scheduleDailyCard();
  };
  const detachHosts = () => {
    for (const host of hosts) {
      host.removeListener("hide", scheduleDailyCard);
      host.removeListener("show", scheduleDailyCard);
      host.removeListener("closed", onHostClosed);
    }
  };
  win.bindDailyHosts = () => {
    const next = liveHosts();
    if (hosts.length === next.length && hosts.every((host, i) => host === next[i])) return;
    detachHosts();
    hosts = next;
    for (const host of hosts) {
      host.on("hide", scheduleDailyCard);
      host.on("show", scheduleDailyCard);
      host.on("closed", onHostClosed);
    }
  };
  win.bindDailyHosts();
  win.webContents.on("render-process-gone", (_event, details) => {
    if (details?.reason === "clean-exit") return;
    if (state.dailyCardWindow === win) {
      win.dailyFailure?.("renderer-gone");
      closeDailyCard();
    }
  });
  win.on("closed", () => {
    detachHosts();
    if (state.dailyCardWindow !== win) return;
    state.dailyCardWindow = null; ready = null; revision++;
    clearImmediate(follow); follow = null;
  });
  // Loading can fail or the user can close while loading. Neither may leave
  // the caller waiting indefinitely or allow a late result to reopen a card.
  ready = new Promise((resolve, reject) => {
    const finish = error => { clearTimeout(timer); win.removeListener("closed", closed);
      win.removeListener("ready-to-show", loaded); error ? reject(error) : resolve(); };
    const closed = () => finish(new Error("window-closed"));
    const loaded = () => { win.dailyReady = true; finish(); };
    const timer = setTimeout(() => finish(new Error("load-timeout")), 10000);
    win.once("closed", closed); win.once("ready-to-show", loaded);
    Promise.resolve(win.loadFile(appFile("renderer", "daily-card.html"))).catch(finish);
  });
  return win;
}
function publishCard(win, item, resume = false) {
  if (currentCard !== item || !live(win) || !win.isVisible()) return false;
  const receipt = item.payload.receipt;
  // A resumed card replaces only its own previous display attempt.
  require("./chat-presentation").cancel(item.proof);
  const presentation = require("./reply-service").capturePetPresentation();
  const proof = receipt && !item.delivered ? require("./chat-presentation").offer({ ...receipt,
    presentation, window: win, onDisplayed() {
      if (currentCard !== item || item.delivered) return;
      item.delivered = true; receipt.onDisplayed?.();
    } }) : null;
  if (!proof) presentation?.release?.();
  if (receipt && !item.delivered && !proof) return false;
  const { card, title, text } = item.payload;
  win.webContents.send("daily-card", { card: { ...card, nameLabel: getCardNameLabel(card.id) },
    title, text, proof, revision: item.revision, resume });
  item.proof = proof; item.published = true; return true;
}
async function showDailyCard(payload) {
  const { card, title, text, receipt } = payload || {};
  if (!card || !Object.hasOwn(art, card.id) || typeof card.name !== "string" || !card.name.trim() ||
      card.name.length > 200 || typeof card.reversed !== "boolean" || typeof title !== "string" ||
      title.length > 1000 || typeof text !== "string" || !text.trim() || text.length > 100000 ||
      (receipt && (typeof receipt.roleId !== "string" || !receipt.roleId || !Number.isInteger(receipt.version) ||
        typeof receipt.messageId !== "string" || !receipt.messageId ||
        (receipt.onDisplayed !== undefined && typeof receipt.onDisplayed !== "function") ||
        (receipt.isCurrent !== undefined && typeof receipt.isCurrent !== "function") ||
        (receipt.onFailed !== undefined && typeof receipt.onFailed !== "function")))) {
    return { shown: false, reason: "invalid-content" };
  }
  const reason = unavailable();
  if (reason) return { shown: false, reason };
  const request = ++revision;
  const item = { payload, revision: request, delivered: false, published: false };
  currentCard = item;
  let win;
  try {
    win = live(state.dailyCardWindow) ? state.dailyCardWindow : createWindow(receipt?.onFailed);
    win.dailyFailure = receipt?.onFailed;
    win.bindDailyHosts();
    await ready;
    if (request !== revision || !live(win)) return { shown: false, reason: "superseded-or-closed" };
    if (receipt?.isCurrent && !receipt.isCurrent()) {
      closeDailyCard(); return { shown: false, reason: "stale-turn" };
    }
    const reason = unavailable();
    if (reason) { closeDailyCard(); return { shown: false, reason }; }
    positionDailyCard();
    if (!win.isVisible()) { closeDailyCard(); return { shown: false, reason: "not-visible" }; }
    if (!publishCard(win, item)) { closeDailyCard(); return { shown: false, reason: "receipt-rejected" }; }
    return { shown: true };
  } catch (_) {
    if (request === revision) {
      receipt?.onFailed?.("window-failed");
      closeDailyCard();
    }
    return { shown: false, reason: "window-failed" };
  }
}
function resetStageLayout() {
  lastLayout = null;
  placed = null;
}
module.exports = { showDailyCard, closeDailyCard, scheduleDailyCard, followVisibleDailyCard, resetStageLayout, onClose, onSize };
