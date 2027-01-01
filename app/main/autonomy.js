"use strict";

const crypto = require("crypto");
const { isDeepStrictEqual } = require("node:util");
const { autonomyScreenAllowed, reportDataRecovery } = require("../lib/settings");

/**
 * Main-process autonomy wiring: real timer registration, powerMonitor / lock,
 * busy hooks, and pet renderer dispatch. Boot must call start(); will-quit calls stop().
 *
 * Does not touch settings.html/js or Codex-owned diary UI files.
 */

const { createClockService } = require("../lib/clock-service");
const { createAutonomyGate } = require("../lib/autonomy-gate");
const { createAutonomyBudget } = require("../lib/autonomy-budget");
const { createTopicService } = require("../lib/topic-lease");
const { createAutonomyScheduler } = require("../lib/autonomy-scheduler");
const { createUserNotificationState } = require("../lib/user-notification-state");
const { createDiaryHook } = require("../lib/autonomy-diary-hook");
const { createDiaryStartupBackfill } = require("../lib/diary-startup-backfill");
const { createAutonomyModel } = require("../lib/autonomy-model");
const { createAutonomyContext } = require("../lib/autonomy-context");
const { isSafeRoleId } = require("../lib/safe-path");

/**
 * @param {object} deps
 * @param {() => string} deps.userData
 * @param {() => object} deps.loadSettings
 * @param {() => object|null} [deps.getPetWindow]
 * @param {object} [deps.electron] - { powerMonitor, ipcMain } injectable for tests
 * @param {object} [deps.transport] - model transport; default createAutonomyModel
 * @param {Function} [deps.setInterval]
 * @param {Function} [deps.clearInterval]
 * @param {Function} [deps.setTimeout]
 * @param {Function} [deps.clearTimeout]
 */
let activeController = null;

function autonomyOn(settings) {
  return (settings?.autonomyEnabled ?? (settings?.lifeStream && settings?.modelAutonomy)) === true;
}

function createAutonomyController(deps = {}) {
  if (typeof deps.userData !== "function") {
    throw new Error("createAutonomyController requires userData()");
  }
  if (typeof deps.loadSettings !== "function") {
    throw new Error("createAutonomyController requires loadSettings()");
  }

  const electron = deps.electron || {};
  let powerMonitor = electron.powerMonitor || null;
  let ipcMain = electron.ipcMain || null;
  try {
    if (!powerMonitor || !ipcMain) {
      const e = require("electron");
      powerMonitor = powerMonitor || e.powerMonitor;
      ipcMain = ipcMain || e.ipcMain;
    }
  } catch {
    /* unit tests without electron */
  }

  const setIntervalFn = deps.setInterval || setInterval;
  const clearIntervalFn = deps.clearInterval || clearInterval;
  const setTimeoutFn = deps.setTimeout || setTimeout;
  const clearTimeoutFn = deps.clearTimeout || clearTimeout;

  const clock = deps.clock || createClockService({});
  const gate =
    deps.gate ||
    createAutonomyGate({
      clock,
      enabled: true,
    });
  const userDataPath = deps.userData();
  const budget = deps.budget || createAutonomyBudget(userDataPath);
  let topicRole = null, topics = null;
  function getTopics() {
    if (deps.topics) return deps.topics;
    const id = deps.currentPack?.()?.id;
    const roleId = isSafeRoleId(id) ? id : null;
    if (roleId !== topicRole) {
      scheduler.abortInFlight("role-change");
      topicRole = roleId;
      topics = roleId ? createTopicService(userDataPath, {
        roleId, monoNow: () => clock.now().monoMs, notify: reportDataRecovery,
      }) : null;
      try { topics?.recoverAfterRestart(clock.localDate()); }
      catch { /* Topic service reports failed writes and disables dispatch for this activation. */ }
    }
    return topics;
  }
  const notification = deps.notification || createUserNotificationState({});

  // Pending display acks keyed by token.
  const pendingDisplay = new Map();
  const PENDING_DEDUP_TTL_MS = 120_000;

  function resolvePetWindow() {
    try {
      const win =
        (typeof deps.getPetWindow === "function" && deps.getPetWindow()) || null;
      if (win) return win;
    } catch {
      /* fall through */
    }
    try {
      return require("./pet-host").petHost();
    } catch {
      return null;
    }
  }

  function selectPresentation() {
    if (typeof deps.getPresentation !== "function") return { endpoint: "pet", window: resolvePetWindow() };
    try {
      const selected = deps.getPresentation();
      return selected && ["pet", "wallpaper"].includes(selected.endpoint) && selected.window
        ? { ...selected } : null;
    } catch { return null; }
  }
  function presentationAvailable(selected) {
    if (!selected?.window) return false;
    const target = selected.window, live = selectPresentation();
    return Boolean(live && live.endpoint === selected.endpoint && live.window === target && live.token === selected.token && (!selected.isCurrent || selected.isCurrent()) &&
      !target.isDestroyed?.() && target.webContents && !target.webContents.isDestroyed?.() &&
      (typeof target.isVisible !== "function" || target.isVisible()) &&
      (typeof target.isMinimized !== "function" || !target.isMinimized()));
  }

  function prunePendingByWallClock() {
    const now = Date.now();
    for (const [tok, rec] of pendingDisplay) {
      const created = rec && typeof rec.createdAtWall === "number" ? rec.createdAtWall : 0;
      if (created && now - created > PENDING_DEDUP_TTL_MS) {
        try {
          if (typeof rec.resolve === "function") rec.resolve("UNCERTAIN");
        } catch {
          pendingDisplay.delete(tok);
        }
      }
    }
  }

  function leaseAckAllowed(pending) {
    // First-line defense before scheduler post-await canCreditDisplay.
    // Use controller gate/clock (scheduler does not export them). Fail closed
    // on missing meta/owner/validator or any exception — never trust renderer self-report.
    if (!pending) return false;
    if (pending.signal && pending.signal.aborted) return false;
    const meta = pending.lease;
    if (!meta || typeof meta !== "object") return false;
    const ownerId = pending.ownerJobId != null ? pending.ownerJobId : meta.id;
    if (ownerId == null) return false;
    try {
      if (!gate || typeof gate.getLease !== "function" || typeof gate.valid !== "function") {
        return false;
      }
      const live = gate.getLease();
      if (!live || live.id == null) return false;
      if (live.id !== ownerId) return false;
      if (meta.id != null && live.id !== meta.id) return false;
      // Real gate.valid checks ID / TTL / epochs against live captureSnapshot.
      if (!gate.valid(meta)) return false;
      if (clock && meta.expiresAtMono != null) {
        const now = clock.now();
        if (!now || typeof now.monoMs !== "number") return false;
        if (now.monoMs > meta.expiresAtMono) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  const renderer = deps.renderer || {
    async showSpeech(payload) {
      const token = payload.token;
      const waitMs = deps.displayAckTimeoutMs || 8_000;
      const presentation = payload.presentation === undefined ? selectPresentation() : payload.presentation;
      if (!presentationAvailable(presentation) || (payload.canPresent && !payload.canPresent())) {
        return { status: "NOT_SHOWN", token };
      }
      const target = presentation.window;
      const wc = target.webContents;
      // Scheduler-authored lease is authoritative; renderer-reported lease is not.
      const leaseMeta = payload && payload.lease ? payload.lease : null;
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (status) => {
          if (settled) return;
          settled = true;
          clearTimeoutFn(timer);
          pendingDisplay.delete(token);
          resolve({ status, token });
        };
        const timer = setTimeoutFn(() => {
          // Timeout: revoke token and clear pending; tell renderer to tombstone.
          try {
            if (wc && !wc.isDestroyed?.()) {
              wc.send("autonomy-display-cancel", {
                token,
                reason: "timeout",
              });
            }
          } catch {
            /* ignore */
          }
          finish("UNCERTAIN");
        }, waitMs);
        pendingDisplay.set(token, {
          resolve: (status) => finish(status),
          payload,
          presentation,
          target,
          webContents: wc,
          webContentsId: typeof wc.id === "number" ? wc.id : null,
          lease: leaseMeta,
          ownerJobId: leaseMeta && leaseMeta.id != null ? leaseMeta.id : null,
          createdAtWall: Date.now(),
          signal: payload && payload.signal ? payload.signal : null,
        });
        try {
          wc.send("autonomy-display", {
            kind: payload.kind,
            text: payload.text,
            token,
            topicId: payload.topicId || null,
          });
        } catch {
          finish("UNCERTAIN");
        }
      });
    },
    cancelDisplay({ token, reason } = {}) {
      const pending = token ? pendingDisplay.get(token) : null;
      if (pending && typeof pending.resolve === "function") {
        pending.resolve("NOT_SHOWN");
      } else if (token) {
        pendingDisplay.delete(token);
      }
      try {
        const wc = pending?.webContents;
        if (wc && !wc.isDestroyed?.()) {
          wc.send("autonomy-display-cancel", {
            token: token || null,
            reason: reason || "abort",
          });
        }
      } catch {
        /* ignore */
      }
      return { ok: true };
    },
  };

  const modelTransport =
    deps.transport ||
    createAutonomyModel({
      getSettings: () => deps.loadSettings() || {},
      now: () => clock.now(),
      getModelContext:
        typeof deps.getModelContext === "function"
          ? deps.getModelContext
          : ctx => autonomyContext.getModelContext(ctx),
      request: deps.request,
      captureScreen: deps.captureScreen,
      notifyCapture: deps.notifyCapture,
      getOwnerSnapshot: () => gate.captureSnapshot(),
    });
  const transport = deps.modelTurn && !deps.transport ? {
    ...modelTransport,
    decide(ctx, options = {}) {
      let sent = false;
      return deps.modelTurn({ pack: deps.currentPack(), settings: deps.loadSettings(),
        signal: options.signal, isTurnCurrent: options.canProceed }, behaviorRecord =>
        modelTransport.decide(ctx, { ...options, behaviorRecord, beforeRequest: meta => {
          options.beforeRequest?.(meta); sent = true;
        } }), () => sent);
    },
  } : modelTransport;

  function readSettings() {
    const s = deps.loadSettings() || {};
    const key =
      typeof deps.hasModelKey === "function"
        ? deps.hasModelKey(s)
        : Boolean(s.deepseekEnabled && s.deepseekApiKey);
    const enabled = autonomyOn(s);
    return {
      autonomyEnabled: enabled,
      lifeStream: enabled,
      modelAutonomy: enabled,
      memoryEnabled: s.memoryEnabled === true,
      visionEnabled: s.visionEnabled === true,
      hasModelKey: Boolean(key),
    };
  }

  const diaryHook =
    deps.diaryHook ||
    (typeof deps.createDiaryHook === "function"
      ? deps.createDiaryHook({
          clock,
          gate,
          budget,
          userData: userDataPath,
          loadSettings: deps.loadSettings,
          listRoles: deps.listRoles,
          loadWriterPack: deps.loadWriterPack,
          transport: deps.diaryTransport || null,
        })
      : deps.listRoles && deps.loadWriterPack
        ? createDiaryHook({
            clock,
            gate,
            budget,
            userData: userDataPath,
            loadSettings: deps.loadSettings,
            listRoles: deps.listRoles,
            loadWriterPack: deps.loadWriterPack,
            transport: deps.diaryTransport || null,
          })
        : null);

  const autonomyContext =
    deps.context ||
    createAutonomyContext({
      loadSettings: deps.loadSettings,
      currentPack:
        typeof deps.currentPack === "function"
          ? deps.currentPack
          : () => {
              try {
                return require("./state").currentPack();
              } catch {
                return null;
              }
            },
      userData: deps.userData,
      clock,
      agent: deps.agent || (() => {
        try {
          return require("../lib/agent");
        } catch {
          return null;
        }
      })(),
      memory: deps.memory || (() => {
        try {
          return require("../lib/memory");
        } catch {
          return null;
        }
      })(),
      createDiaryStore:
        deps.createDiaryStore ||
        ((ud, roleId) => {
          try {
            return require("../lib/diary-store").createDiaryStore(ud, roleId);
          } catch {
            return { getState: () => ({ roleGeneration: 1 }) };
          }
        }),
      diaryHook,
    });

  const scheduler = createAutonomyScheduler({
    clock,
    gate,
    budget,
    getTopics,
    transport,
    renderer,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    pollMs: deps.pollMs || 15_000,
    onFixedDecision: deps.onFixedDecision,
    getSettings: readSettings,
    getContext: deps.getContext || autonomyContext.getContext,
    diaryHook,
    getPresentation: typeof deps.getPresentation === "function" ? selectPresentation : undefined,
    recordAutonomySpeech: deps.recordAutonomySpeech || (record => {
      const owner = record.owner, live = (deps.getContext || (() => autonomyContext.getContext()))();
      const pack = (deps.currentPack || (() => { try { return require("./state").currentPack(); } catch { return null; } }))();
      if (!owner?.roleId || pack?.id !== owner.roleId ||
          ["roleId", "sessionId", "memoryEpoch", "sourceVersion", "roleGeneration"].some(key => live?.[key] !== owner[key])) return;
      const agent = deps.agent || require("../lib/agent");
      if (owner.sessionId !== `s${agent.sessionVersion(owner.roleId)}`) return;
      const time = record.at;
      require("../lib/chat-log").appendChatRow(userDataPath, owner.roleId, "bot", record.text, {
        source: "autonomy", display_status: record.displayStatus, endpoint: record.endpoint,
        at: time.utcIso, timezone: time.timezone, event_date: time.localDate,
      });
    }),
  });

  let notificationTimer = null;
  let lastNotification = { queried: false, ok: false, state: "blocked", raw: null, failure: "not-read" };
  let diaryBackfill = null;
  let started = false;
  let screenLocked = false, suspended = false, restoredAt = -Infinity;
  let idleEpoch = 0;
  const cleanups = [];

  function refreshNotificationState() {
    if (deps.isUpdating?.()) return;
    const result = notification.read();
    const state = result.state || "blocked";
    lastNotification = {
      queried: true,
      ok: result.ok === true,
      state,
      raw: Number.isInteger(result.raw) ? result.raw : null,
      failure: result.ok === false
        ? /cannot find module.*koffi|node_module_version|module did not self-register/i.test(String(result.error || ""))
          ? "dependency-unavailable" : "query-failed"
        : null,
    };
    if (state === "fullscreen" || state === "busy" || state === "presentation") {
      scheduler.notifyUserNotificationState(state);
    } else if (state === "quiet" || state === "blocked") {
      scheduler.notifyQuietBlocked(true);
      scheduler.notifyFullscreen(false);
    } else if (state === "accepts" || state === "app") {
      scheduler.notifyQuietBlocked(false);
      scheduler.notifyFullscreen(false);
    } else if (state === "not-present") {
      // Locked / away — treat like lock for speech; keep standby blocked via quietBlocked.
      scheduler.notifyQuietBlocked(true);
      scheduler.notifyLock(true);
    }
    if (state !== "not-present") {
      // Clear lock only when we positively know user is present-ish.
      if (state === "accepts" || state === "app") {
        scheduler.notifyLock(false);
      }
    }
  }

  function bindPowerMonitor() {
    if (!powerMonitor || typeof powerMonitor.on !== "function") return;
    // We can start during a lock or sleep and miss its leading event. Carry
    // every restoration on the normal gate update, without waking it twice.
    function restored() {
      restoredAt = performance.now();
      idleEpoch++;
    }
    const onLock = () => {
      screenLocked = true;
      clock.onUnlock?.(); // will be re-armed on unlock; mark lock now
      scheduler.notifyLock(true);
      scheduler.notifyActivity("lock");
    };
    const onUnlock = () => {
      screenLocked = false;
      restored();
      clock.onUnlock();
      scheduler.notifyLock(false);
    };
    const onSuspend = () => {
      suspended = true;
      scheduler.notifyBusy("suspend", true);
      scheduler.notifyActivity("suspend");
    };
    const onResume = () => {
      suspended = false;
      restored();
      clock.onResume();
      deps.onResume?.();
      scheduler.notifyBusy("suspend", false);
    };
    powerMonitor.on("lock-screen", onLock);
    powerMonitor.on("unlock-screen", onUnlock);
    powerMonitor.on("suspend", onSuspend);
    powerMonitor.on("resume", onResume);
    cleanups.push(() => {
      try {
        powerMonitor.removeListener?.("lock-screen", onLock);
        powerMonitor.removeListener?.("unlock-screen", onUnlock);
        powerMonitor.removeListener?.("suspend", onSuspend);
        powerMonitor.removeListener?.("resume", onResume);
      } catch {
        /* ignore */
      }
    });
  }

  function bindIpc() {
    if (!ipcMain || typeof ipcMain.handle !== "function") return;
    const onAck = (evt, payload) => {
      prunePendingByWallClock();
      const token = payload && payload.token;
      let status = payload && payload.status;
      const pending = token ? pendingDisplay.get(token) : null;
      if (!pending) return { ok: false, error: "no-pending" };
      // The immutable dispatch owner is the only allowed sender, regardless of
      // which surface is currently selected. A replacement window cannot ack it.
      if (!evt || evt.sender !== pending.webContents || pending.webContents?.isDestroyed?.() ||
          (evt.senderFrame && evt.senderFrame !== evt.sender.mainFrame)) {
        return { ok: false, error: "ack-source" };
      }
      if (pending.payload && pending.payload.token && pending.payload.token !== token) {
        return { ok: false, error: "token-mismatch" };
      }
      // Ack must come from the same webContents that owned the pending dispatch.
      if (pending.webContents && evt.sender !== pending.webContents) {
        return { ok: false, error: "ack-owner" };
      }
      if (status === "DISPLAYED") {
        if (!presentationAvailable(pending.presentation) ||
            (pending.payload.canPresent && !pending.payload.canPresent())) {
          status = "NOT_SHOWN";
        } else if (!leaseAckAllowed(pending)) {
          // Expired / wrong epoch / aborted: do not resolve as DISPLAYED for a new job.
          status = "UNCERTAIN";
        }
      }
      if (typeof pending.resolve === "function") {
        if (status === "DISPLAYED" || status === "NOT_SHOWN") {
          pending.resolve(status);
        } else {
          pending.resolve("UNCERTAIN");
        }
      }
      return scheduler.onDisplayAck(payload || {});
    };
    const onBusy = (_evt, payload) => {
      if (!payload || !payload.name) return { ok: false };
      scheduler.notifyBusy(String(payload.name), Boolean(payload.on));
      return { ok: true };
    };
    const onActivity = (_evt, payload) => {
      scheduler.notifyActivity(payload && payload.kind);
      return { ok: true };
    };
    ipcMain.handle("autonomy-display-ack", onAck);
    ipcMain.handle("autonomy-set-busy", onBusy);
    ipcMain.handle("autonomy-activity", onActivity);
    cleanups.push(() => {
      try {
        ipcMain.removeHandler?.("autonomy-display-ack");
        ipcMain.removeHandler?.("autonomy-set-busy");
        ipcMain.removeHandler?.("autonomy-activity");
      } catch {
        /* ignore */
      }
    });
  }

  function start() {
    if (started) return getStatus();
    started = true;
    try {
      autonomyContext.invalidate();
      autonomyContext.syncGateIdentity(gate);
      autonomyContext.ensureAnchorsIfNeeded();
    } catch {
      /* identity sync best-effort */
    }
    bindPowerMonitor();
    bindIpc();
    refreshNotificationState();
    notificationTimer = setIntervalFn(() => {
      try {
        refreshNotificationState();
      } catch {
        /* keep running */
      }
    }, deps.notificationPollMs || 5_000);
    cleanups.push(() => {
      if (notificationTimer != null) {
        clearIntervalFn(notificationTimer);
        notificationTimer = null;
      }
    });
    if (gate.onLocalChanged) cleanups.push(gate.onLocalChanged(status =>
      deps.onTreeGateChanged?.({ ...status, powerBlocked: screenLocked || suspended, idleEpoch })));
    scheduler.start();
    startDiaryBackfill();
    return getStatus();
  }

  function readDiaryModelSettings() {
    const settings = deps.loadSettings() || {};
    return {
      connection: settings.modelConnection,
      enabled: settings.deepseekEnabled,
      apiKey: settings.deepseekApiKey,
      baseUrl: settings.deepseekBaseUrl,
      model: settings.deepseekModel,
    };
  }

  /** Every launch checks for unwritten diaries once, in the background. */
  function startDiaryBackfill() {
    if (!diaryHook || typeof diaryHook.tryAdvance !== "function" || deps.diaryStartupBackfill === false) return;
    const backfill = createDiaryStartupBackfill({
      hook: diaryHook,
      readSettings,
      setTimeout: setTimeoutFn,
      clearTimeout: clearTimeoutFn,
      advanceContext: { clock, gate, budget },
      isUpdating: deps.isUpdating,
      captureModel: readDiaryModelSettings,
      isModelCurrent: model => isDeepStrictEqual(model, readDiaryModelSettings()),
      ...(deps.diaryStartupBackfill || {}),
    });
    diaryBackfill = backfill;
    backfill.start();
    cleanups.push(() => backfill.stop());
  }

  function stop() {
    if (!started) return getStatus();
    started = false;
    scheduler.stop();
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    for (const [, p] of pendingDisplay) {
      try {
        p.resolve("NOT_SHOWN");
      } catch {
        /* ignore */
      }
    }
    pendingDisplay.clear();
    return getStatus();
  }

  function getStatus() {
    return {
      started,
      notificationTimer: notificationTimer != null,
      notification: { ...lastNotification },
      scheduler: scheduler.getStatus(),
      diaryBackfill: diaryBackfill ? diaryBackfill.getStatus() : null,
      pendingDisplay: pendingDisplay.size,
    };
  }

  const api = {
    start,
    readSystemIdleSeconds() {
      if (!started || screenLocked || suspended) return null;
      try {
        const seconds = powerMonitor?.getSystemIdleTime?.();
        // Some wakeups have no input. Ignore a counter still spanning lock/suspend.
        return Number.isSafeInteger(seconds) && seconds >= 0 && seconds * 1000 <= performance.now() - restoredAt
          ? seconds : null;
      } catch { return null; }
    },
    stop() {
      const st = stop();
      if (activeController === api) activeController = null;
      return st;
    },
    getStatus,
    scheduler,
    gate,
    clock,
    budget,
    get topics() { return getTopics(); },
    transport,
    context: autonomyContext,
    diaryHook,
    abortDiaryBackfill: () => diaryBackfill?.cancel(),
    abortDailyEvents: deps.abortDailyEvents,
    notifyBusy: (...a) => scheduler.notifyBusy(...a),
    notifyPresentationChanged: () => scheduler.notifyPresentationChanged(),
    beginUserTask: (...a) => scheduler.beginUserTask(...a),
    endUserTask: (...a) => scheduler.endUserTask(...a),
    notifyActivity: (...a) => scheduler.notifyActivity(...a),
    /** Test seam: resolve a pending display token. */
    resolveDisplay(token, status) {
      const pending = pendingDisplay.get(token);
      if (!pending) return false;
      pending.resolve(status || "DISPLAYED");
      return true;
    },
    /** Test seam: default topic renderer. */
    renderer,
    /** Test seam: pending display map size. */
    pendingDisplayCount() {
      return pendingDisplay.size;
    },
  };
  return api;
}

/** Boot entry: construct from app state helpers and start. */
function startAutonomyFromBoot(appDeps) {
  const controller = createAutonomyController({ ...appDeps,
    onTreeGateChanged: status => require("./pet-space-runtime").getActive()?.tree?.setLocalGate(status),
  });
  activeController = controller;
  require("./pet-space-runtime").getActive()?.quiet?.bindController(controller);
  controller.start();
  return controller;
}

function getActiveController() {
  return activeController;
}

/** Safe main-process busy signal for voice/compose/ipc call sites. */
function notifyBusy(name, on) {
  try {
    if (activeController && typeof activeController.notifyBusy === "function") {
      activeController.notifyBusy(name, on);
    }
  } catch {
    /* autonomy not ready */
  }
}

/** Counted user-task busy (chat/voice). Returns token or null if autonomy down. */
function beginUserTask(name, uniqueId) {
  try {
    if (activeController && typeof activeController.beginUserTask === "function") {
      return activeController.beginUserTask(name, uniqueId);
    }
    if (activeController && activeController.scheduler && typeof activeController.scheduler.beginUserTask === "function") {
      return activeController.scheduler.beginUserTask(name, uniqueId);
    }
  } catch {
    /* autonomy not ready */
  }
  return null;
}

function endUserTask(token) {
  try {
    if (!token) return { ok: false, released: false };
    if (activeController && typeof activeController.endUserTask === "function") {
      return activeController.endUserTask(token);
    }
    if (activeController && activeController.scheduler && typeof activeController.scheduler.endUserTask === "function") {
      return activeController.scheduler.endUserTask(token);
    }
  } catch {
    /* autonomy not ready */
  }
  return { ok: false, released: false };
}

function notifyActivity(kind) {
  try {
    if (activeController && typeof activeController.notifyActivity === "function") {
      activeController.notifyActivity(kind);
    }
  } catch {
    /* autonomy not ready */
  }
}


function notifySettingsSaved(prev, next) {
  try {
    const ctl = activeController;
    if (!ctl) return;
    const ctx = ctl.context;
    if (ctx) ctx.invalidate();

    const hashApiKey = (s) => {
      const raw =
        s && typeof s.deepseekApiKey === "string" ? s.deepseekApiKey.trim() : "";
      if (!raw) return "";
      return crypto.createHash("sha256").update(raw).digest("hex");
    };

    const readFlags = s => ({
      lifeStream: autonomyOn(s),
      memoryEnabled: s?.memoryEnabled === true,
      visionEnabled: s?.visionEnabled === true,
      autonomyScreenEnabled: autonomyScreenAllowed(s),
      packId: s?.packId,
      hasModelKey: s?.deepseekEnabled === true && Boolean(hashApiKey(s)),
      keyFingerprint: hashApiKey(s),
      baseUrl: s?.deepseekBaseUrl,
      model: s?.deepseekModel,
      visionModel: s?.visionModel,
    });

    const flagsPrev = readFlags(prev);
    const flagsNext = readFlags(next);

    // Replacing a key or revoking screen access invalidates the current topic.
    const keyChanged =
      flagsPrev.keyFingerprint &&
      flagsNext.keyFingerprint &&
      flagsPrev.keyFingerprint !== flagsNext.keyFingerprint;
    const keyCleared = flagsPrev.hasModelKey && !flagsNext.hasModelKey;
    const visionRevoked = (flagsPrev.visionEnabled && !flagsNext.visionEnabled) ||
      (flagsPrev.autonomyScreenEnabled && !flagsNext.autonomyScreenEnabled);
    const lifeOff = flagsPrev.lifeStream && !flagsNext.lifeStream;
    const endpointChanged =
      (flagsPrev.baseUrl !== flagsNext.baseUrl ||
        flagsPrev.model !== flagsNext.model || flagsPrev.visionModel !== flagsNext.visionModel ||
        !isDeepStrictEqual(prev?.modelConnection, next?.modelConnection)) &&
      (flagsPrev.hasModelKey || flagsNext.hasModelKey);

    if (lifeOff) ctl.abortDailyEvents?.("life-off");
    if (keyChanged || keyCleared || endpointChanged || lifeOff || (flagsPrev.memoryEnabled && !flagsNext.memoryEnabled)) {
      ctl.abortDiaryBackfill();
    }
    if (keyChanged || keyCleared || visionRevoked || lifeOff || endpointChanged) {
      ctl.scheduler &&
        ctl.scheduler.abortInFlight &&
        ctl.scheduler.abortInFlight(
          keyChanged
            ? "key-replace"
            : keyCleared
              ? "key-off"
              : visionRevoked
                ? "vision-off"
                : lifeOff
                  ? "life-off"
                  : "endpoint-change"
        );
    }

    if (flagsNext.lifeStream && flagsNext.hasModelKey && flagsNext.memoryEnabled) {
      try {
        ctx && ctx.ensureAnchorsIfNeeded();
      } catch {
        /* ignore */
      }
    }
    if (flagsPrev.memoryEnabled && !flagsNext.memoryEnabled) {
      ctl.scheduler && ctl.scheduler.abortInFlight && ctl.scheduler.abortInFlight("memory-off");
      if (ctl.gate && typeof ctl.gate.bumpMemoryEpoch === "function") ctl.gate.bumpMemoryEpoch();
    }
    if ((prev?.activeRoleId ?? flagsPrev.packId) !== (next?.activeRoleId ?? flagsNext.packId)) {
      notifyRoleChanged(flagsNext.packId);
      return;
    }
    try {
      ctx && ctx.syncGateIdentity(ctl.gate);
    } catch {
      /* ignore */
    }
  } catch {
    /* autonomy not ready */
  }
}

function notifyRoleChanged(roleId) {
  require("./scheduled-events").cancel("role-change", roleId);
  try { require("./ipc").invalidateChat?.("role-change"); } catch (_) {}
  try {
    const ctl = activeController;
    if (!ctl) return;
    if (ctl.context) ctl.context.invalidate();
    if (ctl.scheduler && typeof ctl.scheduler.abortInFlight === "function") {
      ctl.scheduler.abortInFlight("role-change");
    }
    try {
      ctl.context && ctl.context.syncGateIdentity(ctl.gate);
      // The actual active role may be the fallback, independent of the stored packId.
      ctl.scheduler?.applyAutonomySwitches?.();
    } catch {
      /* ignore */
    }
    if (ctl.context && typeof ctl.context.ensureAnchorsIfNeeded === "function") {
      ctl.context.ensureAnchorsIfNeeded();
    }
    void roleId;
  } catch {
    /* autonomy not ready */
  }
}

function notifyMemoryChanged(roleId) {
  try {
    const ctl = activeController;
    if (!ctl) return;
    if (ctl.context) ctl.context.invalidate();
    if (ctl.scheduler && typeof ctl.scheduler.abortInFlight === "function") {
      ctl.scheduler.abortInFlight("memory-change");
    }
    if (ctl.gate && typeof ctl.gate.bumpMemoryEpoch === "function") {
      ctl.gate.bumpMemoryEpoch();
    }
    // Per-role writer memoryRev on disk (shared across runtime instances).
    if (roleId) {
      try {
        const hook = ctl.diaryHook;
        const rt = hook && typeof hook._getRuntime === "function" ? hook._getRuntime() : null;
        if (rt && typeof rt.bumpWriterMemoryRev === "function") {
          rt.bumpWriterMemoryRev(roleId);
        }
      } catch {
        /* ignore */
      }
    }
    try {
      ctl.context && ctl.context.syncGateIdentity(ctl.gate);
    } catch {
      /* ignore */
    }
  } catch {
    /* autonomy not ready */
  }
}

function clearActiveController(controller) {
  if (!controller || activeController === controller) activeController = null;
}

module.exports = {
  createAutonomyController,
  startAutonomyFromBoot,
  getActiveController,
  notifyBusy,
  beginUserTask,
  endUserTask,
  notifyActivity,
  notifySettingsSaved,
  notifyRoleChanged,
  notifyMemoryChanged,
  clearActiveController,
};
