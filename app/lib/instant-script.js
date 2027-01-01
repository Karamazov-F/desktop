"use strict";

const { buildSchema, validateReact, vocabularyOf } = require("./script-library");
const { playScript } = require("./script-player");
const promptConfig = require("./prompt-config");
const { t } = require("./i18n");

function instantScripts(pack, { surface, allowSay }) {
  const space = surface === "wallpaper" ? "wallpaper" : "desktop";
  const vocabulary = vocabularyOf(pack);
  const options = { space, allowSay, locale: "zh" };
  const library = { vocabulary, lines: [], locales: ["zh"] };
  function compile(args, legacy) {
    const checked = validateReact(args, vocabulary, { ...options, legacy, reactNow: !legacy });
    if (!checked.ok) return checked;
    return { ok: true, script: { ...checked.script, when: { event: "modelReact" } }, library, legacy };
  }
  return {
    compile,
    definition: () => ({ type: "function", function: { name: "react_now",
      description: promptConfig.loadJson("tools-general.json").reactNow,
      parameters: buildSchema(vocabulary, { ...options, target: "react", reactNow: true }) } }),
  };
}

function playInstant(fragment, options) {
  return playScript({ ...options, ...fragment, caller: "react" });
}

function nestFailure(reason, key) {
  return { ok: false, reason, error: t("pet.action.not_executed", { reason: t(key, undefined, "en") }, "en") };
}

// The standalone agent also accepts hosts supplied by embedders and unit tests.
// Give those hosts the same player entry point as the desktop runtime.
function standalonePlayer({ surface, moveToPosition, moveToSpace, setNest, applyPlay }) {
  return {
    position: typeof moveToPosition === "function", travel: typeof moveToSpace === "function",
    nest: typeof setNest === "function",
    play(fragment, { signal, line, onReceipt }) {
      return playInstant(fragment, { signal, facts: () => ({ space: surface === "wallpaper" ? "wallpaper" : "desktop" }),
        execute(step, context) {
          const request = { signal: context.signal };
          switch (step.op) {
            case "walk": return moveToPosition({ ...request, to: step.toRatio ?? step.to, run: step.run });
            case "space": return moveToSpace({ ...request, to: step.toSpace });
            case "nest": return setNest({ ...request, to: step.toNest });
            default: {
              const result = applyPlay?.(step.performance ?? step.posture, line);
              onReceipt?.(result);
              return result;
            }
          }
        },
      }).done.then(({ receipt }) => receipt);
    },
  };
}

module.exports = { instantScripts, playInstant, nestFailure, standalonePlayer };
