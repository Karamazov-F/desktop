"use strict";
const { displayFailure } = require("./pet-display-notice");

// Adapter contract (PR2): hide synchronously hides native host/input and revokes
// pointer/voice/action intents; clear resolves only after layers are cleared,
// rejecting on failure/timeout (the native adapter owns its bounded IPC wait).
// withdraw revokes role/input. A wallpaper background or desktop prop can
// stay visible independently. Failure cleanup requires role-clear proof.
// Neither sends pack-changed nor resets local drafts. Delayed text checks token.
// ready may load asynchronously; show is a synchronous, isCurrent-guarded commit,
// returning the native window. Renderers must also reject stale epoch/identity.
// Only a real awake body paint calls token.paintedAwake(), never window-ready.
// life.relocate synchronously invalidates ALL old body intents, resets the target
// baseline to awake, and returns {confirmedSleeping}: a confirmed sleep segment
// (including an unpainted relocation wake). Pending sleep requests return false.
// life.paintedAwake commits wake_up once iff wakeOnPaint, in the new space. It
// owns role/body resets and pending sleep continuity; PR2 implements pet-life.
// A visibility refresh only retries a failed relocation; absent baseline restores
// existing body fact, including sleep. A pending relocation keeps awake until paint.
// Pending relocation is retried by refresh and availability events, even while
// the host is unavailable. isCurrent does not itself check availability: update
// invalidates the current token (sets null) when availability changes.
// dailyCard is a synchronous presentation-only intent: keep the independent frame
// and its content/delivery state, always following the pet. PR2 chooses pet bounds
// from the desktop host or the wallpaper page's reported pose. Delayed sizing checks token. Existing
// close/role/chat-clear/fullscreen rules belong to PR2, as does newly drawn card UX.
function createPetPresentation({ space, adapters, life, dailyCard = () => {}, notify = () => {}, displayResolved = () => {}, changed = () => {}, timers = globalThis }) {
  let current = null, visible = null, serial = 0, stopped = false, blocked = false;
  let clearing = Promise.resolve(), pending = Promise.resolve(), relocation = {};
  let relocationPending = null;
  let cancelRetry = () => {};
  const reported = new Set();
  const isCurrent = token => !stopped && !blocked && current === token &&
    token.epoch === space.snapshot().epoch && token.endpoint === space.snapshot().activeSurface;
  const publish = () => { try { changed(); } catch { /* observers cannot change body ownership */ } };
  function clearHosts(tasks = []) {
    for (const adapter of Object.values(adapters)) {
      try {
        if (adapter.withdraw) adapter.withdraw({ allowDesktopProps: !blocked }); else adapter.hide();
        tasks.push(Promise.resolve(adapter.clear()));
      }
      catch (error) { tasks.push(Promise.reject(error)); }
    }
    // A timeout on one end cannot bypass the other end's outstanding clear;
    // prefer a non-timeout rejection so an unavailable host does not trigger futile retries.
    return Promise.allSettled(tasks).then(results => {
      const rejected = results.filter(result => result.status === "rejected");
      if (!rejected.length) return;
      const nonTimeout = rejected.find(result => result.reason?.message !== "clear-timeout");
      throw (nonTimeout || rejected[0]).reason;
    });
  }
  // Single retry slot: update() always calls cancelRetry() before starting a new generation.
  function retryDelay() {
    return new Promise(resolve => {
      const done = () => { timers.clearTimeout(timer); cancelRetry = () => {}; resolve(); };
      const timer = timers.setTimeout(done, 100);
      cancelRetry = done;
    });
  }
  function update(event) {
    if (stopped) return;
    const ownershipEvent = event && (!event.before || event.before.epoch !== event.after.epoch);
    const availabilityEvent = event?.before &&
      event.before.available[event.after.space] !== event.after.available[event.after.space];
    if (event && !ownershipEvent && !availabilityEvent && !relocationPending) return;
    if (ownershipEvent) { relocationPending = event; reported.clear(); displayResolved("context"); }
    cancelRetry();
    current = null; visible = null; serial++; publish();
    const tasks = [clearing.catch(() => {})];
    let failure = "clear";
    if (relocationPending) {
      try {
        relocation = { ...life?.relocate({ ...relocationPending, baseline: "awake" }), baseline: "awake" };
        relocationPending = null;
      } catch (error) { failure = "relocate"; tasks.push(Promise.reject(error)); }
    }
    clearing = clearHosts(tasks);
    const initialClear = clearing;
    const { activeSurface, epoch, space: location, available } = space.snapshot(), request = serial;
    const endpoint = available[location] ? activeSurface : null;
    let painted = false;
    const token = { endpoint, epoch, baseline: relocation.baseline, isCurrent: () => isCurrent(token),
      paintedAwake() {
        if (!visible || !isCurrent(token) || painted || relocation.baseline !== "awake") return false;
        painted = true;
        const wakeOnPaint = relocation.confirmedSleeping === true;
        relocation = {};
        life?.paintedAwake({ token, space: location, wakeOnPaint });
        return true;
      } };
    if (!blocked && endpoint && !relocationPending) current = token;
    pending = (async () => {
      let attempt = initialClear;
      for (let retries = 0; ; retries++) {
        try { await attempt; break; }
        catch (error) {
          if (request !== serial || stopped) return;
          if (failure !== "clear" || error?.message !== "clear-timeout" || retries === 2) throw error;
          await retryDelay();
          if (request !== serial || stopped) return;
          // Same ownership/life token, fresh clear proof on BOTH hosts. Only a
          // successful allSettled barrier may proceed to ready/show below.
          clearing = attempt = clearHosts();
        }
      }
      if (!isCurrent(token)) return;
      const adapter = adapters[endpoint];
      failure = "ready";
      if (!adapter) throw new Error("missing-adapter");
      await adapter.ready(token);
      if (!isCurrent(token)) return;
      try { dailyCard({ mode: "follow-pet", token }); } catch (error) { console.warn("daily card follow-pet failed", error); }
      failure = "show";
      const window = adapter.show(token);
      if (!window) throw new Error("missing-window");
      visible = { endpoint, window, epoch, token, isCurrent: token.isCurrent };
      publish();
      reported.clear();
      displayResolved("clear");
    })().catch(() => {
      if (request !== serial || stopped) return;
      current = null; visible = null; publish();
      for (const adapter of Object.values(adapters)) {
        try { if (adapter.withdraw) adapter.withdraw({ requireCleared: true, allowDesktopProps: !blocked }); else adapter.hide(); }
        catch { try { adapter.hide(); } catch { /* remain unavailable */ } }
      }
      if (!reported.has(failure)) {
        reported.add(failure);
        const { text, message } = displayFailure(failure);
        notify(text, { kind: failure, epoch, message });
      }
    });
  }
  const unsubscribe = space.onChanged(update);
  update({ before: null, after: space.snapshot(), reason: "startup" });
  return { presentation: () => visible ? { ...visible } : null, isCurrent,
    settled: () => pending,
    refreshBackground(endpoint) {
      if (stopped) return Promise.resolve();
      // A host replacement during acquisition belongs to a NEW presentation
      // generation. A separate clear would cancel the current barrier without
      // invalidating its token, incorrectly reporting superseded as a failure.
      // Note: `pending` absorbs errors internally via notify() and resolves.
      if (!visible) { update(); return pending; }
      if (visible.endpoint === endpoint || !adapters[endpoint]) return Promise.reject(new Error("invalid-refresh-endpoint"));
      const request = serial, adapter = adapters[endpoint];
      try {
        if (endpoint === "pet") adapter.withdraw({ allowDesktopProps: !blocked });
        else adapter.hide();
        return Promise.resolve(adapter.clear()).catch(error => {
          if (request !== serial || stopped) return;
          throw error;
        });
      } catch (error) { return Promise.reject(error); }
    },
    refresh(options = {}) {
      const next = options.blocked ?? blocked;
      if (!options.force && next === blocked && current && visible && isCurrent(current)) return;
      blocked = next; update();
    },
    stop() {
      if (stopped) return;
      stopped = true; blocked = true; relocationPending = null; cancelRetry(); serial++;
      current = null; visible = null; unsubscribe();
      for (const adapter of Object.values(adapters)) { try { adapter.hide(); } catch { /* remain unavailable */ } }
      publish();
    } };
}
module.exports = { createPetPresentation };
