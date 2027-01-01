"use strict";

const { randomUUID } = require("node:crypto");
const { state, userData, activeContext, activePack } = require("./state");
const { createScheduleStore } = require("../lib/schedule-store");
const { createScheduleRuntime } = require("../lib/schedule-runtime");
const { modelAvailability } = require("../lib/model-availability");
const { t } = require("../lib/i18n");
const agent = require("../lib/agent");
const replies = require("./reply-service");
const diagnostics = require("../lib/reminder-diagnostics");

let active = null;
let store = null;

function currentOwner() {
  const roleId = activePack()?.id;
  return roleId ? { roleId, version: agent.sessionVersion(roleId) } : null;
}

function reportFailure(error) {
  if (error?.name !== "AbortError") require("../lib/error-log").report("scheduled-event", error);
}

function reportStore(kind, { file, backup, error }) {
  if (error) reportFailure(error);
  const { dialog } = require("electron");
  const key = {
    corrupt: "schedule.store.corrupt",
    "too-large": "schedule.store.too_large",
    "write-too-large": "schedule.store.write_too_large",
    "read-failed": "schedule.store.read_failed",
    "write-failed": "schedule.store.write_failed",
  }[kind];
  const { reportUserDataNotice, userDataNoticeKey } = require("./user-data-notice");
  void reportUserDataNotice(t(key, { file, backup }), {
    showMessageBox: options => dialog.showMessageBox(options),
    showErrorBox: (title, message) => dialog.showErrorBox(title, message),
  }, userDataNoticeKey(kind, file, backup)).catch(reportFailure);
}

async function generate(context) {
  const { pack, settings } = activeContext(), { owner, signal, isCurrent } = context;
  if (!isCurrent() || pack?.id !== owner.roleId) return null;
  if (context.useLocalFallback || modelAvailability(settings) !== "ready") {
    const key = context.catchUp || context.details.lateMinutes > 0 ? "schedule.fallback.late" : "schedule.fallback.due";
    return { text: t(key, { title: context.details.title }) };
  }
  const ctl = require("./autonomy").getActiveController();
  ctl?.notifyBusy("scheduled-event", true);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    ctl?.notifyBusy("scheduled-event", false);
  };
  signal.addEventListener("abort", release, { once: true });
  try {
    const reply = await require("./behavior-context").runAgentTurn({ pack, settings, userData: userData(),
      userText: "", userInitiated: false, allowVision: false, deferHistory: true,
      turnOwner: { roleId: owner.roleId, sessionVersion: owner.version, turnId: context.turnId },
      scheduleEventContext: context.details, signal, isTurnCurrent: isCurrent });
    return reply && !reply.stale && !reply.error && reply.source !== "model-unavailable" ? reply : null;
  } finally {
    signal.removeEventListener("abort", release);
    release();
  }
}

function saveReply(reply, context, clock, onAppendStart) {
  const target = replies.selectedWindow();
  const { roleId, version } = context.owner;
  const note = stage => diagnostics.record(roleId, stage, context.event.id);
  if (!target || !context.isCurrent()) { note("delivery-failed"); return false; }
  const time = clock.now(), messageId = randomUUID();
  const row = require("../lib/chat-log").appendChatRow(userData(), roleId, "bot", reply.text, {
    at: time.utcIso, timezone: time.timezone, event_date: time.localDate, messageId, turnId: context.turnId,
    source: "autonomy", display_status: "UNCERTAIN",
  }, onAppendStart);
  if (!row) { note("delivery-failed"); return false; }
  note("committed");
  const presentationService = require("./chat-presentation");
  let proof;
  try {
    const chat = target === state.chatWindow;
    const presentation = chat ? null : replies.capturePetPresentation();
    proof = presentationService.offer({ roleId, version, messageId,
      window: chat || presentation?.window === target ? target : null, presentation,
      onDisplayed: () => {
        note("confirmed");
        agent.pushHistory(roleId, "assistant", reply.text, { ref: messageId, date: time.localDate, at: time.utcIso });
      } });
    if (proof && chat) {
      target.webContents.send("chat-turn", { user: "", reply: { text: reply.text, presentation: proof } });
    } else if (proof) {
      target.webContents.send("chat-reply-display", { text: reply.text, proof });
    }
    note(proof ? "sent" : "delivery-failed");
  } catch (error) {
    note("delivery-failed");
    if (proof) presentationService.cancel(proof);
    reportFailure(error);
  }
  return true;
}

function start(clock) {
  if (!active) {
    store = createScheduleStore({ userData: userData(), currentRoleId: () => activePack()?.id,
      now: () => clock.now().utcMs, report: reportStore, onChange: notifyScheduleChanged });
    active = createScheduleRuntime({ clock, store, currentOwner, eligible: require("./daily-events").eligible,
      generate, deliver: (reply, context, onAppendStart) => saveReply(reply, context, clock, onAppendStart),
      onRoleChanged: roleId => notifyScheduleChanged(roleId ?? null, true), reportFailure });
  }
  return active;
}

function notifyScheduleChanged(roleId, roleChanged) {
  require("./schedule-controls").notifyScheduleChanged(roleId, roleChanged);
}

function beforeRoleChange(nextRoleId) {
  if (active && nextRoleId !== activePack()?.id) active.cancel("role-change");
}

function stop() {
  active?.stop();
  active = null;
  store = null;
}

module.exports = {
  start,
  stop,
  tick: () => active?.tick().catch(error => { reportFailure(error); return false; }) ?? false,
  pendingWithdrawal: (roleId, eventId) => active?.pendingWithdrawal(roleId, eventId),
  cancel: (reason, roleId, eventId) => active?.cancel(reason, roleId, eventId),
  beforeRoleChange,
  roleChanged: () => active?.roleChanged(),
  onResume: () => active?.onResume(),
  getStore: () => store,
};
