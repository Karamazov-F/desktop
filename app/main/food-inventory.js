"use strict";

const { createFoodInventory } = require("../lib/food-inventory");
const { reportDataRecovery } = require("../lib/settings");
const { t } = require("../lib/i18n");
const updateData = require("../lib/update-data");

let active;
const recoveryKeys = {
  backup: "food.inventory.backup",
  newer: "food.inventory.newer",
  inaccessible: "food.inventory.inaccessible",
  "too-large": "food.inventory.too_large",
  "write-failed": "food.inventory.write_failed",
};

function start(directory, { powerMonitor, onDrop } = {}) {
  if (active) return active.store;
  const store = createFoodInventory({ directory, onDrop,
    notify(reason, file) { reportDataRecovery(t(recoveryKeys[reason], { file })); },
  });
  const suspend = () => store.suspend();
  const resume = () => store.resume();
  // A periodic checkpoint would invalidate a snapshot mid-copy. The next tick
  // accounts for elapsed time since the last tick, including the skipped ones.
  const timer = setInterval(() => { if (!updateData.isBusy()) store.tick(); }, 5000);
  timer.unref();
  powerMonitor?.on("suspend", suspend);
  powerMonitor?.on("resume", resume);
  active = { store, stop() {
    clearInterval(timer);
    powerMonitor?.removeListener("suspend", suspend);
    powerMonitor?.removeListener("resume", resume);
    store.tick(true);
  } };
  return store;
}

function stop() {
  active?.stop();
  active = null;
}

function getActive() { return active?.store; }

module.exports = { start, stop, getActive };
