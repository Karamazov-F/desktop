"use strict";

const { randomInt, createHash } = require("node:crypto");
const { addCivilDays, parseYmd } = require("./clock-service");
const { DECK } = require("./tarot-deck");
const { modelAvailability } = require("./model-availability");
const { toolCapability } = require("./model-capabilities");
const { t } = require("./i18n");

// A civil day, not a 24-hour subtraction: DST and the execution host's timezone
// must not change which day a user is being invited for.
function dailyCycle(time) {
  if (!time || !parseYmd(time.localDate)) throw new Error("每日占卜的本地日期无效。"); // i18n-keep: 固定事件的内部时钟诊断
  let hour = time.localHour;
  if (!Number.isInteger(hour)) {
    const utc = time.utcMs ?? Date.parse(time.utcIso);
    if (!Number.isFinite(utc) || !time.timezone) throw new Error("每日占卜的本地时间无效。"); // i18n-keep: 固定事件的内部时钟诊断
    hour = Number(new Intl.DateTimeFormat("en-GB", {
      timeZone: time.timezone, hour: "2-digit", hourCycle: "h23",
    }).format(new Date(utc)));
  }
  if (hour < 0 || hour > 23) throw new Error("每日占卜的本地时间无效。"); // i18n-keep: 固定事件的内部时钟诊断
  return hour < 5 ? addCivilDays(time.localDate, -1) : time.localDate;
}

function drawDailyCard(pick = randomInt) {
  const index = pick(DECK.length), orientation = pick(2);
  if (!Number.isInteger(index) || index < 0 || index >= DECK.length ||
      !Number.isInteger(orientation) || orientation < 0 || orientation > 1) {
    throw new Error(t("tarot.daily.draw_failed"));
  }
  const card = DECK[index];
  return { id: card.id, name: card.name, reversed: orientation === 1 };
}

function settingsKey(settings) {
  return createHash("sha256").update(JSON.stringify([
    settings.deepseekEnabled === true, settings.deepseekApiKey || "",
    settings.deepseekBaseUrl || "", settings.deepseekModel || "",
    settings.modelConnection ?? null,
    settings.autonomyEnabled !== false,
    settings.dailyTarotEnabled === true,
    settings.memoryEnabled === true,
  ])).digest("hex");
}

function ownerKey(owner) {
  return owner == null ? "" : typeof owner === "string" ? owner : JSON.stringify(owner);
}

/**
 * Fixed-event policy only. The host owns timing, display routing, model calls,
 * and synchronous record IO. No independent timer or background retry lives
 * here. Random-autonomy switches intentionally do not gate fixed events.
 */
function createDailyEvents({ now, loadSettings, loadRecord, saveRecord, eligible, userData,
  currentOwner, run, consumeNonText = () => {}, reportFailure = () => {} }) {
  let startupPending = true, stopped = false, generation = 0;
  let record, recordLoaded = false, active = null, lastAttempt = null;
  let wasEligible = false, conditionsEpoch = 0;

  function snapshot() {
    const settings = loadSettings(), time = now(), owner = currentOwner();
    return { settings, time, owner, ownerKey: ownerKey(owner),
      cycle: dailyCycle(time), settingsKey: settingsKey(settings) };
  }

  function cancel(reason = "cancelled") {
    generation += 1;
    lastAttempt = null;
    const previous = active;
    active = null;
    previous?.abort.abort(reason);
  }

  function stop() {
    stopped = true;
    cancel("stopped");
  }

  function isCurrent(job) {
    if (stopped || active !== job || job.generation !== generation || job.abort.signal.aborted) return false;
    try {
      const live = snapshot();
      return live.ownerKey === job.snapshot.ownerKey && live.cycle === job.snapshot.cycle &&
        live.settingsKey === job.snapshot.settingsKey && eligible() === true;
    } catch (_) { return false; }
  }

  function failure(error, context) {
    try { reportFailure(error, context); } catch (_) { /* reporting must not restart a failed flow */ }
    return { status: "failed", error };
  }

  function trigger(reason = "decision", { decisionId, presentation } = {}) {
    if (stopped) return Promise.resolve({ status: "skipped", reason: "stopped" });
    let snap;
    try { snap = snapshot(); } catch (error) { return Promise.resolve(failure(error)); }
    const available = Boolean(snap.ownerKey && snap.settings.autonomyEnabled !== false &&
      modelAvailability(snap.settings) === "ready" && eligible() === true);
    if (!available) {
      if (wasEligible) conditionsEpoch += 1;
      wasEligible = false;
      if (active) cancel("conditions-unavailable");
      return Promise.resolve({ status: "skipped", reason: "unavailable" });
    }
    if (!wasEligible) conditionsEpoch += 1;
    wasEligible = true;
    try {
      if (snap.settings.dailyTarotEnabled === true && !recordLoaded) {
        record = loadRecord() || {};
        recordLoaded = true;
      }
    } catch (error) {
      return Promise.resolve(failure(error));
    }
    const dailyPending = snap.settings.dailyTarotEnabled === true && record?.invitedCycle !== snap.cycle;
    if (!startupPending && !dailyPending) return Promise.resolve({ status: "skipped", reason: "complete" });
    const toolsUnavailable = dailyPending && toolCapability(userData, snap.settings).status === "no";
    if (!startupPending && toolsUnavailable) return Promise.resolve({ status: "skipped", reason: "tools-unavailable" });
    const inviteDaily = dailyPending && !toolsUnavailable;
    const key = JSON.stringify([snap.ownerKey, snap.cycle, snap.settingsKey, conditionsEpoch, decisionId ?? null]);
    if (active?.key === key) return active.promise;
    if (active) cancel("superseded");
    if (lastAttempt === key) return Promise.resolve({ status: "skipped", reason: "already-attempted" });
    lastAttempt = key;
    const context = { kind: startupPending ? "startup" : "daily", reason,
      cycle: snap.cycle, inviteDaily, owner: snap.owner, signal: null, presentation,
      turnId: require("node:crypto").randomUUID(), generation };
    const job = { key, snapshot: snap, generation, abort: new AbortController(), promise: null };
    context.signal = job.abort.signal;
    context.isCurrent = () => isCurrent(job);
    active = job;
    job.promise = Promise.resolve().then(() => isCurrent(job) ? run(context) : { stale: true }).then(reply => {
      if (!isCurrent(job) || reply?.stale) return { status: "stale" };
      if (reply?.skipped === "tools-unavailable") return { status: "skipped", reason: reply.skipped };
      if (!reply || reply.error || !["deepseek", "model"].includes(reply.source)) {
        return failure(reply?.error || new Error("模型未能完成这次回复。"), context); // i18n-keep: 固定事件失败仅写日志
      }
      if (typeof reply.text !== "string" || !reply.text.trim()) {
        if (reply.contentKind === "legal_nontext") consumeNonText(reply, context, () => isCurrent(job));
        if (!isCurrent(job)) return { status: "stale" };
        return failure(reply?.error || new Error("模型未能完成这次回复。"), context); // i18n-keep: 固定事件失败仅写日志
      }
      if (inviteDaily && reply.dailyInvitation === true) {
        // The valid model reply consumes the day, not a display ACK or a draw.
        const next = { invitedCycle: snap.cycle };
        saveRecord(next);
        record = next;
      }
      startupPending = false;
      return { status: "ready", reply, context };
    }).catch(error => {
      if (!isCurrent(job) || error?.name === "AbortError") return { status: "stale" };
      return failure(error, context);
    }).finally(() => {
      if (active === job) active = null;
    });
    return job.promise;
  }

  return { trigger, cancel, stop };
}

module.exports = { dailyCycle, drawDailyCard, createDailyEvents };
