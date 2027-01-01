"use strict";
const fs = require("node:fs"), path = require("node:path"), { randomUUID } = require("node:crypto");
const { createDailyEvents, dailyCycle, drawDailyCard } = require("../lib/daily-tarot");
const { state, userData, currentPack, loadSettings } = require("./state");
const agent = require("../lib/agent");
const { t, getLanguage } = require("../lib/i18n");
const replies = require("./reply-service");
const { features } = require("../lib/feature-registry");
let active = null, activeClock = null, invitation = null, pendingTick = null;
function currentOwner() {
  const pack = currentPack();
  return pack ? { roleId: pack.id, version: agent.sessionVersion(pack.id) } : null;
}
function logBackgroundFailure(error) {
  if (error?.name === "AbortError") return;
  require("../lib/error-log").report("daily-event", error);
}
function eligible() {
  if (require("./pet-space-runtime").getActive()?.quiet?.isActive()) return false;
  const ctl = require("./autonomy").getActiveController();
  const status = ctl?.getStatus();
  return Boolean(!state.updatePreparing && replies.selectedWindow() && !status?.scheduler?.inFlight &&
    (!status?.notification?.queried || ["accepts", "app"].includes(status.notification.state)) &&
    !(ctl?.gate?.getBusyNames?.() || []).some(name => name !== "fixed-event"));
}
function meta(clock) {
  const time = clock.now();
  return { at: time.utcIso, timezone: time.timezone, event_date: time.localDate };
}
function performReply(reply, context) {
  if (reply.expressionId && context.presentation?.isCurrent()) {
    const expressions = require("./pet-expression");
    if (expressions.record(reply, context.owner.roleId, { source: "autonomy", ...meta(activeClock) })) {
      expressions.notifyChat(reply.expressionId);
    }
  }
  if (context.presentation?.isCurrent() && (reply.action || reply.move)) {
    const canProceed = () => context.presentation?.isCurrent() && agent.isSessionCurrent(context.owner.roleId, context.owner.version);
    const execute = (action, { signal, pausedScript }) => require("./pet-window").sendPlay(action, null, reply.move,
      { source: "autonomy", signal, canProceed, pausedScript });
    if (reply.action && !reply.move) return require("./behavior-context").playDeferredBody(currentPack(), reply.action,
      { signal: context.signal, canProceed, execute })?.catch(logBackgroundFailure);
    return execute(reply.action, context);
  }
}
function saveReply(reply, context, clock) {
  if (reply.dailyInvitation === true && !features.tarot.available()) return;
  const owner = currentOwner();
  if (owner?.roleId !== context.owner.roleId || owner.version !== context.owner.version) return;
  const target = replies.selectedWindow();
  const messageId = randomUUID();
  require("../lib/chat-log").appendChatRow(userData(), owner.roleId, "bot", reply.text,
    { ...meta(clock), messageId, source: "autonomy", display_status: "UNCERTAIN" });
  replies.prepare(reply, owner.roleId, owner.version, { dailyTarotInvitation: reply.dailyInvitation === true });
  performReply(reply, context);
  if (reply.dailyInvitation === true) invitation = { ...owner, cycle: context.cycle, groupId: reply.choices.id };
  const proof = require("./chat-presentation").offer({ ...owner, messageId, window: target === state.chatWindow || context.presentation?.isCurrent() ? target : null,
    presentation: target === state.chatWindow ? null : context.presentation?.isCurrent() ? replies.capturePetPresentation() : context.presentation,
    onDisplayed: () => agent.pushHistory(owner.roleId, "assistant", reply.text,
      { ref: messageId, date: clock.now().localDate, at: clock.now().utcIso }) });
  if (!proof) return;
  if (target === state.chatWindow) target.webContents.send("chat-turn", { user: "", reply: { ...reply, expressionId: null, presentation: proof } });
  else target.webContents.send("chat-reply-display",
    { text: reply.text, proof, choices: reply.choices, tarotCard: reply.tarotCard, dailyReading: reply.dailyReading });
}
function start(clock) {
  if (active) return active;
  activeClock = clock;
  const dataDir = userData();
  const file = path.join(dataDir, "daily-events.json");
  active = createDailyEvents({ now: () => clock.now(),
    loadSettings: () => {
      const settings = loadSettings();
      return features.tarot.available() ? settings : { ...settings, dailyTarotEnabled: false };
    }, currentOwner, eligible, userData: dataDir,
    loadRecord: () => {
      try {
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!value || typeof value !== "object" || (value.invitedCycle != null && !/^\d{4}-\d{2}-\d{2}$/.test(value.invitedCycle))) throw new Error("每日邀请记录无法读取。"); // i18n-keep: 只写进内部错误日志的每日邀请记录校验
        return value;
      } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
    },
    saveRecord: record => require("../lib/durable-json").writeAtomic(file, JSON.stringify(record)),
    // A fixed event starts by itself; its failure is logged, never shown above the pet.
    reportFailure: error => logBackgroundFailure(error),
    consumeNonText: (reply, context, canCommit) => { if (canCommit()) performReply(reply, context); },
    run: async context => {
      const pack = currentPack(), settings = loadSettings();
      const ctl = require("./autonomy").getActiveController();
      ctl?.notifyBusy("fixed-event", true);
      try {
        const reply = await require("./behavior-context").runAgentTurn({ pack, settings, userData: userData(),
          userText: "", userInitiated: false, allowVision: false, deferHistory: true,
          turnOwner: { roleId: context.owner.roleId, sessionVersion: context.owner.version,
            turnId: context.turnId, sourceGeneration: context.generation },
          fixedEventContext: { kind: context.kind, cycleId: context.cycle, inviteDaily: context.inviteDaily },
          signal: context.signal, isTurnCurrent: context.isCurrent });
        return reply;
      } finally { ctl?.notifyBusy("fixed-event", false); }
    } });
  void tick("startup");
  return active;
}
function tick(reason = "decision") {
  if (!active) return Promise.resolve(false);
  if (pendingTick) return pendingTick;
  const owner = active, presentation = replies.capturePetPresentation();
  const task = owner.trigger(reason, { presentation }).then(result => {
    if (active !== owner) return false;
    if (result.status === "ready") {
      saveReply(result.reply, result.context, activeClock);
      return true;
    }
    return false;
  }).catch(error => { logBackgroundFailure(error); return false; })
    .finally(() => { presentation?.release?.(); if (pendingTick === task) pendingTick = null; });
  pendingTick = task;
  return task;
}
function cancel(reason) { active?.cancel(reason); }
function stop() { active?.stop(); active = null; invitation = null; pendingTick = null; }
function clearInvitation() { invitation = null; }
function disableTarot() {
  cancel("feature-unavailable");
  replies.choices.invalidateDailyInvitation();
  clearInvitation();
}
function currentInvitation({ pack, settings, version }) {
  return features.tarot.available() && invitation && invitation.roleId === pack.id && invitation.version === version && activeClock &&
    invitation.cycle === dailyCycle(activeClock.now()) && settings.dailyTarotEnabled ? invitation : null;
}
function acceptsInvitation({ pack, settings, version, groupId }) {
  return Boolean(groupId && currentInvitation({ pack, settings, version })?.groupId === groupId);
}
function dailyHost({ pack, settings, version, signal, isTurnCurrent, userToolCap }) {
  const offeredInvitation = currentInvitation({ pack, settings, version });
  if (!offeredInvitation) return undefined;
  return async ({ signal: requestSignal, ticket } = {}) => {
    if (!features.tarot.available() || !isTurnCurrent() || invitation !== offeredInvitation || !activeClock ||
        dailyCycle(activeClock.now()) !== offeredInvitation.cycle || requestSignal?.aborted ||
        !userToolCap?.claim("request_daily_tarot_reading", ticket)) return null;
    invitation = null;
    const language = getLanguage();
    const result = await require("../lib/tarot-reading").readDailyTarot(drawDailyCard(),
      { settings, persona: [pack.persona?.displayName, pack.card?.data?.description, pack.card?.data?.personality].filter(Boolean).join("\n"), signal: requestSignal || signal });
    if (!features.tarot.available() || !isTurnCurrent()) throw Object.assign(new Error("Turn cancelled"), { name: "AbortError" });
    return { ...result, ...require("../lib/tarot-reading").dailyTarotReply(result, pack.persona?.displayName || pack.name,
      (key, params) => t(key, params, language)) };
  };
}
module.exports = { start, tick, cancel, stop, dailyHost, clearInvitation, disableTarot, eligible, acceptsInvitation };
