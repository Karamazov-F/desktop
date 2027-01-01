// Synchronous current-surface behavior capabilities, shared by Node and renderers.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(() => require("./i18n"));
  else root.PetCapabilityCatalog = factory(() => root.PetI18n);
})(typeof globalThis !== "undefined" ? globalThis : this, function (i18n) {
"use strict";
const t = (key, params, language) => i18n().t(key, params, language);
const MOVE_IDS = new Set(["walk", "run", "trot"]);
const MOVE_DIRECTIONS = Object.freeze(["left", "right", "up", "down"]);
const LEGACY_PERFORMANCES = ["meow", "wave", "happy", "stretch", "petted"];
const POSTURES = ["idle", "sleep", "sit", "lie", "stand"];
function disabledPetAction(id) {
  return /^(?:(?:walk|trot|sleep)_(?:start|stop|enter|exit)|run_.*)$/i.test(id);
}
function internalAction(pack, id) {
  const key = String(id).toLowerCase();
  return disabledPetAction(key) || [...POSTURES, "blink", "walk", "run", "trot", "@grab", "near", "approach", "return"].includes(key) ||
    /(?:^|_)(?:start|stop|enter|exit)(?:_|$)/i.test(id) || (pack?.transitionClips || []).includes(id) ||
    Object.values(pack?.transitions || {}).some(edges => Object.values(edges || {}).includes(id));
}
function validatePerformances(value, pack, field = "performances") {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(t("capability.performance_array", { field }));
  }
  for (const id of value) {
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) ||
        !Object.hasOwn(pack?.states || {}, id) || internalAction(pack, id)) {
      throw new Error(t("capability.performance_id", { field, id: JSON.stringify(id) }));
    }
  }
  return [...new Set(value)];
}
function surfaceCapabilities(pack, settings = {}) {
  const surface = settings.surface || (settings.wallpaperEnabled && pack?.wallpaper ? "wallpaper" : "pet");
  const data = surface === "wallpaper" ? pack?.wallpaper : settings.hidden === true ? null : pack;
  const has = id => Object.hasOwn(data?.states || {}, id) && Boolean(data.states[id]?.frames?.length);
  const declared = data?.performances;
  const legacy = Array.isArray(data?.behaviors) || Array.isArray(data?.emotions)
    ? [...(data?.behaviors || []), ...(data?.emotions || [])] : LEGACY_PERFORMANCES;
  const performances = (declared === undefined ? LEGACY_PERFORMANCES.filter(id => legacy.includes(id)) : declared)
    .filter(id => has(id) && !internalAction(data, id) && id !== data?.enter && id !== data?.exit);
  const rests = POSTURES.filter(has);
  const gait = ["walk", "run", "trot"].find(has) || null;
  const directions = gait && (surface === "pet" || data?.ground) ? (surface === "pet" ? ["left", "right"] : MOVE_DIRECTIONS.slice()) : [];
  return { surface, performances: [...new Set(performances)], rests, directions, gait };
}
function validateMovement(args, directions = MOVE_DIRECTIONS, { maxDistance = 900, language } = {}) {
  if (!directions.includes(args?.direction)) return { ok: false, error: t("pet.action.not_executed", { reason: t("capability.move_direction", undefined, language) }, language) };
  const distance = args.distance === undefined ? 220 : args.distance;
  if (typeof distance !== "number" || !Number.isFinite(distance) || distance < 1 || distance > maxDistance) {
    return { ok: false, error: t("pet.action.not_executed", { reason: t("capability.move_distance", { maxDistance }, language) }, language) };
  }
  return { ok: true, direction: args.direction, distance };
}
const behaviorResolvers = {
  perform(behavior, capabilities) {
    if (capabilities.performances.includes(behavior.action))
      return { ok: true, behavior: { type: "perform", action: behavior.action }, action: behavior.action, move: null };
  },
  rest(behavior, capabilities) {
    if (capabilities.rests.includes(behavior.posture))
      return { ok: true, behavior: { type: "rest", posture: behavior.posture }, action: behavior.posture, move: null };
  },
  move(behavior, capabilities, movementLimits) {
    const move = validateMovement(behavior, capabilities.directions, movementLimits);
    if (!move.ok) return move;
    return { ok: true, behavior: { type: "move", direction: move.direction, distance: move.distance },
      action: capabilities.gait || "walk", move: { direction: move.direction, distance: move.distance } };
  },
};
const behaviorTypes = Object.freeze(Object.keys(behaviorResolvers));
function resolveBehavior(behavior, capabilities, movementLimits = {}) {
  return (typeof behavior?.type === "string" && Object.hasOwn(behaviorResolvers, behavior.type) &&
    behaviorResolvers[behavior.type](behavior, capabilities, movementLimits)) ||
    { ok: false, error: t("pet.action.not_executed", { reason: t("capability.behavior_unavailable", undefined, movementLimits.language) }, movementLimits.language) };
}

function availableActions(pack, settings = {}) { return surfaceCapabilities(pack, settings).performances; }
function behaviorIds(pack, settings = {}) { return availableActions(pack, settings); }
function emotionIds(pack, settings = {}) { return availableActions(pack, settings); }

const CLICK_IDS = Object.freeze(["meow", "wave", "happy"]);
const AMBIENT_IDS = Object.freeze(["stretch", "happy", "meow", "wave"]);
const REST_IDS = Object.freeze(["sleep"]);
const REFLEX_MOVE_IDS = Object.freeze(["walk", "run"]);

function hasState(pack, id) {
  return Boolean(pack?.states?.[id]?.frames?.length);
}

function reflexCatalog(pack) {
  const c = surfaceCapabilities(pack);
  return { idle: c.rests.includes("idle") ? "idle" : null,
    blink: hasState(pack, "blink") ? "blink" : null,
    clicks: c.performances.filter(id => CLICK_IDS.includes(id)), ambient: c.performances,
    rest: c.rests.filter(id => id !== "idle"), moves: c.directions.length ? [c.gait] : [], canSlide: false };
}
function stateKey(pack, id) {
  if (!id || !pack?.states) return null;
  if (Object.hasOwn(pack.states, id)) return id;
  const lower = String(id).toLowerCase();
  if (lower !== id && Object.hasOwn(pack.states, lower)) return lower;
  return null;
}

function packActions(pack) { return availableActions(pack); }
const ACTION_LABEL_KEYS = new Map([
  ["idle", "menu.action.idle"],
  ["blink", "menu.action.blink"],
  ["sleep", "menu.action.sleep"],
  ["sit", "capability.rest.sit"],
  ["lie", "capability.rest.lie"],
  ["stand", "capability.rest.stand"],
  ["stretch", "menu.action.stretch"],
  ["meow", "menu.action.meow"],
  ["wave", "menu.action.wave"],
  ["happy", "menu.action.happy"],
  ["walk", "menu.action.walk"],
  ["run", "menu.action.run"],
  ["trot", "menu.action.trot"],
  ["petted", "menu.action.petted"],
  ["grab", "menu.action.grab"],
  ["sleep_enter", "menu.action.sleep_enter"],
  ["sleep_exit", "menu.action.sleep_exit"],
]);

function actionLabel(pack, id, { surface = "pet", language = i18n().getLanguage(), fallbackLanguage = language } = {}) {
  const state = (surface === "wallpaper" ? pack?.wallpaper : pack)?.states?.[id];
  const texts = pack?.texts;
  const keyInPack = state?.labelKey;
  const entry = keyInPack && Object.hasOwn(texts?.entries || {}, keyInPack) && texts.entries[keyInPack];
  const localized = entry && (Object.hasOwn(entry, language) ? entry[language] : entry[texts.locales[0]]);
  if (localized) return localized;
  if (typeof state?.label === "string" && state.label.trim()) return state.label;
  const key = ACTION_LABEL_KEYS.get(id);
  const fallbackKey = "characters.custom_action";
  const label = key && i18n().t(key, undefined, fallbackLanguage);
  return label && label !== key ? label : i18n().t(fallbackKey, undefined, fallbackLanguage);
}

function menuEntries(pack, settings = {}) {
  const c = surfaceCapabilities(pack, settings);
  const directionLabels = { left: "capability.move.left", right: "capability.move.right", up: "capability.move.up", down: "capability.move.down" };
  const labelFor = id => actionLabel(pack, id, { surface: c.surface });
  return [
    ...c.performances.map(action => ({ id: action, label: labelFor(action),
      behavior: { type: "perform", action } })),
    ...c.rests.map(posture => ({ id: `rest:${posture}`, label: labelFor(posture),
      behavior: { type: "rest", posture } })),
    ...c.directions.map(direction => ({ id: `move:${direction}`, label: t(directionLabels[direction]),
      behavior: { type: "move", direction, distance: 220 } })),
  ];
}
function menuActionIds(pack, settings) { return menuEntries(pack, settings).map(entry => entry.id); }
function allowsMenuAction(pack, id, settings) { return menuActionIds(pack, settings).includes(id); }
function dialogueWalkAction(pack) {
  const c = surfaceCapabilities(pack);
  return c.directions.length ? c.gait : null;
}

return { actionLabel, disabledPetAction, menuEntries, surfaceCapabilities, validatePerformances, validateMovement, resolveBehavior, behaviorTypes, internalAction, availableActions, behaviorIds, emotionIds,
  packActions, menuActionIds, allowsMenuAction, dialogueWalkAction,
  reflexCatalog, stateKey, CLICK_IDS, AMBIENT_IDS, REST_IDS, MOVE_IDS, REFLEX_MOVE_IDS,
  MOVE_DIRECTIONS };
});
