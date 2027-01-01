"use strict";
const { t } = require("./i18n");
const { BUNDLED_PROMPTS, layerPath, readPrompt } = require("./prompt-overrides");
const DEFAULT_CONFIG_DIR = layerPath(BUNDLED_PROMPTS, "config");

function render(template, variables = {}) {
  return String(template).replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key] ?? "") : whole);
}

function loadText(filename, variables = {}, options = {}) {
  const text = readPrompt("config", filename, options).replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  return render(text, variables);
}

function loadJson(filename, options = {}) {
  return JSON.parse(loadText(filename, {}, options));
}

function text(key, variables = {}, options = {}) {
  const config = loadJson("chat-runtime.json", options);
  if (typeof config[key] !== "string") throw new Error("Missing prompt configuration key: " + key);
  return render(config[key], variables);
}

function uiText(key, localeKey, filename = "chat-runtime.json") {
  const custom = loadJson(filename)[key];
  return typeof custom === "string" ? custom : t(localeKey);
}

module.exports = { DEFAULT_CONFIG_DIR, loadText, loadJson, render, text, uiText };
