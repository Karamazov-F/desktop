"use strict";
const config = require("./prompt-config");
const { stripModelProtocol } = require("./control-tags");
const MAX_OPTIONS = 6, MAX_LABEL = 80, MAX_TEXT = 2000;
const DAILY_TAROT_INTENTS = ["accept", "decline"];
const isDailyTarotIntent = intent => DAILY_TAROT_INTENTS.includes(intent);

function replyOptionsTool({ tarotAvailable = true } = {}) {
  const copy = config.loadJson("reply-options.json");
  return { type: "function", function: { name: "show_reply_options",
    description: tarotAvailable ? copy.description : copy.basicDescription,
    parameters: { type: "object", additionalProperties: false, properties: {
      purpose: { type: "string", enum: tarotAvailable ? ["reply", "daily_tarot"] : ["reply"] },
      options: { type: "array", minItems: 1, maxItems: MAX_OPTIONS, items: {
        type: "object", additionalProperties: false, properties: {
          label: { type: "string", minLength: 1, maxLength: MAX_LABEL },
          text: { type: "string", minLength: 1, maxLength: MAX_TEXT },
          ...(tarotAvailable && { intent: { type: "string", enum: [...DAILY_TAROT_INTENTS] } }),
        }, required: ["label", "text"],
      } },
    }, required: ["options", "purpose"] },
  } };
}
function validateReplyOptions(args, { inviteDaily = false, tarotAvailable = true } = {}) {
  const copy = config.loadJson("reply-options.json");
  const invalid = () => { throw Object.assign(new Error(tarotAvailable ? copy.invalid : copy.basicInvalid), { code: "REPLY_OPTIONS" }); };
  if (!args || typeof args !== "object" || Array.isArray(args) || !Object.hasOwn(args, "purpose")) invalid();
  const purpose = args.purpose, daily = purpose === "daily_tarot";
  if (daily && !tarotAvailable) invalid();
  if (daily && !inviteDaily) throw Object.assign(new Error(copy.notEligible), { code: "REPLY_OPTIONS" });
  if ((!daily && purpose !== "reply") || Object.keys(args).some(key => !["purpose", "options"].includes(key)) ||
      !Array.isArray(args.options) || args.options.length < (daily ? 2 : 1) || args.options.length > MAX_OPTIONS) invalid();
  const fields = daily ? ["label", "text", "intent"] : ["label", "text"];
  const labels = new Set(), values = new Set();
  const options = args.options.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        Object.keys(item).some(key => !fields.includes(key)) ||
        typeof item.label !== "string" || item.label.length > MAX_LABEL ||
        typeof item.text !== "string" || item.text.length > MAX_TEXT) invalid();
    const label = stripModelProtocol(item.label), text = stripModelProtocol(item.text);
    const labelKey = label.trim(), textKey = text.trim();
    if (!labelKey || !textKey || labels.has(labelKey) || values.has(textKey)) invalid();
    labels.add(labelKey); values.add(textKey);
    if (!daily) return { label: labelKey, text: textKey };
    return { label, text, ...(Object.hasOwn(item, "intent") && isDailyTarotIntent(item.intent) ? { intent: item.intent } : {}) };
  });
  return { options, purpose };
}
module.exports = { replyOptionsTool, validateReplyOptions, isDailyTarotIntent, MAX_OPTIONS, MAX_LABEL, MAX_TEXT };
