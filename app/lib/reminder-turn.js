"use strict";

const { t } = require("./i18n");
const diagnostics = require("./reminder-diagnostics");
const { relativeDurationMs } = require("./reminder-duration");

// Only promote a high-confidence request to a mandatory call. Unknown phrasing
// (including other languages) keeps the ordinary tool protocol and receipt checks.
const request = /提醒(?:一下|下)?我|叫我|喊我|通知我|(?:设|設|加|建|定).{0,8}提醒|\bremind me\b|\b(?:set|create|add)\b.{0,12}\breminder\b|リマインドして|知らせて|起こして/iu; // i18n-keep: 用户提醒用语
const quotation = /翻[译譯]|[复複]述|引用|\b(?:translate|quote|repeat)\b|翻訳/iu; // i18n-keep: 转述
const languageQuestion = /\p{Script=Han}{1,4}[语語文]\s*(?:怎么|怎麼|如何)(?:[说說写寫]|表[达達])[呢呀吗嗎?!.。]*$/u; // i18n-keep: 询问某句话的外语表达
const neverAsked = /(?:没|沒|并未|並未|不是)(?:有)?(?:让|讓|叫|請|请|要求|说|說)|\b(?:didn['’]t|did not|never) (?:ask|tell|want)\b/iu; // i18n-keep: 否认自己要求过提醒
const excluded = /(?:(?:别|別|不要)(?!忘)|不用|不必|无需|無需|不需要|取消|停止|刚才|剛才|之前|上次|已经|已經).{0,20}(?:提醒|叫我|喊我|通知我)|假如|如果|[他她]说|\b(?:(?:don['’]t|do not|never)(?! forget)|cancel|already|if)\b|しないで|キャンセル/iu; // i18n-keep: 非创建请求
const memory = /^(?:请|請|帮我|幫我)?(?:记住|記住|记下|記下)|^(?:please )?remember\b|覚えて/iu; // i18n-keep: 单纯记忆
const instant = /\d{1,2}:\d{2}|[零〇一二两兩三四五六七八九十\d][点點時时]|(?:这个|這個)(?:时候|時候)|\b\d{1,2}\s*(?:am|pm)\b/iu; // i18n-keep: 具体时间
const vague = /晚点|晚點|回头|回頭|等会|等會|一会儿|到时候|[过過]几天|\blater\b|あとで/iu; // i18n-keep: 含糊时刻
const promise = /(?:已|帮你|[记記]下|[设設]好).{0,18}提醒|(?:我会|我會|到时|到時|(?<!不)[会會]).{0,15}(?:提醒你|叫你|喊你)|\b(?:i['’]ll|i will)\s+remind you\b|\breminder (?:is |has been )?(?:set|saved|created)\b|リマインダーを設定しました/iu; // i18n-keep: 模型声称已创建

function classify(text) {
  const input = String(text || "").normalize("NFKC").trim();
  const direct = input.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|‘[^’]*’|'[^']*'/gu, "");
  const intent = request.exec(direct);
  if (!intent) return { kind: request.test(input) ? "quoted" : memory.test(direct) ? "blocked" : "ordinary" };
  const before = direct.slice(0, intent.index);
  const after = direct.slice(intent.index + intent[0].length);
  // A translation wrapper can straddle the reminder. Keep actions such as
  // “remind me to translate the document” outside the wrapper test.
  if (quotation.test(before) || languageQuestion.test(after) ||
      (/[把将將]/u.test(before) && /翻[译譯]|[译譯][成为為]/u.test(after)) || // i18n-keep: 把字句翻译
      (/^.+翻[译譯][成为為]/u.test(after) && !/[把将將]/u.test(after)) || // i18n-keep: 不带引号的原句
      /这句话.*?(?:翻[译譯]|怎么说)|を.*?訳して/u.test(after)) return { kind: "quoted" }; // i18n-keep: 句末要求翻译
  if (neverAsked.test(before) || excluded.test(direct)) return { kind: "blocked" };
  const delayMs = relativeDurationMs(direct);
  if (delayMs !== null) return Number.isFinite(delayMs) && delayMs > 0
    ? { kind: "required", delayMs } : { kind: "clarify" };
  if (instant.test(direct)) return { kind: "required" };
  if (memory.test(direct)) return { kind: "blocked" };
  if (vague.test(direct)) return { kind: "clarify" };
  if (/提醒(?:一下|下)?我|[設设].{0,6}提醒|\bremind me\b|リマインドして/iu.test(direct) && // i18n-keep: 明确要求提醒
      !/\d|(?:at|on|in)\b/iu.test(direct)) return { kind: "clarify" }; // i18n-keep: 未提供时间
  return { kind: "ordinary" };
}

function reminderTurn(role, input) {
  const { kind, delayMs } = classify(input);
  let receipt, correcting = false;
  function note(stage, id) { diagnostics.record(role, stage, id); }
  return {
    permitted: kind === "ordinary" || kind === "required",
    required: kind === "required",
    get correcting() { return correcting; },
    get settled() { return Boolean(receipt); },
    omit(canRetry) {
      if (correcting) return false;
      note("omitted");
      if (!canRetry) return false;
      correcting = true;
      note("retry");
      return true;
    },
    create(args, save) {
      if (receipt) return receipt;
      receipt = (args && save(args, delayMs)) || { ok: false, error: t("schedule.create.not_saved") };
      note(receipt.ok ? "created" : receipt.errorKey === "schedule.error.duplicate" ? "duplicate" : "rejected", receipt.id);
      return receipt;
    },
    reply(text, unavailable) {
      if (receipt) return (receipt.ok ? receipt.confirmation : receipt.error) || t("schedule.create.not_saved");
      if (kind === "clarify") {
        note("clarify");
        return t("schedule.create.clarify");
      }
      if (kind === "required" || (kind !== "quoted" && promise.test(text))) {
        note(unavailable ? "unavailable" : "not-saved");
        return t("schedule.create.not_saved");
      }
      return null;
    },
  };
}

module.exports = { reminderTurn };
