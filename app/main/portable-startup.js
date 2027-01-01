"use strict";

const path = require("node:path");
const { APP_ID, PRODUCT_NAME } = require("../lib/brand");
const { EXE } = require("../lib/portable-component-layout");
const { createPortableStateStore } = require("../lib/portable-state-store");
const { confirmHealthyEvent, planCleanup } = require("../lib/portable-state");

const HEALTH_WAIT_MS = 10_000;

function launcherPath(layout) {
  return path.join(path.dirname(layout.root), EXE);
}

function setPortableTaskbarIdentity(app, layout) {
  const launcher = launcherPath(layout);
  app.setAppUserModelId(APP_ID);
  app.on("browser-window-created", (_event, win) => {
    win.setAppDetails({
      appId: APP_ID,
      appIconPath: launcher,
      appIconIndex: 0,
      relaunchCommand: '"' + launcher + '"',
      relaunchDisplayName: PRODUCT_NAME,
    });
  });
}

function createPortableStartup({ app, layout, io = require("original-fs"),
  store = createPortableStateStore({ exePath: app.getPath("exe") }),
  timers = { setTimeout, clearTimeout },
  onError = error => require("../lib/error-log").report("portable-startup", error, { level: "warn" }),
}) {
  const version = path.basename(path.dirname(app.getPath("exe"))).slice(4);
  const root = path.dirname(layout.root);
  let booted = false;
  let stable = false;
  let stopped = false;
  let confirmed = false;
  let confirming = false;
  let timer = null;

  function confirmIfReady() {
    if (!booted || !stable || stopped || confirmed || confirming) return;
    confirming = true;
    let attempted = false;
    void store.update(state => {
      if (stopped || !stable || state.current !== version) return null;
      attempted = true;
      return confirmHealthyEvent(state);
    }).then(() => { confirmed = attempted; }).catch(onError).finally(() => { confirming = false; });
  }

  function watch(contents) {
    let generation = 0;
    const reset = () => {
      stable = false;
      generation++;
      if (timer !== null) timers.clearTimeout(timer);
      timer = null;
    };
    const loaded = () => {
      reset();
      const loadedGeneration = generation;
      timer = timers.setTimeout(() => {
        if (stopped || contents.isDestroyed() || generation !== loadedGeneration) return;
        stable = true;
        confirmIfReady();
      }, HEALTH_WAIT_MS);
    };
    contents.on("did-finish-load", loaded);
    contents.on("did-start-loading", reset);
    contents.on("render-process-gone", reset);
    contents.once("destroyed", reset);
    app.once("will-quit", () => { stopped = true; reset(); });
  }

  async function bootComplete() {
    booted = true;
    const snapshot = store.read().cleanup;
    await store.update(async state => {
      const deletions = {};
      for (const candidate of planCleanup(state, snapshot)) {
        const dir = path.join(root, "app-" + candidate);
        try {
          const info = await io.promises.lstat(dir);
          if (!info.isDirectory() || info.isSymbolicLink()) continue;
          // Remove .complete first so an interrupted rm() cannot leave a partial dir L0 mistakes as valid.
          await io.promises.unlink(path.join(dir, ".complete")).catch(err => {
            if (err?.code !== "ENOENT") throw err;
          });
          await io.promises.rm(dir, { recursive: true, force: true });
          deletions[candidate] = true;
        } catch (error) {
          if (error.code === "ENOENT") deletions[candidate] = true;
          else onError(error);
        }
      }
      return { row: "P6", snapshot, deletions };
    });
  }

  return {
    watch,
    bootComplete() {
      // Capture the deletion list before confirming health adds new entries.
      void bootComplete().catch(onError);
      confirmIfReady();
    },
  };
}

module.exports = { createPortableStartup, launcherPath, setPortableTaskbarIdentity };
