"use strict";
const { modelConfigured } = require("./behavior-context");
const POKE_COOLDOWN_MS = 30000;

function createPokeWake({ now = () => performance.now(), enabled, eligible, run }) {
  let lastWake = -Infinity;
  return entry => {
    if (entry?.kind !== "poke" || entry.count !== 1 || entry.asleep) return false;
    const at = now();
    if (at - lastWake < POKE_COOLDOWN_MS) return false;
    if (!enabled() || !eligible()) return false;
    lastWake = at;
    // Dispatch synchronously: the just-recorded poke must precede the shared peek.
    void Promise.resolve(run()).catch(() => {});
    return true;
  };
}
const tryWake = createPokeWake({
  enabled: () => {
    const { loadSettings, presentSettings } = require("./state");
    return Boolean(loadSettings && presentSettings && modelConfigured(presentSettings(loadSettings())));
  },
  eligible: () => {
    const { state } = require("./state");
    const ctl = require("./autonomy").getActiveController();
    const location = require("./pet-space-runtime").getActive()?.space?.snapshot();
    return Boolean(location?.activeSurface && location.available[location.space] && ctl && !state.updatePreparing &&
      !state.hiddenByFullscreen && !["asleep", "waking"].includes(require("./pet-life").getActive()?.snapshot()?.phase) &&
      !ctl.getStatus().scheduler?.inFlight && require("./reply-service").selectedWindow() &&
      ctl.gate.canReserve({ requiresBudget: false, requiresQuiet: false }).ok);
  },
  run: () => require("./windows").runChatter("poke"),
});
module.exports = { tryWake, createPokeWake, POKE_COOLDOWN_MS };
