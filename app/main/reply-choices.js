"use strict";
const { t } = require("../lib/i18n");
const { isDailyTarotIntent, MAX_OPTIONS, MAX_LABEL, MAX_TEXT } = require("../lib/reply-options");
const { randomUUID } = require("node:crypto");

function createReplyChoices({ currentOwner, broadcast = () => {} }) {
  let active = null;
  function invalidate() {
    if (!active) return;
    const id = active.id;
    active = null;
    broadcast({ id });
  }
  function offer(options, owner, { dailyTarotInvitation = false } = {}) {
    invalidate();
    if (!Array.isArray(options) || !options.length) return null;
    if (options.length > MAX_OPTIONS || !owner?.roleId || !Number.isInteger(owner.version)) throw new Error(t("chat.choices.invalid"));
    const canPreconfirm = dailyTarotInvitation === true &&
      options.every(item => isDailyTarotIntent(item?.intent)) &&
      options.filter(item => item.intent === "accept").length === 1;
    let dailyTarotAcceptId = null;
    const items = options.map(item => {
      if (!item || typeof item.label !== "string" || !item.label.trim() || item.label.length > MAX_LABEL ||
          typeof item.text !== "string" || !item.text.trim() || item.text.length > MAX_TEXT) throw new Error(t("chat.choices.invalid"));
      const id = randomUUID();
      if (canPreconfirm && item.intent === "accept") dailyTarotAcceptId = id;
      return { id, label: item.label, text: item.text };
    });
    if (dailyTarotInvitation === true) {
      items.push({ id: randomUUID(), label: t("chat.choices.stop_daily_tarot"), action: "stop-daily-tarot" });
    }
    const group = { id: randomUUID(), ...owner, options: items };
    active = { ...group, dailyTarotAcceptId, dailyTarotInvitation };
    return { ...group, options: items.map(item => ({ ...item })) };
  }
  function consume(input, { stopDailyTarot, canAnswer } = {}) {
    const owner = currentOwner();
    if (!input || typeof input !== "object" || !active || active.id !== input.groupId ||
        active.roleId !== owner?.roleId || active.version !== owner?.version) throw Object.assign(new Error(), { reason: "stale-choices" });
    const item = active.options.find(option => option.id === input.optionId);
    if (!item) throw new Error(t("chat.choices.invalid"));
    if (item.action === "stop-daily-tarot") {
      stopDailyTarot();
      invalidate();
      return { dailyTarotStopped: true };
    }
    if (canAnswer && !canAnswer()) return { needsModel: true, text: "" };
    const answer = { text: item.text, owner: { roleId: active.roleId, version: active.version } };
    if (item.id === active.dailyTarotAcceptId) answer.dailyTarotAcceptance = active.id;
    invalidate();
    return answer;
  }
  function invalidateDailyInvitation() {
    if (active?.dailyTarotInvitation) invalidate();
  }
  return { offer, consume, invalidate, invalidateDailyInvitation };
}
module.exports = { createReplyChoices };
