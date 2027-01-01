"use strict";

const defaults = require("../defaults/scripts.json");
const { compileBehaviorTree } = require("./behavior-tree");
const defaultBehavior = compileBehaviorTree(require("../defaults/behavior.json"));
const { parseControlDialogue } = require("./control-tags");
const { clipDurations, vocabularyOf } = require("./script-library");

function legacyGreeting(pack) {
  const opening = pack.card?.data?.first_mes ?? pack.card?.first_mes;
  for (const value of [pack.persona?.greeting, opening]) {
    if (typeof value !== "string") continue;
    const text = parseControlDialogue(value).display;
    if (text.trim()) return text;
  }
}

function legacyActionLines(pack) {
  const lines = [];
  function add(pool, text) {
    // The player uses the first locale as a fallback. This field carries the
    // pack's original display text, regardless of the language it is in.
    if (text?.trim()) lines.push({ id: `legacy_${lines.length}`, pool, zh: text });
  }

  for (const [performance, values] of Object.entries(pack.dialogue?.onAction ?? {})) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value === "string") add(`@onAction:${performance}`, parseControlDialogue(value).display);
    }
  }
  return lines;
}

// Bind for each selection attempt, using the live starting space. Only the
// bundled template takes this path. Pack files still go through readPackScripts.
function bindGenericScripts(pack, { space, random }) {
  const hasScripts = pack.scripts === "scripts.json" || Boolean(pack.scriptData);
  const lines = hasScripts ? [] : legacyActionLines(pack);
  let locales = ["zh"];
  const greeting = hasScripts ? undefined : legacyGreeting(pack);
  const authored = pack.scriptData?.fallbackGreetings?.[space];
  if (greeting) {
    lines.push({ id: `legacy_${lines.length}`, pool: "@greeting", zh: greeting });
  } else if (authored?.length) {
    locales = pack.scriptData.library.locales;
    for (const line of authored) lines.push({ ...line, pool: "@greeting" });
  }
  const pools = new Set(lines.map(line => line.pool));
  const behavior = pack.behaviorTree ?? defaultBehavior;
  const vocabulary = vocabularyOf(pack, { behavior: behavior.version === 2 ? behavior : null, pools });
  const performances = vocabulary.surfaces[space]?.performances ?? [];
  const scripts = [];

  for (const source of defaults.scripts) {
    if (!source.when.space.includes(space)) continue;
    // The existing greet contract requires speech. The appeared branch can
    // still fall back to a pose when the pack has no opening line.
    if (source.when.event === "greet" && !pools.has("@greeting")) continue;
    const needsPerformance = source.steps.some(step => step.op === "act" && step.performance === "@any");
    if (needsPerformance && !performances.length) continue;
    const script = structuredClone(source);
    script.when.space = [space];
    let performance;
    const steps = [];
    for (const step of script.steps) {
      if (step.op === "act" && step.performance === "@any") {
        performance = performances[Math.floor(random() * performances.length)];
        steps.push({ ...step, performance });
      } else if (step.op === "say") {
        const pool = step.pool === "@onAction:*" ? `@onAction:${performance}` : step.pool;
        if (pools.has(pool)) steps.push({ ...step, pool });
      } else {
        steps.push(step);
      }
    }
    if (steps.length) scripts.push({ ...script, steps });
  }

  const library = { schemaVersion: defaults.schemaVersion, vocabulary, locales, lines, scripts };
  return { library, durations: clipDurations(pack, vocabulary) };
}

module.exports = { bindGenericScripts, defaultBehavior, legacyGreeting };
