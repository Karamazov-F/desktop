/**
 * Control tags (character-manager-v2 §五.2).
 * Shared <<…>> span for model projection and display stripping.
 * modelPack and modelCardData project cards for prompts. controlTagImportTip labels ignored tags.
 * Display/parse APIs (visibleDialogue, parseControlDialogue, chooseAction, …)
 * drive bubbles and chat. Persona/card storage keeps raw tags.
 *
 * Renderer loads this as a script; Node tests require() it.
 */
(function (root, factory) {
  const api = factory(typeof module === "object" && module.exports
    ? require("./capability-catalog") : root.PetCapabilityCatalog);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetControlTags = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (capabilities) {
  // Non-greedy so several tags on one line stay separate, including newlines.
  const CONTROL_TAG_SOURCE = "<<([\\s\\S]*?)>>";
  const DSML_TAG_NAMES = ["calls", "tool_calls", "invoke", "parameter"];
  const MODEL_TAG_START = String.raw`<\s*(\/\s*)?`;
  const DSML_MARKER_START = String.raw`(?:[|｜]\s*){1,2}DSML\s*`;
  const DSML_MARKER_END = String.raw`(?:[|｜]\s*){1,2}`;
  const MODEL_CARD_FIELDS = Object.freeze([
    "name", "description", "personality", "scenario", "first_mes",
    "alternate_greetings", "mes_example", "system_prompt", "post_history_instructions",
  ]);

  function controlTagExpression() {
    return new RegExp(CONTROL_TAG_SOURCE, "g");
  }

  function stripControlTags(text) {
    // Delimiter filter for model projection: keep throw-on-non-string so
    // malformed card fields still trip prompt-assembly fallbacks.
    return text.replace(controlTagExpression(), "");
  }

  function countControlTags(text) {
    return (String(text == null ? "" : text).match(controlTagExpression()) || []).length;
  }

  // A temporary projection; never pass this to card storage or export.
  function modelCardData(data) {
    return Object.fromEntries(MODEL_CARD_FIELDS.map((field) => [field,
      Array.isArray(data[field]) ? data[field].map(stripControlTags) : stripControlTags(data[field] || ""),
    ]));
  }

  function cleanTraitText(value) {
    if (typeof value === "string") return stripControlTags(value);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, typeof v === "string" ? stripControlTags(v) : v])
      );
    }
    return value;
  }

  function cleanTraitPoolList(list) {
    if (!Array.isArray(list)) return list;
    return list.map((item) => item && typeof item === "object"
      ? { ...item, label: cleanTraitText(item.label), prompt: cleanTraitText(item.prompt) }
      : item);
  }

  function modelPack(pack) {
    const data = pack.card ? modelCardData(pack.card.data) : null;
    const persona = { ...pack.persona };
    for (const field of ["displayName", "greeting", "systemPrompt", "summary"]) {
      persona[field] = stripControlTags(persona[field] || "");
    }
    if (data) Object.assign(persona, {
      displayName: data.name, greeting: data.first_mes,
      systemPrompt: data.system_prompt, summary: data.description,
    });
    const personalityTraitPool = Array.isArray(pack.personalityTraitPool)
      ? cleanTraitPoolList(pack.personalityTraitPool)
      : undefined;
    const rawSelected = Array.isArray(pack.card?.data?.extensions?.juzi?.selectedTraits)
      ? pack.card.data.extensions.juzi.selectedTraits
      : (Array.isArray(pack.selectedTraits) ? pack.selectedTraits : undefined);
    const selectedTraits = rawSelected ? [...rawSelected] : undefined;
    return { ...pack, name: stripControlTags(pack.name || ""), persona,
      ...(personalityTraitPool !== undefined ? { personalityTraitPool } : {}),
      ...(selectedTraits !== undefined ? { selectedTraits } : {}),
      ...(data ? { card: { ...pack.card, data } } : {}),
    };
  }

  function controlTagImportTip(card) {
    if (!card?.data) return "";
    const count = MODEL_CARD_FIELDS.reduce((sum, field) => {
      const values = Array.isArray(card.data[field]) ? card.data[field] : [card.data[field] || ""];
      return sum + values.reduce((total, text) => total + countControlTags(text), 0);
    }, 0);
    if (!count) return "";
    const i18n = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
    return i18n?.tOr("characters.import_card.control_tags", { count }, "") || "";
  }

  function tidyDisplay(text) {
    return String(text || "")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function hasControlTag(text) {
    return new RegExp(CONTROL_TAG_SOURCE).test(String(text == null ? "" : text));
  }

  function scanModelProtocol(text) {
    const raw = String(text == null ? "" : text);
    const protocolTag = new RegExp(String.raw`${MODEL_TAG_START}(?:${DSML_MARKER_START}${DSML_MARKER_END}(${DSML_TAG_NAMES.join("|")})|(think))(?=[\s/>]|$)((?:[^<>"']|"[^"]*"|'[^']*')*>)?`, "gi");
    let kept = "";
    let cursor = 0;
    let openName = "";
    let depth = 0;
    for (const match of raw.matchAll(protocolTag)) {
      const [, closing, dsmlName, thinkName, suffix] = match;
      const name = (dsmlName || thinkName).toLowerCase();
      if (!closing) {
        if (depth === 0) {
          kept += raw.slice(cursor, match.index);
          openName = name;
        }
        if (name === openName) depth++;
      } else if (depth === 0) {
        kept += raw.slice(cursor, match.index);
        cursor = match.index + match[0].length;
      } else if (name === openName && /^\s*>$/.test(suffix || "")) {
        depth--;
        if (depth === 0) {
          cursor = match.index + match[0].length;
          openName = "";
        }
      }
    }
    if (depth !== 0) return { text: kept, truncated: true };

    const tail = raw.slice(cursor);
    const partialTag = new RegExp(String.raw`${MODEL_TAG_START}${DSML_MARKER_START}(?:${DSML_MARKER_END}([a-z_]*)\s*)?$`, "i").exec(tail);
    const namePrefix = partialTag?.[2]?.toLowerCase() ?? "";
    if (partialTag && DSML_TAG_NAMES.some((name) => name.startsWith(namePrefix))) {
      return { text: kept + tail.slice(0, partialTag.index), truncated: true };
    }
    return { text: kept + tail, truncated: false };
  }

  function stripModelProtocol(text) {
    return scanModelProtocol(text).text;
  }

  function visibleDialogue(text, { cleanModelProtocol = true } = {}) {
    const dialogue = cleanModelProtocol
      ? scanModelProtocol(text)
      : { text: String(text ?? ""), truncated: false };
    return displayControlDialogue(dialogue);
  }

  function displayControlDialogue({ text: raw, truncated }) {
    // A truncated model response may end halfway through a known cue. Hide
    // that suffix without treating ordinary quoted <<text as protocol.
    const complete = stripControlTags(raw);
    const visible = complete.replace(/<<\s*address-asked\s*>?$/i, "").replace(/<<\s*(?:act|emo|expr|cue)\s*[:：](?:(?!<<)[\s\S])*(?=<<|$)/gi, "");
    if (visible === raw) return truncated ? raw.trimEnd() : raw;
    return tidyDisplay(visible);
  }

  function normalizeId(value) {
    const trimmed = String(value || "").trim();
    if (!trimmed) return "";
    return /^[\x00-\x7F]+$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  }

  function parseInner(inner, { accepts = () => true, takeLast = false } = {}) {
    const normalized = String(inner || "")
      .replace(/：/g, ":")
      .replace(/｜/g, "|");
    let action = null;
    let emotion = null;
    for (const part of normalized.split("|")) {
      const matched = part.trim().match(/^(act|emo)\s*:\s*(.*)$/i);
      if (!matched) continue;
      const value = normalizeId(matched[2]);
      if (!value) continue;
      const key = matched[1].toLowerCase();
      if (!accepts(value)) continue;
      if (key === "act" && (takeLast || !action)) action = value;
      if (key === "emo" && (takeLast || !emotion)) emotion = value;
    }
    return { action, emotion };
  }

  function parseControlDialogue(text, options) {
    const cleaned = scanModelProtocol(text);
    let action = null;
    let emotion = null;
    cleaned.text.replace(controlTagExpression(), (_, inner) => {
      const cue = parseInner(inner, options);
      if (cue.action && (options?.takeLast || !action)) action = cue.action;
      if (cue.emotion && (options?.takeLast || !emotion)) emotion = cue.emotion;
      return "";
    });
    return { display: displayControlDialogue(cleaned), action, emotion };
  }

  /**
   * Tag on the spoken line wins. keepPreset preserves an action that was
   * already chosen (model tool call); the tag is still stripped from display.
   */
  function resolveSpokenAction(presetAction, cue, options) {
    if (options && options.keepPreset && presetAction) return presetAction;
    if (cue && cue.action) return cue.action;
    if (cue && cue.emotion) return cue.emotion;
    return presetAction || null;
  }

  const { stateKey } = capabilities;

  function playableCue(pack, cue, settings) {
    if (!cue) return null;
    return [cue.action, cue.emotion].map(id => stateKey({ states: Object.fromEntries(capabilities.availableActions(pack, settings).map(id => [id, true])) }, id)).find(Boolean) || null;
  }

  function chooseAction(pack, presetAction, cue, options) {
    const valid = action => capabilities.availableActions(pack, options?.settings).includes(action) ? action : null;
    if (options?.keepPreset && valid(presetAction)) return presetAction;
    return playableCue(pack, cue, options?.settings) || valid(presetAction);
  }

  function openingRaw(pack) {
    const greeting = pack?.persona?.greeting;
    if (typeof greeting === "string" && greeting.trim()) return greeting;
    const first = pack?.card?.data?.first_mes;
    if (typeof first === "string" && first.trim()) return first;
    return "";
  }

  function textForChatRow(role, text) {
    const raw = text == null ? "" : String(text);
    if (role === "user" || role === "meta") return raw;
    return visibleDialogue(raw);
  }

  return {
    stripControlTags,
    stripModelProtocol,
    countControlTags,
    modelCardData,
    modelPack,
    controlTagImportTip,
    visibleDialogue,
    parseControlDialogue,
    resolveSpokenAction,
    playableCue,
    chooseAction,
    openingRaw,
    textForChatRow,
  };
});
