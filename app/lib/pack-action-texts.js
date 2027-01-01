"use strict";

const { languages, t } = require("./i18n");

const MAX_LOCALES = 8;
const MAX_ENTRIES = 256;
const MAX_LABEL_LENGTH = 64;
const KEY = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
const LINE_BREAK = /[\r\n\u000b\u000c\u0085\u2028\u2029]/;
const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);

function normalizeTranslations(value, locales) {
  if (!isMap(value) || Object.keys(value).length !== locales.length) return null;
  const translations = {};
  for (const locale of locales) {
    const text = Object.hasOwn(value, locale) ? value[locale] : undefined;
    if (typeof text !== "string" || LINE_BREAK.test(text)) return null;
    const label = text.trim();
    if (!label || label.length > MAX_LABEL_LENGTH) return null;
    translations[locale] = label;
  }
  return translations;
}

function readActionTexts(raw) {
  const texts = raw.texts;
  let result;
  if (texts !== undefined) {
    const { locales, entries } = texts ?? {};
    const supported = languages();
    if (!Array.isArray(locales) || !locales.length || locales.length > MAX_LOCALES ||
        new Set(locales).size !== locales.length || !locales.every(locale => supported.includes(locale))) {
      throw new Error(t("pack.action_texts.locales", { max: MAX_LOCALES }));
    }
    if (!isMap(entries) || Object.keys(entries).length > MAX_ENTRIES) {
      throw new Error(t("pack.action_texts.entries", { max: MAX_ENTRIES }));
    }
    const normalized = Object.create(null);
    for (const [key, value] of Object.entries(entries)) {
      const label = KEY.test(key) && normalizeTranslations(value, locales);
      if (!label) throw new Error(t("pack.action_texts.entry", { key, max: MAX_LABEL_LENGTH }));
      normalized[key] = label;
    }
    result = { locales: [...locales], entries: normalized };
  }
  for (const [field, states] of [["states", raw.states], ["wallpaper.states", raw.wallpaper?.states]]) {
    for (const [id, state] of Object.entries(states || {})) {
      if (state?.labelKey !== undefined &&
          (typeof state.labelKey !== "string" || !Object.hasOwn(result?.entries || {}, state.labelKey))) {
        throw new Error(t("pack.action_texts.reference", { field: `${field}.${id}.labelKey` }));
      }
    }
  }
  return result;
}

module.exports = { MAX_ENTRIES, MAX_LABEL_LENGTH, normalizeTranslations, readActionTexts };
