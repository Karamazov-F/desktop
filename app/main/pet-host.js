"use strict";

/**
 * The window the pet is drawn in: the old pet window, or the stage when that
 * is what runs. Visibility rules (hide, fullscreen, always-on-top,
 * second launch) act on this one window instead of each naming both.
 * Every function takes the state to read, so callers that hold their own
 * (the wallpaper controller, tests) pass it; the default is the app's.
 */
const live = win => Boolean(win && !win.isDestroyed());
const appState = () => require("./state").state;

/** Selects from the supplied state: live pet window, else live stage, else null. */
function petHostOf(state) {
  if (live(state?.petWindow)) return state.petWindow;
  return live(state?.stageWindow) ? state.stageWindow : null;
}

/** Uses application state by default, or the supplied state when provided. */
const petHost = (state = appState()) => petHostOf(state);

/** True when the stage is the host: it never takes focus and covers the work area. */
function isStageHost(state = appState()) {
  const host = petHostOf(state);
  return Boolean(host) && host === state.stageWindow;
}

function hidePet(state = appState()) {
  petHostOf(state)?.hide();
}

/**
 * Shows the pet. With `activate` the old pet window is shown with show(), which
 * activates it; the stage is not focusable and is only shown. Without it both
 * are shown without taking focus.
 */
function showPet({ activate = false, state = appState() } = {}) {
  const win = petHostOf(state);
  if (!win) return false;
  const runtime = require("./pet-space-runtime").getActive();
  if (!runtime || runtime.space?.snapshot().activeSurface !== "pet") return false;
  const visible = runtime.presentation();
  if (!visible || visible.endpoint !== "pet" || visible.window !== win) { runtime.refresh(); return false; }
  if (activate && !isStageHost(state)) win.show();
  else win.showInactive();
  return true;
}

function setPetAlwaysOnTop(enabled, state = appState()) {
  const win = petHostOf(state);
  if (!win) return;
  if (enabled) win.setAlwaysOnTop(true, "screen-saver");
  else win.setAlwaysOnTop(false);
}

module.exports = { petHostOf, petHost, isStageHost, hidePet, showPet, setPetAlwaysOnTop };
