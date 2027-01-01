const { dialogueWalkAction: walkAction } = require("./capability-catalog");
const promptConfig = require("./prompt-config");
/**
 * Local dialogue engine for character packs (no network).
 * pack.dialogue: { onAction, rules, fallback, fallbackAction }
 */
const { parseControlDialogue, chooseAction } = require("./control-tags");

function pick(list) {
  if (!Array.isArray(list) || !list.length) return "";
  return list[Math.floor(Math.random() * list.length)];
}

function lineForAction(pack, actionKey) {
  const lines = pack?.dialogue?.onAction?.[actionKey];
  return parseControlDialogue(pick(lines) || "").display;
}

function spokenLine(text, presetAction, options, speaker) {
  const cue = parseControlDialogue(text);
  return {
    text: cue.display,
    action: chooseAction(speaker, presetAction, cue, options),
    emotion: cue.emotion,
  };
}

function greeting(pack) {
  const raw = pack?.persona?.greeting;
  if (typeof raw === "string" && raw.trim()) {
    const cue = parseControlDialogue(raw);
    if (cue.display || cue.action || cue.emotion) return cue.display;
  }
  return lineForAction(pack, "meow") || promptConfig.uiText("local_hi", "dialogue.local.hi");
}

function inferWalkMove(text) {
  const raw = String(text || "");
  const lower = raw.toLowerCase();
  const walkish =
    /走|走路|散步|过来|挪一?下|动一?下|移动|过去|走开/.test(raw) || // i18n-keep: 识别用户输入的中文移动意图
    /\b(walk|come here|go away)\b/i.test(lower);
  if (!walkish) return null;
  const left = /左|向左|\bleft\b/.test(lower); // i18n-keep: 识别用户输入的中文移动意图
  const right = /右|向右|\bright\b/.test(lower); // i18n-keep: 识别用户输入的中文移动意图
  const up = /向上|往上|上边|\bup\b/.test(lower); // i18n-keep: 识别用户输入的中文移动意图
  const down = /向下|往下|下边|\bdown\b/.test(lower); // i18n-keep: 识别用户输入的中文移动意图
  if (left && !right) return { direction: "left", distance: 220 };
  if (right && !left) return { direction: "right", distance: 220 };
  if (up && !down) return { direction: "up", distance: 160 };
  if (down && !up) return { direction: "down", distance: 160 };
  return { direction: "current", distance: 220 };
}

/**
 * @returns {{ text: string, action: string|null, matched: boolean, move?: {direction: string, distance: number}|null, emotion?: string|null }}
 */
function reply(pack, userText, settings = {}) {
  const capabilities = require("./capability-catalog").surfaceCapabilities(pack, settings);
  const text = String(userText || "").trim();
  const d = pack?.dialogue || {};
  if (!text) {
    const raw =
      typeof pack?.persona?.greeting === "string" && pack.persona.greeting.trim()
        ? pack.persona.greeting
        : pick(d.onAction?.meow) || promptConfig.uiText("local_hi", "dialogue.local.hi");
    const spoken = spokenLine(raw, "meow", { settings }, pack);
    return {
      text: spoken.text,
      action: spoken.action,
      emotion: spoken.emotion,
      matched: true,
      move: null,
    };
  }
  const inferredMove = inferWalkMove(text);
  const move = inferredMove && (capabilities.directions.includes(inferredMove.direction) ||
    (inferredMove.direction === "current" && capabilities.directions.length)) ? inferredMove : null;
  const lower = text.toLowerCase();
  for (const rule of d.rules || []) {
    const kws = Array.isArray(rule.keywords) ? rule.keywords : [];
    const hit = kws.some((k) => {
      const key = String(k);
      return key === key.toLowerCase()
        ? lower.includes(key)
        : text.includes(key);
    });
    if (hit) {
      const preset = move ? walkAction(pack) || rule.action || null : rule.action || null;
      const spoken = spokenLine(pick(rule.lines) || pack?.persona?.greeting || "", preset, { settings }, pack);
      return {
        text: spoken.text,
        action: move ? null : spoken.action,
        emotion: spoken.emotion,
        matched: true,
        move: move || null,
      };
    }
  }
  if (move) {
    const action = walkAction(pack);
    const spoken = spokenLine(pick(d.onAction?.[action]) || pick(d.fallback) || promptConfig.uiText("local_yes", "dialogue.local.yes"), action, {
      keepPreset: false, settings,
    }, pack);
    return {
      text: spoken.text,
      action: null,
      emotion: spoken.emotion,
      matched: true,
      move,
    };
  }
  const spoken = spokenLine(pick(d.fallback) || promptConfig.uiText("local_wait", "dialogue.local.wait"), d.fallbackAction || null, { settings }, pack);
  return {
    text: spoken.text,
    action: spoken.action,
    emotion: spoken.emotion,
    matched: false,
    move: null,
  };
}

function chatterLine(pack) {
  const pool = [];
  const onAction = pack?.dialogue?.onAction || {};
  for (const lines of Object.values(onAction)) {
    if (Array.isArray(lines)) pool.push(...lines);
  }
  if (Array.isArray(pack?.dialogue?.fallback)) pool.push(...pack.dialogue.fallback);
  if (pack?.persona?.greeting) pool.push(pack.persona.greeting);
  return parseControlDialogue(pick(pool) || promptConfig.uiText("local_empty", "dialogue.local.empty")).display || promptConfig.uiText("local_empty", "dialogue.local.empty");
}

module.exports = { pick, lineForAction, greeting, reply, inferWalkMove, chatterLine };
