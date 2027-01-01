"use strict";

// Inert until start() is explicitly called by the future PR2b composition root.
// Inject getWindow/page, synchronous revoke (input, voice, action intents), and
// ready(token) for each host. No pack broadcast or draft reset belongs here.
// Presentation's separate life adapter remains {relocate(event):
// {confirmedSleeping}, paintedAwake({token, space, wakeOnPaint})}; ready is not paint.
let active = null;
// Epoch alone cannot distinguish a late ACK from a retry in that same epoch.
// Keep IDs unique across runtime restart even if the owning page stays alive.
let clearSerial = 0;
function normalizePageURL(value) {
  try { const url = new URL(value); url.search = ""; url.hash = ""; return url.protocol === "file:" ? url.href : null; }
  catch { return null; }
}
function createPetSurfaces({ space, desktop, wallpaper, timers = globalThis, now = Date.now, timeoutMs = 2000 }) {
  let stopped = false, travelLease = null;
  const limits = new WeakMap(), rows = [];
  const live = win => win && !win.isDestroyed() && !win.webContents.isDestroyed?.();
  function surface(definition, endpoint) {
    const page = normalizePageURL(definition.page);
    let pending = null, cleared = null, prepared = null, background = null;
    let roleWindow = null, propsClear = null, allowProps = false;
    const row = { definition, page, cancel: reason => pending?.finish(reason), pending: () => pending };
    rows.push(row);
    const leased = win => win && travelLease?.windows.get(endpoint)?.win === win ? travelLease.id : undefined;
    function hide() {
      row.cancel("superseded"); prepared = null; cleared = null; background = null;
      roleWindow = null; propsClear = null; allowProps = false;
      const win = definition.getWindow();
      try { if (live(win)) win.hide(); } finally { definition.revoke?.(); }
    }
    function canShowProps(win) {
      return allowProps && definition.hasProps?.() && definition.isReady?.() !== false && live(win);
    }
    function propsAreClear(win) {
      return propsClear?.win === win && propsClear.frame === win.webContents.mainFrame &&
        normalizePageURL(win.webContents.getURL()) === page;
    }
    function syncProps() {
      const win = definition.getWindow();
      if (!definition.hasProps || !live(win) || roleWindow === win || leased(win)) return;
      if (canShowProps(win)) {
        if (!win.isVisible() && propsAreClear(win)) win.showInactive();
      } else if (win.isVisible()) win.hide();
    }
    function withdraw({ requireCleared = false, allowDesktopProps = true } = {}) {
      // Background continuity outlives ownership epochs, but never its native
      // window/document or readiness. A previous ACK is role-clear proof only
      // while no presence:true has since been sent to that document.
      const win = definition.getWindow();
      if (leased(win)) {
        row.cancel("superseded"); prepared = null; cleared = null; roleWindow = null;
        allowProps = allowDesktopProps;
        definition.revoke?.();
        return;
      }
      if (endpoint === "pet" && definition.hasProps) {
        row.cancel("superseded"); prepared = null; cleared = null; roleWindow = null;
        allowProps = allowDesktopProps;
        definition.revoke?.();
        // Retain the food host across the clear barrier. The destination role
        // still waits for the same authenticated clear ACK.
        if (live(win) && (!canShowProps(win) || (requireCleared && !propsAreClear(win))) && win.isVisible()) win.hide();
        return;
      }
      const keepBackground = endpoint === "wallpaper" && background &&
        definition.isReady?.() !== false && live(win) && background.win === win &&
        background.frame === win.webContents.mainFrame && normalizePageURL(win.webContents.getURL()) === page &&
        win.isVisible() && (!requireCleared || background.roleCleared);
      if (!keepBackground) { hide(); return; }
      row.cancel("superseded"); prepared = null; cleared = null;
      definition.revoke?.();
    }
    function clear() {
      row.cancel("superseded"); prepared = null; cleared = null;
      const win = definition.getWindow(), epoch = space.snapshot().epoch;
      if (stopped) return Promise.reject(Error("stopped"));
      // An absent or not-yet-interactive host stays natively hidden. No clear
      // proof is created: availability will request a real ACK after load.
      if (!win || definition.isReady?.() === false) return Promise.resolve();
      if (!live(win) || !win.webContents.mainFrame) return Promise.reject(Error("unavailable"));
      const wc = win.webContents, frame = wc.mainFrame, clearId = ++clearSerial;
      return new Promise((resolve, reject) => {
        const lease = leased(win) && travelLease.windows.get(endpoint);
        const throttled = lease ? lease.throttled : wc.getBackgroundThrottling?.();
        const gone = () => finish("unavailable");
        const finish = reason => {
          if (pending?.finish !== finish) return;
          timers.clearTimeout(pending.timer); pending = null;
          win.removeListener("closed", gone); wc.removeListener("destroyed", gone); wc.removeListener("render-process-gone", gone);
          try { if (!leased(win) && throttled !== undefined && !wc.isDestroyed?.()) wc.setBackgroundThrottling(throttled); } catch { /* destroyed host */ }
          if (reason) {
            if (reason !== "superseded" && endpoint === "pet" && live(win) && !propsAreClear(win) && win.isVisible()) win.hide();
            reject(Error(reason)); return;
          }
          cleared = { win, frame, epoch };
          // Only a cleared wallpaper may reveal its background without the role.
          try {
            if (endpoint === "wallpaper") {
              if (!win.isVisible()) win.showInactive();
              background = { win, frame, roleCleared: true };
            } else {
              propsClear = { win, frame };
              syncProps();
            }
            resolve();
          } catch (error) { cleared = null; background = null; reject(error); }
        };
        pending = { win, wc, frame, epoch, clearId, finish, throttled, timer: timers.setTimeout(() => finish("clear-timeout"), timeoutMs) };
        win.once("closed", gone); wc.once("destroyed", gone); wc.once("render-process-gone", gone);
        // Hidden hosts must still render the bounded clear-ACK frames. Restore
        // their policy on every completion; this never changes creation options.
        try {
          if (throttled !== undefined) wc.setBackgroundThrottling(false);
          const travelId = leased(win);
          wc.send("pet-space-changed", { epoch, presence: false, clearId, ...(travelId && { travelId }) });
        } catch { finish("unavailable"); }
      });
    }
    const matches = (proof, token) => !stopped && definition.isReady?.() !== false && page && proof && token.isCurrent() && token.epoch === proof.epoch &&
      space.snapshot().epoch === proof.epoch && definition.getWindow() === proof.win && live(proof.win) &&
      proof.win.webContents.mainFrame === proof.frame && normalizePageURL(proof.win.webContents.getURL()) === page;
    return { hide, withdraw, clear, syncProps,
      async ready(token) {
        const proof = cleared;
        if (!matches(proof, token)) return;
        await definition.ready?.(token);
        if (matches(proof, token) && cleared === proof) prepared = { ...proof, token };
      },
      show(token) {
        if (!matches(prepared, token) || prepared.token !== token) return null;
        if (background) background.roleCleared = false;
        if (endpoint === "pet") { roleWindow = prepared.win; propsClear = null; }
        const travelId = leased(prepared.win);
        prepared.win.webContents.send("pet-space-changed", { epoch: token.epoch, presence: true,
          ...(travelId && { travelId }) });
        prepared.win.showInactive(); return prepared.win;
      } };
  }
  const adapters = { pet: surface(desktop, "pet"), wallpaper: surface(wallpaper, "wallpaper") };
  function holdTravel(id, revealStage, keepWallpaper) {
    if (space.snapshot().travel?.id !== id) return;
    travelLease ||= { id, windows: new Map() };
    for (const [endpoint, definition] of [["pet", desktop], ["wallpaper", wallpaper]]) {
      if (endpoint === "wallpaper" && !keepWallpaper) continue;
      const win = definition.getWindow();
      if (!live(win) || definition.isReady?.() === false) continue;
      const wc = win.webContents;
      if (!travelLease.windows.has(endpoint)) {
        const pending = rows.find(row => row.definition === definition)?.pending();
        const throttled = pending?.win === win ? pending.throttled : wc.getBackgroundThrottling?.();
        travelLease.windows.set(endpoint, { win, throttled });
        wc.setBackgroundThrottling?.(false);
      }
      if (endpoint === "pet" && revealStage && !win.isVisible()) win.showInactive();
    }
  }
  function dropTravelWallpaper(id) {
    if (travelLease?.id !== id) return;
    const lease = travelLease.windows.get("wallpaper");
    if (!lease) return;
    const { win, throttled } = lease;
    travelLease.windows.delete("wallpaper");
    if (wallpaper.getWindow() === win) adapters.wallpaper.hide();
    else if (live(win)) win.hide();
    if (live(win) && throttled !== undefined) win.webContents.setBackgroundThrottling(throttled);
  }
  function releaseTravel(id) {
    if (travelLease?.id !== id) return;
    const { windows } = travelLease;
    travelLease = null;
    for (const { win, throttled } of windows.values()) {
      const clearing = rows.some(row => row.pending()?.win === win);
      if (live(win) && throttled !== undefined && !clearing) win.webContents.setBackgroundThrottling(throttled);
    }
    adapters.pet.syncProps();
  }
  function confirm(event, payload) {
    if (stopped) return { ok: false, reason: "stopped" };
    // Authenticate the live owning window and its main frame before payload work.
    const row = rows.find(({ definition, page }) => {
      const win = definition.getWindow();
      return page && live(win) && event?.sender === win.webContents && event.sender.mainFrame && event.senderFrame === event.sender.mainFrame &&
        normalizePageURL(event.sender.getURL()) === page;
    });
    if (!row) return { ok: false, reason: "unauthorized" };
    const wc = event.sender, time = now();
    let limit = limits.get(wc);
    if (!limit || time - limit.at >= 1000) { limit = { at: time, count: 0 }; limits.set(wc, limit); }
    if (++limit.count > 20) return { ok: false, reason: "rate-limited" };
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length !== 2 ||
        Object.keys(payload).some(key => !["epoch", "clearId"].includes(key)) ||
        !Number.isSafeInteger(payload.epoch) || payload.epoch < 0) return { ok: false, reason: "invalid-epoch" };
    if (!Number.isSafeInteger(payload.clearId) || payload.clearId < 1) return { ok: false, reason: "invalid-clear-id" };
    const wait = row.pending();
    if (row.definition.isReady?.() === false || !wait || payload.clearId !== wait.clearId || payload.epoch !== wait.epoch || payload.epoch !== space.snapshot().epoch ||
        wait.wc !== wc || wait.frame !== event.senderFrame || wait.win !== row.definition.getWindow()) return { ok: false, reason: "stale-ack" };
    wait.finish(); return { ok: true };
  }
  const api = { adapters, confirm, holdTravel, releaseTravel, dropTravelWallpaper, syncDesktopProps: adapters.pet.syncProps, isStopped: () => stopped, stop() {
    if (stopped) return;
    stopped = true;
    if (travelLease) releaseTravel(travelLease.id);
    if (active === api) active = null;
    for (const row of rows) row.cancel("stopped");
    for (const adapter of Object.values(adapters)) adapter.hide();
  } };
  return api;
}
function registerPetSpaceIpc(ipcMain, get = () => active) {
  ipcMain.handle("confirm-pet-space-hidden", (event, payload) => get()?.confirm(event, payload) || { ok: false, reason: "inactive" });
}
module.exports = { createPetSurfaces, registerPetSpaceIpc, normalizePageURL,
  start(options) { if (!active || active.isStopped()) active = createPetSurfaces(options); return active; } };
