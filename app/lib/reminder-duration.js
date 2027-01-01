"use strict";

// Only a duration in the current, unquoted user request may override the model's
// proposed wall minute. null means no duration, NaN means ask for clarification.
const digits = "零一二三四五六七八九"; // i18n-keep: 中文和日文数字解析
const powers = { 十: 10, 百: 100, 千: 1000, 万: 10000 }; // i18n-keep: 中文和日文单位
const words = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const tens = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");

function quantity(value) {
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (/^(?:a|an)$/.test(value)) return 1;
  if (/^(?:半|half an?|(?:a )?half)$/.test(value)) return 0.5; // i18n-keep: 半单位
  if (/^(?:a )?quarter$/.test(value)) return 0.25;
  if (words.includes(value)) return words.indexOf(value);
  const [ten, one] = value.split(/[- ]/);
  if (tens.includes(ten)) return (tens.indexOf(ten) + 2) * 10 + (one ? words.indexOf(one) : 0);
  let total = 0, n = 0, prev = Infinity;
  for (const char of value.replace(/[两兩]/gu, "二").replace(/萬/gu, "万")) { // i18n-keep: 异体数字
    if (digits.includes(char)) {
      if (n) return NaN; // adjacent quantities, e.g. one or two minutes
      n = digits.indexOf(char);
    } else if (powers[char] < prev) {
      prev = powers[char];
      total += (n || 1) * prev;
      n = 0;
    } else return NaN;
  }
  return total + n;
}

const east = /(?<![零一二两兩三四五六七八九十百千万萬半\d])([零一二两兩三四五六七八九十百千万萬半]+|\d+(?:\.\d+)?)\s*(?:个|個)?(半)?\s*(小[时時]|時間|分钟|分鐘|分|秒[钟鐘]?|刻[钟鐘]?|天|日|(?:hours?|hrs?|minutes?|mins?|seconds?|secs?|[hms])(?![a-z]))(半)?/gu; // i18n-keep: 相对时长
const english = /\b(?:(in|after|and)\s+)?(\d+(?:\.\d+)?|an?|half an?|a (?:half|quarter)|[a-z]+(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?)(?:\s+and\s+(?:a\s+)?(half|quarter))?\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|(?<=\d)[smhd])\b/giu;
const unfinished = new RegExp("^\\s*,?\\s*(?:\\d|[-+−]|\\b(?:and|or|plus|minus|half|quarter|" +
  [...words, ...tens].join("|") + ")\\b)", "u");

function englishDurationMs(input) {
  let result = null, end = -1, lastUnit;
  for (const match of input.matchAll(english)) {
    const [whole, marker, number, fraction, unit] = match;
    const starts = marker === "in" || marker === "after";
    if (starts && result !== null) return NaN;
    if (!starts && (end < 0 || !/^\s*,?\s*$/u.test(input.slice(end, match.index)))) continue;
    lastUnit = unitMs(unit);
    const part = fraction === "half" ? 0.5 : fraction === "quarter" ? 0.25 : 0;
    result = (result ?? 0) + (quantity(number) + part) * lastUnit;
    end = match.index + whole.length;
  }
  if (result === null) return null;
  let tail = input.slice(end);
  // Fractions without a unit inherit the preceding unit. Explicit “half an
  // hour” is already consumed above even when the first unit was a day.
  const extra = /^\s*,?\s*and\s+(?:a\s+)?(half|quarter)\b/u.exec(tail);
  if (extra) {
    result += lastUnit * (extra[1] === "half" ? 0.5 : 0.25);
    tail = tail.slice(extra[0].length);
  }
  // Never commit a parsed prefix if more interval text remains.
  return unfinished.test(tail) || /^\s*,?\s*then\s+\d/u.test(tail) ? NaN : result;
}

function unitMs(unit) {
  if (/^(?:秒|s)/u.test(unit)) return 1000; // i18n-keep: 秒
  if (/^(?:分|m)/u.test(unit)) return 60000; // i18n-keep: 分钟
  if (/^刻/u.test(unit)) return 900000; // i18n-keep: 一刻钟
  if (/^(?:天|日|d)/u.test(unit)) return 86400000; // i18n-keep: 天数
  return 3600000;
}

function relativeDurationMs(text) {
  // Calendar appointments retain their specified clock time even with a relative date.
  if (/\d{1,2}:\d{2}|[零一二两兩三四五六七八九十\d][点點時时](?!間)|\b\d{1,2}\s*(?:am|pm)\b/iu.test(text)) return null; // i18n-keep: 明确钟点
  const input = text.toLowerCase().replace(/(\d(?:hrs?|mins?|[hm]))(?=\d)/gu, "$1 ");
  if (/\b(?:in|after)\s+(?:[-−]|minus\b|negative\b|\d+\s*(?:-|or\b|to\b))/u.test(input)) return NaN;
  if (/[过過]\s*[\d一二两兩三四五六七八九十]+\s*(?:或者?|到|至|[-~])\s*[\d一二两兩三四五六七八九十]/u.test(input)) return NaN; // i18n-keep: 过两到三小时
  const en = englishDurationMs(input);
  if (en !== null) return en;
  let end = -1, ms = 0, result = null, prefixed = false, previousUnit;
  for (const match of input.matchAll(east)) {
    const [whole, number, half, unit, trailingHalf] = match;
    const prefix = input.slice(Math.max(0, match.index - 6), match.index);
    const gap = end < 0 ? null : input.slice(end, match.index).trim();
    const scale = unitMs(unit);
    if (gap !== null && /^(?:又|零|[和と,，])?$/u.test(gap)) { // i18n-keep: 连写时长
      if (scale >= previousUnit) ms = NaN;
    } else {
      if (prefixed && result === null) return NaN;
      if (gap !== null && /^(?:或者?|还是|還是|至|到|[-~])$/u.test(gap)) return NaN; // i18n-keep: 备选时间或范围
      prefixed = /(?<![超度错錯])[过過]\s*$/u.test(prefix); // i18n-keep: 过一小时
      ms = 0;
    }
    if (/[-−负負~至]\s*$|[\d一二两三四五六七八九十]到$/u.test(prefix)) ms = NaN; // i18n-keep: 负数及范围
    ms += (quantity(number) + (half || trailingHalf ? 0.5 : 0)) * scale;
    previousUnit = scale;
    end = match.index + whole.length;
    const tail = input.slice(end);
    if (/^\s*(?:之|以)?[后後]/u.test(tail) || (unit.startsWith("分") && /^\s*提醒/u.test(tail)) || // i18n-keep: 相对时长标志
        (prefixed && /^\s*[,，]?\s*(?:再|才)?(?:提醒|叫我|喊我|通知我)/u.test(tail))) { // i18n-keep: 过一小时再提醒我
      if (result !== null) return NaN;
      result = ms;
    }
  }
  return prefixed && result === null ? NaN : result;
}

module.exports = { relativeDurationMs };
