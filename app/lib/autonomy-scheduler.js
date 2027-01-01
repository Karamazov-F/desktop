"use strict";

const { normalizePlan } = require("./autonomy-plan");

const QUIET_MS = 1_200_000;
const DEFAULT_POLL_MS = 15_000;
// Kept for unsuccessful topic delivery and diary attempts on the fixed-event clock.
const RETRY_MS = 5 * 60_000;
const MAX_DISPLAY_RETRY_MS = 12 * 60_000;
const IDENTITY_KEYS = ["roleId", "sessionId", "memoryEpoch", "sourceVersion", "roleGeneration"];

function createAutonomyScheduler(options = {}) {
  const clock = options.clock;
  const gate = options.gate;
  if (!clock || typeof clock.isQuietSatisfied !== "function") {
    throw new Error("AutonomyScheduler requires clock");
  }
  if (!gate || typeof gate.reserve !== "function") {
    throw new Error("AutonomyScheduler requires gate");
  }

  const budget = options.budget || null;
  const getTopics = options.getTopics || (() => options.topics || null);
  const transport = options.transport || null;
  const renderer = options.renderer || null;
  const diaryHook = options.diaryHook || null;
  const getPresentation = typeof options.getPresentation === "function" ? options.getPresentation : null;
  function selectPresentation() {
    if (!getPresentation) return undefined; // Legacy injected renderers keep the pet path.
    try {
      const selected = getPresentation();
      return selected && ["pet", "wallpaper"].includes(selected.endpoint) && selected.window
        ? { ...selected } : null;
    } catch { return null; }
  }
  function presentationCurrent(selected) {
    if (!getPresentation) return true;
    if (!selected) return false;
    const live = selectPresentation(), win = selected.window;
    return Boolean(live && live.endpoint === selected.endpoint && live.window === win && live.token === selected.token && (!selected.isCurrent || selected.isCurrent()) &&
      !win.isDestroyed?.() && !win.webContents?.isDestroyed?.() &&
      (typeof win.isVisible !== "function" || win.isVisible()) &&
      (typeof win.isMinimized !== "function" || !win.isMinimized()));
  }
  function canPresent(lease) {
    return Boolean(isCurrentJob(lease.id) && !inFlight.presentationCancelled &&
      presentationCurrent(inFlight.presentation));
  }
  function displayOwnership(lease) {
    return { presentation: inFlight?.lease?.id === lease.id ? inFlight.presentation : null,
      canPresent: () => canPresent(lease) && gate.valid(lease) };
  }
  function notifyPresentationChanged() {
    const selected = selectPresentation(), available = presentationCurrent(selected);
    if (available && (!presentationWasAvailable || selected?.endpoint !== observedPresentation?.endpoint ||
        selected?.window !== observedPresentation?.window || selected?.token !== observedPresentation?.token)) resetDisplayRetry();
    observedPresentation = selected;
    presentationWasAvailable = available;
    if (!inFlight || !inFlight.presentation || presentationCurrent(inFlight.presentation)) return;
    inFlight.presentationCancelled = true;
    if (inFlight.displayToken) renderer?.cancelDisplay?.({ token: inFlight.displayToken, reason: "presentation-unavailable" });
  }
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : DEFAULT_POLL_MS;
  const getSettings =
    typeof options.getSettings === "function"
      ? options.getSettings
      : () => ({
          lifeStream: true,
          modelAutonomy: false,
          memoryEnabled: false,
          visionEnabled: false,
          hasModelKey: false,
        });
  const getContext =
    typeof options.getContext === "function"
      ? options.getContext
      : () => ({
          roleId: "role-a",
          sessionId: "sess-1",
          memoryEpoch: 1,
          sourceVersion: 1,
          roleGeneration: 1,
        });

  let running = false;
  let pollTimer = null;
  let inFlight = null; // { abort, lease, kind }
  let retryTopicAtMono = 0, retryDiaryAtMono = 0;
  let displayFailures = 0, retryDisplayAtMono = 0;
  let observedPresentation = selectPresentation();
  let presentationWasAvailable = presentationCurrent(observedPresentation);
  let tickSeq = 0;
  const log = [];

  function resetDisplayRetry() {
    if (displayFailures && retryTopicAtMono <= retryDisplayAtMono) retryTopicAtMono = 0;
    displayFailures = 0; retryDisplayAtMono = 0;
  }
  function noteDisplayResult(status) {
    if (status === "DISPLAYED") { resetDisplayRetry(); return; }
    if (!["NOT_SHOWN", "UNCERTAIN"].includes(status)) return;
    displayFailures = Math.min(displayFailures + 1, 32);
    const delay = Math.min(MAX_DISPLAY_RETRY_MS, RETRY_MS * 2 ** (displayFailures - 1));
    retryDisplayAtMono = clock.now().monoMs + delay;
    pushLog({ type: "display-retry", status, failures: displayFailures, delayMs: delay });
  }
  function pushLog(entry) {
    log.push({ ...entry, at: clock.now().monoMs });
    if (log.length > 200) log.shift();
  }

  function syncBudgetIntoGate() {
    if (!budget || typeof budget.remaining !== "function") return;
    const today = clock.localDate();
    try {
      const left = budget.remaining(today);
      gate.setBudgetRemaining(left);
    } catch {
      gate.setBudgetRemaining(0);
    }
  }

  function clearPoll() {
    if (pollTimer != null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
  }

  function clearInFlightIf(jobId) {
    if (inFlight && inFlight.lease && inFlight.lease.id === jobId) {
      inFlight = null;
      return true;
    }
    return false;
  }

  function isCurrentJob(jobId) {
    return Boolean(inFlight && inFlight.lease && inFlight.lease.id === jobId);
  }

  /** True only when this job still owns inFlight, signal is live, and gate lease is valid. */
  function canCreditDisplay(lease) {
    if (!lease || !isCurrentJob(lease.id)) return false;
    if (inFlight && inFlight.abort && inFlight.abort.signal && inFlight.abort.signal.aborted) {
      return false;
    }
    if (!gate.valid(lease) || !canPresent(lease)) return false;
    return true;
  }

  /** Lease descriptor for main pending records (scheduler-authored; not renderer-reported). */
  function leaseDispatchMeta(lease, extra = {}) {
    if (!lease) return null;
    return {
      id: lease.id,
      expiresAtMono: lease.expiresAtMono,
      ttlMs: lease.ttlMs,
      reservedAtMono: lease.reservedAtMono,
      snapshot: lease.snapshot ? { ...lease.snapshot } : null,
      ...extra,
    };
  }

  /**
   * Abort current in-flight job. If onlyJobId is set, ignore when a newer job owns inFlight
   * (old catch/finally must not kill the new job).
   */
  function abortInFlight(reason, onlyJobId) {
    if (reason === "role-change" && onlyJobId == null) {
      resetDisplayRetry();
      retryTopicAtMono = retryDiaryAtMono = 0;
    }
    if (!inFlight) return null;
    if (onlyJobId != null && inFlight.lease && inFlight.lease.id !== onlyJobId) {
      return null;
    }
    const cur = inFlight;
    inFlight = null;
    try {
      if (cur.abort && typeof cur.abort.abort === "function") cur.abort.abort(reason || "abort");
    } catch {
      /* ignore */
    }
    // Cancel pending renderer delivery for this job (token set while awaiting DISPLAYED).
    if (cur.displayToken && renderer && typeof renderer.cancelDisplay === "function") {
      try {
        renderer.cancelDisplay({ token: cur.displayToken, reason: reason || "abort" });
      } catch {
        /* ignore */
      }
    }
    if (cur.lease) {
      try {
        gate.cancel(cur.lease);
      } catch {
        /* ignore */
      }
    }
    pushLog({ type: "abort", reason: reason || null, kind: cur.kind || null, jobId: cur.lease?.id || null });
    return cur;
  }

  function schedulePoll() {
    clearPoll();
    if (!running) return;
    pollTimer = setTimer(() => {
      pollTimer = null;
      Promise.resolve()
        .then(() => tick("poll"))
        .catch((err) => pushLog({ type: "tick-error", error: String(err && err.message || err) }))
        .finally(() => {
          if (running) schedulePoll();
        });
    }, pollMs);
  }

  function start() {
    if (running) return getStatus();
    running = true;
    clock.onStartup();
    const topics = getTopics();
    if (topics && typeof topics.recoverAfterRestart === "function") {
      try {
        topics.recoverAfterRestart(clock.localDate());
      } catch {
        /* ignore */
      }
    }
    syncBudgetIntoGate();
    schedulePoll();
    pushLog({ type: "start" });
    return getStatus();
  }

  function stop() {
    if (!running) return getStatus();
    running = false;
    clearPoll();
    abortInFlight("stop");
    pushLog({ type: "stop" });
    return getStatus();
  }

  function isRunning() {
    return running;
  }

  function timersRegistered() {
    return {
      poll: pollTimer != null,
      running,
    };
  }

  async function executeTopic(plan, lease) {
    const topics = getTopics();
    if (!topics) {
      gate.finish(lease);
      return { ok: false, reason: "no-topic-service" };
    }
    if (topics.pauseSpeech && topics.pauseSpeech()) {
      gate.finish(lease);
      return { ok: false, reason: "speech-paused" };
    }
    const today = clock.localDate();
    if (!topics.topicDue(today)) {
      gate.finish(lease);
      return { ok: false, reason: "topic-not-due" };
    }
    const leaseMeta = {
      ...lease.snapshot,
      expiresAtMono: lease.expiresAtMono,
      ttlMs: lease.ttlMs,
      reservedAtMono: lease.reservedAtMono,
      todayYmd: today,
    };
    const prepared = topics.prepare(
      {
        text: plan.text,
        basis_refs: plan.basis_refs,
        topic_fingerprint: plan.topic_fingerprint,
      },
      leaseMeta
    );
    const dispatched = topics.markDispatched(prepared.topic_id);
    if (!dispatched.ok) {
      gate.finish(lease);
      return { ok: false, reason: dispatched.error || "dispatch-failed" };
    }
    const token = prepared.topic_id;
    if (inFlight && inFlight.lease && inFlight.lease.id === lease.id) {
      inFlight.displayToken = token;
    }
    let shown = { status: "UNCERTAIN" };
    if (renderer && typeof renderer.showSpeech === "function") {
      shown = await renderer.showSpeech({
        ...displayOwnership(lease),
        kind: "topic",
        text: plan.text,
        token,
        topicId: prepared.topic_id,
        lease: leaseDispatchMeta(lease, { todayYmd: leaseMeta.todayYmd }),
        signal: inFlight && inFlight.lease && inFlight.lease.id === lease.id ? inFlight.abort?.signal : null,
      });
    }
    if (inFlight && inFlight.lease && inFlight.lease.id === lease.id && inFlight.displayToken === token) {
      inFlight.displayToken = null;
    }
    if (topics !== getTopics()) {
      // Reopening that role recovers its dispatched lease. An old callback must
      // never overwrite the recovered state, even after switching back.
      return { ok: false, kind: "topic", status: "UNCERTAIN", token, reason: "stale-display" };
    }
    if (shown && shown.status === "DISPLAYED" && canCreditDisplay(lease)) {
      // Account on main-process natural day at ack time (not proposal-generation day).
      const ackToday = clock.localDate();
      topics.ackDisplayed(prepared.topic_id, { todayYmd: ackToday, lease: leaseMeta });
      gate.markActivity("topic-spoken");
      gate.finish(lease);
      pushLog({ type: "topic-displayed", token });
      return { ok: true, kind: "topic", status: "DISPLAYED", token };
    }
    if (shown && shown.status === "DISPLAYED") {
      // Stale topic DISPLAYED must not markActivity / ackDisplayed.
      topics.markUncertain(prepared.topic_id);
      if (isCurrentJob(lease.id)) gate.finish(lease);
      pushLog({ type: "topic-stale-displayed", token });
      return { ok: false, kind: "topic", status: "UNCERTAIN", token, reason: "stale-display" };
    }
    if (shown && shown.status === "NOT_SHOWN") {
      topics.ackNotShown(prepared.topic_id, { lease: leaseMeta });
      if (isCurrentJob(lease.id)) gate.finish(lease);
      pushLog({ type: "topic-not-shown", token });
      return { ok: false, kind: "topic", status: "NOT_SHOWN", token };
    }
    topics.markUncertain(prepared.topic_id);
    if (isCurrentJob(lease.id)) gate.finish(lease);
    pushLog({ type: "topic-uncertain", token });
    return { ok: false, kind: "topic", status: "UNCERTAIN", token };
  }

  function enabled(settings = getSettings()) {
    return (settings.autonomyEnabled ?? (settings.lifeStream && settings.modelAutonomy)) === true &&
      settings.hasModelKey === true;
  }

  async function tick(reason = "poll") {
    tickSeq += 1;
    if (!running && reason !== "manual") return { ok: false, reason: "not-running" };
    clock.observeClock?.();

    // The fixed-event clock also checks whether a topic or diary is due.
    // There is no periodic request to ask the model what the pet should do.
    if (!inFlight && options.onFixedDecision && await options.onFixedDecision()) return { ok: true, kind: "fixed-event" };
    if (!running && reason !== "manual") return { ok: false, reason: "not-running" };
    if (inFlight) return { ok: false, reason: "in-flight" };

    const settings = getSettings();
    if (!enabled(settings)) return { ok: false, reason: "disabled" };
    syncBudgetIntoGate();
    const checked = gate.canReserve();
    if (!checked.ok) return checked;

    const topics = getTopics();
    const now = clock.now().monoMs;
    const topicAvailable = () => topics === getTopics() && topics?.topicDue(clock.localDate()) && !topics.pauseSpeech?.();
    const topicDue = now >= Math.max(retryTopicAtMono, retryDisplayAtMono) && transport?.decide && topicAvailable();
    const diaryDue = now >= retryDiaryAtMono && settings.memoryEnabled && diaryHook?.tryAdvance;
    if (!topicDue && !diaryDue) return { ok: false, reason: "nothing-due" };

    const reserved = gate.reserve({ ttlMs: options.leaseTtlMs || 60_000 });
    if (!reserved.ok) return reserved;
    const { lease } = reserved;
    const abort = new AbortController();
    const jobId = lease.id;
    inFlight = { abort, lease, kind: topicDue ? "topic" : "diary", displayToken: null };
    const canCommit = () => isCurrentJob(jobId) && !abort.signal.aborted && gate.valid(lease) && enabled();

    try {
      if (diaryDue) {
        retryDiaryAtMono = now + RETRY_MS;
        const result = await diaryHook.tryAdvance({
          clock, gate, budget, signal: abort.signal, canCommit,
          jobSnapshot: { leaseId: jobId, kind: "diary", roleSnapshot: getContext() },
        });
        if (result?.didWork) pushLog({ type: "diary-advanced", detail: result });
        if (!canCommit()) return { ok: false, reason: "aborted" };
        syncBudgetIntoGate();
      }
      if (!topicDue) return { ok: true, kind: "diary" };

      const presentation = selectPresentation();
      if (!presentationCurrent(presentation)) return { ok: false, reason: "no-presentation" };
      inFlight.presentation = presentation;
      const base = getContext();
      if (base.forbidAutonomousPlans) return { ok: false, reason: base.forbidReason || "forbidden" };
      if (!topicAvailable() || !canCommit()) return { ok: false, reason: "aborted" };
      retryTopicAtMono = now + RETRY_MS;

      const ctx = { ...base, today: clock.localDate(), now: clock.now(), topicDue: true,
        topicAllowed: true, pauseSpeech: false, visionEnabled: Boolean(settings.visionEnabled) };
      pushLog({ type: "model-context", pauseSpeech: false, topicAllowed: true });
      const tracePlan = fields => { if (isCurrentJob(jobId)) pushLog({ type: "model-plan-fields", ...fields }); };
      const canProceed = () => canCommit() && canPresent(lease) && topicAvailable();
      let billed = false;
      function chargeBeforeRequest() {
        if (billed) return;
        if (!canProceed()) throw Object.assign(new Error("lease-invalid"), { code: "lease-invalid" });
        if (budget && !budget.tryConsume(clock.localDate(), 1).ok) {
          throw Object.assign(new Error("budget"), { code: "budget" });
        }
        billed = true;
      }

      if (transport.supportsBeforeRequest !== true) chargeBeforeRequest();
      const rawPlan = await transport.decide(ctx, { signal: abort.signal, tracePlan,
        beforeRequest: chargeBeforeRequest, canProceed });
      if (!canProceed()) return { ok: false, reason: "aborted" };

      const live = getContext();
      if (!canProceed() || live.forbidAutonomousPlans || IDENTITY_KEYS.some(key => live[key] !== base[key])) {
        return { ok: false, reason: "lease-or-identity" };
      }
      const normalized = normalizePlan(rawPlan, { topicAllowed: true });
      if (!normalized.ok) {
        pushLog({ type: "bad-plan", error: normalized.error });
        return { ok: false, reason: normalized.error };
      }
      const { plan } = normalized;
      if (plan.kind === "none") {
        if (gate.finish(lease)) clock.resetQuietTime?.("autonomy-none-complete");
        pushLog({ type: "plan-none" });
        return { ok: true, kind: "none" };
      }
      if (!billed) return { ok: false, reason: "adapter-contract", error: "beforeRequest-not-called" };

      const result = await executeTopic(plan, lease);
      if (isCurrentJob(jobId)) {
        noteDisplayResult(result.status);
        if (result.ok) retryTopicAtMono = 0;
        if (result.status && options.recordAutonomySpeech) {
          const owner = lease.snapshot, live = getContext();
          if (IDENTITY_KEYS.every(key => live[key] === owner[key])) {
            try {
              await options.recordAutonomySpeech({ text: plan.text, kind: "topic", owner,
                displayStatus: result.status, endpoint: presentation?.endpoint || "pet",
                token: result.token, at: clock.now() });
            } catch (error) { pushLog({ type: "speech-record-error", error: String(error.message || error) }); }
          }
        }
      }
      return result;
    } catch (error) {
      if (abort.signal.aborted) return { ok: false, reason: "aborted" };
      const block = ["budget", "lease-invalid"].includes(error.code);
      const reason = block ? error.code : "transport-error";
      pushLog({ type: reason, error: String(error.message || error) });
      abortInFlight(reason, jobId);
      return { ok: false, reason };
    } finally {
      if (clearInFlightIf(jobId)) gate.finish(lease);
    }
  }

  function notifyBusy(name, on) {
    gate.setBusy(name, on);
    if (on) abortInFlight("busy:" + name);
  }

  function beginUserTask(name, uniqueId) {
    const token = gate.beginUserTask(name, uniqueId);
    abortInFlight("task:" + (token && token.name));
    return token;
  }

  function endUserTask(token) {
    return gate.endUserTask(token);
  }

  function notifyActivity(kind) {
    gate.markActivity(kind);
    abortInFlight("activity:" + kind);
    const topics = getTopics();
    if (topics && typeof topics.noteUserReply === "function" && kind !== "drag") {
      // User interaction clears no-reply streak for speech pause.
      if (["chat", "voice", "click", "reply", "input"].some((k) => String(kind || "").includes(k))) {
        topics.noteUserReply();
      }
    }
  }

  function notifyLock(locked) {
    gate.setLocked(Boolean(locked));
    if (locked) abortInFlight("lock");
  }

  function notifyFullscreen(fs) {
    gate.setFullscreen(Boolean(fs));
    if (fs) abortInFlight("fullscreen");
  }

  function notifyQuietBlocked(blocked) {
    gate.setQuietBlocked(Boolean(blocked));
    if (blocked) abortInFlight("quiet-blocked");
  }

  function notifyUserNotificationState(state) {
    // Standby-only leaves the behavior tree eligible, subject to the other gates.
    const allowSpeech = state === "accepts" || state === "app";
    gate.setQuietBlocked(!allowSpeech && state !== "standby-only");
    // For game/fullscreen-like states, also mark fullscreen.
    if (state === "fullscreen" || state === "busy" || state === "presentation") {
      gate.setFullscreen(true);
    } else if (state === "accepts" || state === "app" || state === "not-present") {
      gate.setFullscreen(false);
    }
  }

  function onDisplayAck(payload) {
    // Hook for main-process IPC from pet renderer.
    if (!payload || typeof payload !== "object") return { ok: false, error: "bad-ack" };
    pushLog({ type: "display-ack", payload });
    return { ok: true };
  }

  function getStatus() {
    syncBudgetIntoGate();
    const now = clock.now(), check = gate.canReserve(), settings = getSettings();
    const remainingMs = Math.max(0, retryDisplayAtMono - now.monoMs);
    const modelBlockReason = !running ? "not-running" : !enabled(settings) ? "model-off" : inFlight ? "in-flight"
        : !check.ok ? check.reason : remainingMs ? "display-retry-wait"
          : now.monoMs < retryTopicAtMono ? "model-retry-wait" : null;
    return {
      running,
      pollTimer: pollTimer != null,
      inFlight: inFlight
        ? { kind: inFlight.kind, leaseId: inFlight.lease?.id || null }
        : null,
      tickSeq,
      displayRetry: { failures: displayFailures, retryAtMono: retryDisplayAtMono || null, remainingMs },
      gate: check,
      modelBlockReason,
      quietSatisfied: clock.isQuietSatisfied(),
      quietElapsedMs: clock.quietElapsedMs(),
      quietThresholdMs: QUIET_MS,
    };
  }

  function getLog() {
    return log.slice();
  }

  return {
    QUIET_MS,
    start,
    stop,
    isRunning,
    hasInFlight: () => Boolean(inFlight),
    timersRegistered,
    tick,
    notifyBusy,
    notifyPresentationChanged,
    beginUserTask,
    endUserTask,
    notifyActivity,
    notifyLock,
    notifyFullscreen,
    notifyQuietBlocked,
    notifyUserNotificationState,
    onDisplayAck,
    abortInFlight,
    getStatus,
    getLog,
  };
}

module.exports = { createAutonomyScheduler, QUIET_MS };
