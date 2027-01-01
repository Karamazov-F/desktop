"use strict";

const { MAX_BYTES, validateLibrary, vocabularyOf, clipDurations, isFallback, lineIndex } = require("./script-library");
const { primitives } = require("./script-steps");
const { defaultBehavior } = require("./generic-scripts");
const { readPackFolderFile } = require("./pack-behavior");
const { t } = require("./i18n");

const SCRIPTS_FILE = "scripts.json";
const tooLarge = () => t("pack.scripts.too_large");

function fallbackGreetings(source, missingFallbacks) {
  const spaces = missingFallbacks.filter(({ bucket }) => bucket === "greet").map(({ space }) => space);
  if (!spaces.length) return {};
  const { lines, pools } = lineIndex(source);
  return Object.fromEntries(spaces.map(space => {
    const baseline = new Set(), other = new Set();
    const baselinePools = new Set(), otherPools = new Set();
    // The runtime library can lose the only script that references these lines.
    for (const script of source.scripts) {
      const { when, steps } = script;
      // Generic greetings are unconditional. Do not copy a gated line into
      // that pool even when a newly available surface has no other greeting.
      if (when.companionDaysMin !== undefined) continue;
      if (when.event !== "greet" || (when.space && !when.space.includes(space))) continue;
      const greetings = isFallback(script) ? baseline : other;
      const seen = greetings === baseline ? baselinePools : otherPools;
      for (const [step] of primitives(steps)) {
        if (step.op !== "say") continue;
        if (step.pool && seen.has(step.pool)) continue;
        if (step.pool) seen.add(step.pool);
        const candidates = step.line ? [lines.get(step.line)] : pools.get(step.pool);
        for (const line of candidates) greetings.add(line);
      }
    }
    return [space, [...(baseline.size ? baseline : other)]];
  }));
}

function readPackScripts(manifest, readFile, pack) {
  if (manifest.scripts === undefined) return undefined;
  if (manifest.scripts !== SCRIPTS_FILE) throw new Error(t("pack.scripts.reference"));
  const data = readFile(SCRIPTS_FILE, MAX_BYTES);
  if (!data) throw new Error(t("pack.scripts.missing"));
  if (data.length > MAX_BYTES) throw new Error(tooLarge());
  let source;
  try { source = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); }
  catch (error) { throw new Error(t("pack.scripts.invalid_json"), { cause: error }); }
  if (Number.isInteger(source?.schemaVersion) && source.schemaVersion > 2) throw new Error(t("pack.scripts.update_required"));
  const behavior = pack.behaviorTree ?? defaultBehavior;
  const vocabulary = vocabularyOf(pack, { behavior: behavior.version === 2 ? behavior : null });
  const durations = clipDurations(pack, vocabulary);
  const result = validateLibrary(source, vocabulary, { bytes: data.length, mode: "runtime", durations });
  if (!result.ok) {
    const { path, code } = result.errors[0];
    throw new Error(t("pack.scripts.invalid_library", { path: path || SCRIPTS_FILE, code }));
  }
  const active = new Set(result.library.scripts.map(script => script.id));
  const disabled = source.scripts.filter(script => !active.has(script.id)).map(script => script.id);
  if (disabled.length) console.warn("disabled pack scripts", pack.id, disabled.join(", "));
  return { library: result.library, missingFallbacks: result.missingFallbacks, durations,
    fallbackGreetings: fallbackGreetings(source, result.missingFallbacks) };
}

function readFolderScripts(manifest, dir, pack) {
  return readPackFolderFile(dir, SCRIPTS_FILE, readFile => readPackScripts(manifest, readFile, pack), {
    regular: () => t("pack.scripts.regular_file"), large: tooLarge,
  });
}

module.exports = { SCRIPTS_FILE, readPackScripts, readFolderScripts };
