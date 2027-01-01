"use strict";
// Tells the model the interface language setting. The same English instructions accompany every interface language.
// Appended to the first system message like the current time, so every model entry carries it.
const i18n = require("./i18n");
const { loadText } = require("./prompt-config");

function languageName(code) {
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code; }
  catch (_) { return code; }
}

function languageMessage(code = i18n.getLanguage()) {
  return { role: "system", content: loadText("language-context.md", { language: languageName(code), code }).trim() };
}

function withLanguageContext(messages, code) {
  if (!Array.isArray(messages)) return messages;
  const note = languageMessage(code);
  const [first, ...rest] = messages;
  if (first?.role !== "system" || typeof first.content !== "string") return [note, ...messages];
  return [{ ...first, content: `${first.content}\n${note.content}` }, ...rest];
}

module.exports = { languageName, languageMessage, withLanguageContext };
