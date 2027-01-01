const { BUNDLED_PROMPTS, layerPath, listPromptNames, readPrompt } = require("./prompt-overrides");
const { modelPack, stripControlTags } = require("./control-tags");
const { actionLabel, surfaceCapabilities } = require("./capability-catalog");
const promptConfig = require("./prompt-config");
const { memoryPromptBlock } = require("./memory");
const { resolveTraitPool, readSelectedTraits, resolveTraitPrompts, appendTraitPrompts } = require("./personality-traits");
const i18n = require("./i18n");

// Runtime prose is loaded from configuration for each assembled turn.
// Per-turn model projection (CHAT-N1). first_mes is opening material only —
// used via greeting/openingRaw, not re-injected into every assemblePrompt turn.
// creator_notes / character_book / metadata stay out of model instructions.
const CARD_FIELDS = ["system_prompt", "description", "personality", "scenario", "mes_example"];

// Three-layer assembly (R-PROMPT.1/2): base > mid > surface. Mid loads from layer-mid/*.md.
const LAYER = Object.freeze({ BASE: "base", MID: "mid", SURFACE: "surface", MEMORY: "memory" });
const DEFAULT_MID_DIR = layerPath(BUNDLED_PROMPTS, "layer-mid");
// Kept for callers that still import the R-PROMPT.1 stub name; real mid text comes from loadMidLayer.
const MID_LAYER_STUB = "";

function loadMidLayerParts({ midDir, overrideDir } = {}) {
  const options = { dir: midDir, overrideDir };
  const names = listPromptNames("layer-mid", options).filter(name => name.toLowerCase().endsWith(".md"));
  const parts = [];
  for (const name of names) {
    let text;
    try {
      text = readPrompt("layer-mid", name, options);
    } catch (err) {
      console.warn(`[prompt-assembly] mid-layer file unreadable, skipping: ${name}`, err && err.code);
      continue;
    }
    // Normalize CRLF/CR so Windows checkout matches LF fixtures (AC.D1.1).
    const normalized = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const trimmed = normalized.trim();
    if (!trimmed) continue;
    parts.push({ name, content: trimmed });
  }
  return parts;
}

function loadMidLayer(options) {
  return loadMidLayerParts(options).map(part => part.content).join("\n\n");
}

function prepareModelPack(pack) {
  try {
    return modelPack(pack);
  } catch (_) {
    // A malformed optional card must not prevent dialogue or animation tools.
    return { ...pack, name: promptConfig.text("unnamed_role"), persona: {}, card: undefined };
  }
}

function cardTextContext(pack, settings = {}) {
  const clean = (value) => stripControlTags(String(value || "")).replace(/\{\{original\}\}/g, "");
  const name = clean(pack.card ? pack.persona.displayName : (pack.persona.displayName || pack.name)) || promptConfig.text("unnamed_role");
  // An explicit setting takes precedence over the neutral card placeholder.
  const user = clean(settings.userName) || promptConfig.text("default_user");
  const replace = (value) => clean(value).replace(/\{\{(char|user)\}\}/g,
    (_, key) => key === "char" ? name : user);
  return { name, replace };
}

function describeActions(pack, settings) {
  const { surface, performances } = surfaceCapabilities(pack, settings);
  // The tool whitelist still needs the action ID separately from its display name.
  return performances.map(id => promptConfig.text("action_label", { id, label: actionLabel(pack, id, { surface, fallbackLanguage: "en" }) }))
    .join(promptConfig.text("list_separator")) || promptConfig.text("empty_list");
}

function assemblePrompt({ pack, settings = {}, mem, midDir, indexedMemory = false, legacyMemoryWrite = true, toolsUnavailable = false } = {}) {
  pack = prepareModelPack(pack);
  const { name, replace } = cardTextContext(pack, settings);
  const actions = toolsUnavailable ? "" : describeActions(pack, settings);
  // Pack-owned lists also feed the local animation tool whitelist.
  const constraints = toolsUnavailable ? [
    promptConfig.text("tools_unavailable", {}, { overrideDir: null }),
    settings.memoryEnabled ? promptConfig.text("memory_read_only", {}, { overrideDir: null }) : "",
  ] : [
    promptConfig.text("behavior_whitelist", { actions }),
    promptConfig.text("emotion_whitelist", { actions }),
    promptConfig.loadText("chat-behavior.md"),
    indexedMemory ? promptConfig.loadJson("tools-memory.json").instructions
      : settings.memoryEnabled && legacyMemoryWrite ? promptConfig.text("memory_enabled") : "",
    settings.visionEnabled
      ? promptConfig.text("vision_enabled")
      : promptConfig.text("vision_disabled"),
  ];
  const data = pack.card?.data || {
    system_prompt: pack.persona.systemPrompt, description: pack.persona.summary,
  };
  const scenario = replace(data.scenario);
  // Identity and setting come from the user's card, not the visual pack or app location.
  const card = [promptConfig.text("card_name", { name })];
  for (const field of CARD_FIELDS) {
    let text = field === "scenario" ? (scenario.trim() ? scenario : "") : replace(data[field]);
    if (field === "personality") {
      const hasTraits = resolveTraitPool(pack).length > 0 &&
        ((Array.isArray(pack.selectedTraits) && pack.selectedTraits.length > 0) || readSelectedTraits(pack.card).length > 0);
      if (hasTraits) {
        const lang = settings.language || i18n.getLanguage?.() || "zh";
        const traitPrompts = resolveTraitPrompts(pack, { lang, clean: replace });
        if (traitPrompts.length) text = appendTraitPrompts(text, traitPrompts, lang);
      }
    }
    if (text) card.push(promptConfig.text("card_field", { field, text }));
  }
  // Read mid .md on every assemble so edits take effect next turn (AC.PROMPT.2.3).
  const midContent = loadMidLayer(midDir === undefined ? {} : { midDir });
  // Target order: base → mid → surface → memory(if) → … → base restatement
  const segments = [
    { id: "format", layer: LAYER.BASE, content: promptConfig.loadText("chat-format.md") },
    { id: "whitelists", layer: LAYER.BASE, content: constraints.filter(Boolean).join("\n") },
    { id: "mid", layer: LAYER.MID, content: midContent },
  ];
  if (pack.card && !scenario.trim()) {
    const content = promptConfig.loadText("chat-empty-scenario.md").trim();
    if (content) segments.push({ id: "empty-scenario", layer: LAYER.MID, content });
  }
  segments.push({ id: "card", layer: LAYER.SURFACE, content: card.join("\n") });
  if (settings.memoryEnabled) {
    const block = memoryPromptBlock(mem, { indexOnly: indexedMemory, toolsUnavailable, maxChars: toolsUnavailable ? 3000 : undefined });
    if (block) segments.push({ id: "memory", layer: LAYER.MEMORY, content: block });
  }
  segments.push({ id: "restatement", layer: LAYER.BASE, content: formatRestatement(toolsUnavailable) });
  return { segments, postHistory: replace(data.post_history_instructions) };
}

// Rebuild the envelope on every tool round so the restatement stays at the end.
function promptMessages(prompt, conversation = []) {
  const main = prompt.segments.slice(0, -1).map((segment) => segment.content).join("\n");
  const last = prompt.segments.at(-1).content;
  const tail = prompt.postHistory.trim() ? `${prompt.postHistory}\n${last}` : last;
  return [
    { role: "system", content: main },
    ...conversation,
    { role: "system", content: tail },
  ];
}

function formatRestatement(toolsUnavailable = false) {
  return promptConfig.loadText("chat-restatement.md", {
    format_rules: promptConfig.loadText("chat-format.md"),
    behavior_rules: toolsUnavailable ? promptConfig.text("tools_unavailable", {}, { overrideDir: null })
      : promptConfig.loadText("chat-behavior.md"),
  });
}

module.exports = {
  assemblePrompt, promptMessages, prepareModelPack, cardTextContext, loadMidLayer, loadMidLayerParts,
  get FORMAT_RULES() { return promptConfig.loadText("chat-format.md"); },
  get BEHAVIOR_RULES() { return promptConfig.loadText("chat-behavior.md"); },
  get FORMAT_RESTATEMENT() { return formatRestatement(); },
  LAYER, MID_LAYER_STUB, DEFAULT_MID_DIR,
};
