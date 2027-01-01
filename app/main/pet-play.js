"use strict";
const { openCollection, hasAllToys, advance, stage, visit, bloomAt, rules } = require("../lib/play-collection");
const { isSafeRoleId } = require("../lib/safe-path");
const { t } = require("../lib/i18n");
const { isBusy } = require("../lib/update-data");

const { isMochi } = require("../lib/independent");
// Only the absence of independent build metadata means Covekin.
const enabled = product => product === null || isMochi(product);
const fraction = n => Number.isFinite(n) && n >= 0 && n <= 1;
const same = (a, b) => Boolean(a && b && a.roleId === b.roleId && a.surface === b.surface && a.generation === b.generation && a.epoch === b.epoch);

function attachPlay({ product, runtime, life, getStage, directory, report, refreshMenu,
    now = () => performance.now(), calendar = () => new Date(), timers = globalThis, random = Math.random }) {
  if (!enabled(product)) return null;
  const shared = product === null;
  const supports = pack => !stopped && pack?.kind === "pet" && isSafeRoleId(pack.id) &&
    (shared || pack.id === product.roleId) && Array.isArray(pack.states?.idle?.frames) && pack.states.idle.frames.length > 0;
  let role = null, store, timer, mode = null, session = 0, revision = 0, roleRevision = 0, stopped = false;
  const owns = pack => Boolean(store && supports(pack) && role === pack.id);
  let last = now(), contactAt = -Infinity, changedAt = -Infinity;
  const owner = () => life.snapshot("pet");
  const active = () => Boolean(mode);
  const valid = () => !stopped && store && role === owner()?.roleId && !runtime.space?.snapshot()?.travel;
  // Only the menu travels with the role. Stage snapshots, timers, rewards
  // and renderer commands must stay bound to the desktop body.
  function menuSnapshot() {
    const space = runtime.space?.snapshot(), current = life.snapshot();
    if (stopped || !store || space?.travel || current?.surface !== space?.activeSurface || current?.roleId !== role) return null;
    return { owner: current, mode, session };
  }
  // The wallpaper has a backpack, but never receives a stage snapshot.
  function collectedToys(roleId) {
    return !!store && role === roleId && hasAllToys(store.data);
  }
  function openBag(request) {
    const current = menuSnapshot();
    return Boolean(current && same(current.owner, request?.owner) && current.session === request.session &&
      runtime.food?.openBag?.() === true);
  }
  function snapshot() {
    if (!valid()) return null;
    const { ball, wand, selected, growth, flower, pot, pin, arrival } = store.data;
    return { owner: owner(), shared, mode, session, revision, roleRevision, ball, wand, selected, flower, pot,
      pin, arrival, growth, stages: growth.map(stage) };
  }
  // A placed plant can keep the cleared desktop host visible. It never
  // owns the role, accepts commands or advances the calendar on its own.
  const onStage = () => Boolean(!stopped && store?.data.pot && runtime.space?.snapshot()?.allowed?.desktop);
  function residentPlant() {
    if (!onStage()) return null;
    const { flower, growth, pot, pin } = store.data;
    return { roleId: role, roleRevision, flower, growth, stages: growth.map(stage), pot, pin };
  }
  function publish(extra) {
    revision++;
    const win = getStage();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    const state = snapshot();
    try { win.webContents.send("play-state", state ? { ...state, ...extra } : { unavailable: true, revision, plant: residentPlant() }); }
    catch { /* The replacement renderer requests its own snapshot. */ }
  }
  function stop() {
    if (!mode) return;
    mode = null;
    session++;
    runtime.tree.noteInteraction();
    publish();
    refreshMenu();
  }
  function update(pack, replaced) {
    if (stopped) return;
    const next = supports(pack) ? pack.id : null;
    if (!replaced && role === next) return;
    stop();
    if (timer != null) timers.clearInterval(timer);
    timer = null;
    store?.flush();
    role = next;
    roleRevision++;
    session++;
    contactAt = changedAt = -Infinity;
    last = now();
    store = role && openCollection({ directory, role, current: () => role,
      notify: (reason, file) => report(t({ backup: "play.io.backup", readonly: "play.io.readonly", write: "play.io.write" }[reason], { file })) });
    if (store) {
      const current = store;
      timer = timers.setInterval(() => { if (current === store) tick(); }, 15000);
      timer.unref?.();
    }
    publish();
    runtime.syncDesktopProps?.();
  }
  function save(gifts = [], extra) {
    store.mark();
    store.flush();
    publish({ gifts, ...extra });
    if (gifts.some(g => g.kind === "ball" || g.kind === "wand") && collectedToys(role)) runtime.food?.publish?.();
  }
  function reward(type) {
    if (!valid() || !store.writable || isBusy()) return;
    // Petting shares the original play-contact interval when a pot is out.
    // Neither gesture affects the garden.
    if (type !== "contact" && !(type === "interact" && store.data.pot)) return;
    const time = now();
    if (time - contactAt < rules.gap * 1000) return;
    contactAt = time;
    if (type === "contact") save(advance(store.data, type, { random }));
  }
  function settled(payload) {
    const data = store.data;
    if (!store.writable || isBusy() || !data.pot || payload.revision !== revision ||
        payload.index !== data.flower || !runtime.tree.playSurface() ||
        runtime.space?.snapshot()?.activeSurface !== "pet") return false;
    const next = { ...data, growth: data.growth.slice(), days: data.days.slice() };
    const change = visit(next, calendar());
    if (!change) return true;
    // Never show a newly awarded seed before its flower and day are durable.
    if (!store.commit(next)) return false;
    publish({ change });
    return true;
  }
  function tick() {
    const time = now(), seconds = Math.floor((time - last) / 1000);
    last += seconds * 1000;
    if (!valid() || !runtime.tree.playSurface()) { stop(); return; }
    if (!store.writable || isBusy() || seconds < 1 || seconds > 30) return;
    save(advance(store.data, "tick", { random, seconds }));
  }
  function start(kind, launch, index) {
    if (!valid() || !runtime.tree.playSurface() || runtime.food?.active() || runtime.quiet?.isActive() ||
        runtime.windowPerch?.busy() || runtime.tree.isHeld() || (!mode && runtime.tree.isAirborne()) ||
        !["awake", "resting"].includes(owner()?.phase)) return false;
    if (runtime.space?.snapshot()?.activeSurface !== "pet") return false;
    if (index !== undefined) {
      if (kind === "cursor" || !store.data[kind].includes(index)) return false;
      if (store.data.selected[kind] !== index) {
        if (!store.writable || isBusy()) return false;
        store.data.selected[kind] = index;
        store.mark();
        store.flush();
      }
    }
    mode = kind;
    session++;
    runtime.tree.reset();
    runtime.positionMotion?.interrupt();
    publish({ launch });
    refreshMenu();
    return true;
  }
  function command(payload) {
    if (!valid() || !same(owner(), payload?.owner) || payload.session !== session) return false;
    const { type, kind, index, x, y, vx, vy } = payload;
    if (type === "stop") { stop(); return true; }
    if (type === "contact" && mode) { reward(type); return true; }
    if (type === "settled") return settled(payload);
    if (type === "start") {
      if (kind === "cursor") return start(kind, undefined, index);
      if (kind === "wand") {
        const { gesture } = payload;
        if (gesture !== undefined && (!Number.isSafeInteger(gesture) || gesture <= 0)) return false;
        return start(kind, gesture ? { gesture } : { single: true }, index);
      }
      if (kind !== "ball" || !fraction(x) || !fraction(y) ||
          ![vx, vy].every(n => Number.isFinite(n) && Math.abs(n) <= 2200)) return false;
      return start(kind, { x, y, vx, vy }, index);
    }
    if (!store.writable || isBusy() || now() - changedAt < 100) return false;
    const data = store.data;
    if (type === "place" && fraction(x) && fraction(y)) data.pot = { x, y: 1 };
    else if (type === "pack") data.pot = null;
    else if (type === "choose" && ["ball", "wand"].includes(kind) && data[kind].includes(index)) data.selected[kind] = index;
    else if (type === "choose" && kind === "flower" && Number.isInteger(index) && data.growth[index] != null) {
      if (data.flower !== index) data.arrival = null;
      data.flower = index;
    } else if (type === "pin" && (index === null || (Number.isInteger(index) && data.growth[index] === bloomAt(index)))) {
      data.pin = index;
    } else return false;
    changedAt = now();
    // The release point is transient. A restart resumes from the floor.
    save([], type === "place" ? { drop: { x, y } } : undefined);
    if (type === "place" || type === "pack") runtime.syncDesktopProps?.();
    return true;
  }
  function accept(event, payload) {
    const win = getStage();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || !win.webContents.mainFrame ||
        event?.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) return false;
    if (payload?.type === "sync") { publish(); return true; }
    return command(payload);
  }
  return { shared, owns, update, active, stop, accept, onStage, snapshot, menuSnapshot, collectedToys, openBag, command, reward, publish,
    dispose() { if (timer != null) timers.clearInterval(timer); stopped = true; store?.flush(); store = mode = null; } };
}
module.exports = { attachPlay, enabled };
