const promptConfig = require("./prompt-config");
const { chatCompletionsRetry } = require("./deepseek");
const { stripControlTags, stripModelProtocol } = require("./control-tags");
const { t, getLanguage } = require("./i18n");
const { cardCaption } = require("./tarot-text");

function cleanReadingText(text) {
  return stripControlTags(stripModelProtocol(text));
}

function tarotTool() {
  return { type: "function", function: {
    name: "request_tarot_reading",
    description: promptConfig.loadJson("tools-tarot.json").requestTarotReading,
    parameters: { type: "object", additionalProperties: false, properties: {
      question: { type: "string", description: promptConfig.loadJson("tools-tarot.json").question },
      spread: { type: "string", enum: ["single", "three"] },
    }, required: ["question", "spread"] },
  } };
}

function dailyTarotTool() {
  return { type: "function", function: { name: "request_daily_tarot_reading",
    description: promptConfig.loadJson("reply-options.json").dailyTool,
    parameters: { type: "object", additionalProperties: false, properties: {} },
  } };
}

function dailyModelFailure() {
  return promptConfig.uiText("dailyFailure", "daily.error.model_failed", "reply-options.json");
}

async function readDailyTarot(card, { settings, persona = "", signal, complete = chatCompletionsRetry }) {
  const interfaceLanguage = getLanguage();
  const ensureLive = () => { if (signal?.aborted) throw Object.assign(new Error("请求已取消"), { name: "AbortError" }); }; // i18n-keep: 取消路径丢弃该回包
  ensureLive();
  const { getCard } = require("./tarot-deck");
  const original = getCard(card?.id, (key, params) => t(key, params, "en"));
  if (!original || typeof card.reversed !== "boolean") throw Object.assign(new Error("每日牌面无效"), { code: "TAROT_CARD" }); // i18n-keep: 经 llmFailure 映射为用户提示
  if (!settings?.deepseekEnabled || !settings?.deepseekApiKey) throw Object.assign(new Error("模型未配置"), { code: "TAROT_KEY" }); // i18n-keep: 经 llmFailure 映射为用户提示
  const sealed = { id: original.id, name: original.name, reversed: card.reversed };
  const result = await complete({ ...(settings.modelConnection ? { connection: settings.modelConnection } : {}), apiKey: settings.deepseekApiKey, baseUrl: settings.deepseekBaseUrl,
    model: settings.deepseekModel, interfaceLanguage, messages: [
      { role: "system", content: promptConfig.loadText("tarot-persona.md", { persona }) },
      { role: "system", content: promptConfig.loadText("daily-tarot-reading.md") },
      { role: "system", content: 'Return JSON { "remark": "…", "reading": "…" }. Both use the character\'s voice and the interface language unless the user specified another. reading is the full reading. remark is one nonempty chat line of at most 40 Unicode code points.' },
      { role: "user", content: JSON.stringify({ question: "Daily reading", card: {
        ...sealed, meaning: card.reversed ? original.reversed : original.upright,
      } }) },
    ], temperature: 0.6, thinking: "disabled", signal });
  ensureLive();
  if (result.tool_calls?.length || typeof result.content !== "string" || !result.content.trim() ||
      Buffer.byteLength(result.content) > 1024 * 1024) {
    throw Object.assign(new Error(dailyModelFailure()), { code: "TAROT_FORMAT" });
  }
  let data;
  try { data = JSON.parse(result.content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")); }
  catch (_) { throw Object.assign(new Error(dailyModelFailure()), { code: "TAROT_FORMAT" }); }
  const reading = typeof data?.reading === "string" ? cleanReadingText(data.reading).trim() : "";
  if (!reading) throw Object.assign(new Error(dailyModelFailure()), { code: "TAROT_BODY" });
  let remark = typeof data?.remark === "string" ? cleanReadingText(data.remark).trim() : "";
  // The daily-tarot specification limits the displayed remark to 40 Unicode code points.
  const remarkReason = typeof data?.remark !== "string" ? "type" : !remark.trim() ? "empty" :
    /[\r\n\u2028\u2029]/u.test(remark) ? "multiline" : Array.from(remark).length > 40 ? "over-limit" : null;
  if (remarkReason) {
    console.warn("daily-tarot: remark omitted", remarkReason);
    remark = "";
  }
  const displayCard = getCard(sealed.id, (key, params) => t(key, params, interfaceLanguage));
  return { remark: remark.trim(), reading, card: { ...sealed, name: displayCard.name } };
}

function dailyTarotReply({ remark, reading, card }, displayName, translate = t) {
  return { text: remark, tarotCard: card,
    dailyReading: { title: translate("tarot.daily.reading_title", { name: displayName }), text: reading },
    dailyFormat: 2,
    recordText: `${remark ? `${remark}\n\n` : ""}${cardCaption(card, translate)}\n${reading}` };
}

function validateProposal(args) {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).some(k => !["question", "spread"].includes(k)) ||
      typeof args.question !== "string" || !args.question.trim() ||
      !["single", "three"].includes(args.spread) || Buffer.byteLength(JSON.stringify(args)) > 1024 * 1024) {
    throw new Error(promptConfig.uiText("proposalInvalid", "tarot.error.proposal_invalid", "tarot-responses.json"));
  }
  return { question: args.question, spread: args.spread };
}

function validateReading(raw, packet) {
  const data = JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  if (!data || !Array.isArray(data.cards) || data.cards.length !== packet.cards.length ||
      !["summary", "action", "reflection"].every(k => typeof data[k] === "string" && data[k].trim()) ||
      Buffer.byteLength(JSON.stringify(data)) > 1024 * 1024) throw Object.assign(new Error(promptConfig.loadJson("tarot-responses.json").formatMismatch), { code: "TAROT_FORMAT" });
  for (let i = 0; i < packet.cards.length; i++) {
    const a = data.cards[i], b = packet.cards[i];
    if (!a || a.id !== b.id || a.reversed !== b.reversed || a.slot !== b.slot ||
        typeof a.text !== "string" || !a.text.trim()) throw Object.assign(new Error(promptConfig.loadJson("tarot-responses.json").cardMismatch), { code: "TAROT_CARD" });
  }
  const projected = {
    cards: data.cards.map(c => ({ id: c.id, slot: c.slot, reversed: c.reversed, text: cleanReadingText(c.text) })),
    summary: cleanReadingText(data.summary), action: cleanReadingText(data.action), reflection: cleanReadingText(data.reflection),
  };
  if ([projected.summary, projected.action, projected.reflection, ...projected.cards.map(c => c.text)].some(text => !text.trim())) {
    throw Object.assign(new Error(promptConfig.loadJson("tarot-responses.json").bodyIncomplete), { code: "TAROT_BODY" });
  }
  return projected;
}

async function readTarot(packet, { settings, persona = "", signal, complete = chatCompletionsRetry }) {
  const interfaceLanguage = getLanguage();
  if (!settings.deepseekEnabled || !settings.deepseekApiKey) {
    const error = new Error(!settings.deepseekEnabled ? promptConfig.loadJson("tarot-responses.json").modelDisabled : settings.deepseekApiKeyEnc ? promptConfig.loadJson("tarot-responses.json").unreadableKey : promptConfig.loadJson("tarot-responses.json").missingKey);
    error.code = "TAROT_KEY";
    throw error;
  }
  const fixed = JSON.stringify({ question: packet.question, spread: packet.spread, cards: packet.cards });
  const messages = [
    { role: "system", content: promptConfig.loadText("tarot-persona.md", { persona }) },
    { role: "system", content: promptConfig.loadText("tarot-instructions.md") },
    { role: "user", content: fixed },
  ];
  const result = await complete({ ...(settings.modelConnection ? { connection: settings.modelConnection } : {}), apiKey: settings.deepseekApiKey, baseUrl: settings.deepseekBaseUrl,
    model: settings.deepseekModel, interfaceLanguage, messages, temperature: 0.6, audit: { source: "tarot" },
    thinking: "disabled", signal });
  if (result.tool_calls?.length) throw Object.assign(new Error(promptConfig.loadJson("tarot-responses.json").invalidTool), { code: "TAROT_TOOL" });
  return validateReading(result.content, packet);
}

function readingFailure(error) {
  return require("./llm-failure").llmFailure(error).error;
}

module.exports = { tarotTool, dailyTarotTool, validateProposal, validateReading, readTarot, readDailyTarot, dailyTarotReply, readingFailure };
