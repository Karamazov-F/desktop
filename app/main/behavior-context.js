"use strict";
const promptConfig = require("../lib/prompt-config");
const { instantScripts, playInstant, nestFailure } = require("../lib/instant-script");
const { canOfferReservation } = require("../lib/script-schedule-client");
const { surfaceCapabilities } = require("../lib/capability-catalog");
const { positionFailure } = require("./pet-position-motion");
const { spaceFailure } = require("./pet-space-travel");

// Records and poke wakes require a usable model.
function modelConfigured(pub) { return Boolean(pub?.deepseekEnabled && pub.hasDeepseekKey && !pub.keyUnreadable); }

const acceptedReply = reply => reply && !reply.stale && !reply.error &&
  reply.source && !["local", "local-fallback", "llm-error", "model-unavailable"].includes(reply.source);

const { t } = require("../lib/i18n");
const rarityKeys = { common: "food.rarity.common", green: "food.rarity.green", blue: "food.rarity.blue",
  purple: "food.rarity.purple", orange: "food.rarity.orange" };
const foodDescription = item => `${t(item.nameKey, undefined, "en")} (${t(rarityKeys[item.rarity], undefined, "en")}, ${t(item.descriptionKey, undefined, "en")})`;
const foodList = items => items.map(item => `${foodDescription(item)} × ${item.count}`).join("; ") || t("food.context.none", undefined, "en");

// Concurrent turns may peek overlapping records; commitForModel() is idempotent
// by record id so whichever turn succeeds first advances the watermark cleanly.
async function withBehaviorRecord(options, invoke, accepted = acceptedReply) {
  const agent = require("../lib/agent");
  const { activePack, presentSettings } = require("./state");
  const log = require("./behavior-log");
  const packId = options.pack?.id, version = agent.sessionVersion(packId);
  const isCurrent = () => {
    try { return !options.signal?.aborted && (options.currentRoleId ? options.currentRoleId() : activePack()?.id) === packId &&
      agent.isSessionCurrent(packId, version) && (!options.isTurnCurrent || options.isTurnCurrent() === true); }
    catch (_) { return false; }
  };
  let token, behaviorRecord;
  if (isCurrent() && modelConfigured(presentSettings(options.settings))) {
    token = log.peekForModel();
    if (token.lines.length) behaviorRecord = { text: promptConfig.loadText("behavior-record-skill.md", {
      records: token.lines.join("\n"),
      omitted: token.dropped ? promptConfig.loadText("behavior-record-dropped.md", { count: token.dropped }).trim() : "",
    }).trim() };
    const food = require("./pet-space-runtime").getActive()?.food?.context(packId);
    if (food && (food.earned.length || food.eaten.length || food.chasing)) {
      const section = promptConfig.loadText("behavior-food-context.md", {
        earned: foodList(food.earned), eaten: foodList(food.eaten),
        chasing: food.chasing ? t("food.context.chasing", { food: foodDescription(food.chasing) }, "en") : "",
      }).trim();
      behaviorRecord = { text: [behaviorRecord?.text, section].filter(Boolean).join("\n\n") };
    }
  }
  const reply = await invoke(behaviorRecord, isCurrent);
  if (!isCurrent()) return { text: "", stale: true };
  if (token && accepted(reply)) log.commitForModel(token);
  return reply;
}

function runAgentTurn(options) {
  const runtime = require("./pet-space-runtime").getActive();
  const surface = runtime?.space?.snapshot()?.activeSurface || "pet";
  const presentation = runtime?.presentation();
  const background = options.userInitiated === false || options.backgroundBehavior === true;
  const priority = options.userInitiated ? "chat" : ["poke", "food"].includes(options.turnSource) ? "event" : "background";
  const ticket = runtime?.tree?.issueModelTicket?.(priority === "chat" ? "chat" : "event");
  return withBehaviorRecord(options, (behaviorRecord, isTurnCurrent) => {
    const canPresent = () => presentation?.isCurrent() === true;
    const canProceed = () => isTurnCurrent() && canPresent();
    const throughTree = () => background && runtime?.tree?.enabled();
    function refuse(op, reason) {
      if (op === "nest") {
        if (reason === "moving") return nestFailure("moving", "pet.travel.in_progress");
        if (reason === "direct-operation") {
          if (runtime?.space?.snapshot()?.space === "wallpaper") return nestFailure("wallpaper", "pet.nest.wallpaper");
          const state = runtime?.modelSelfState?.(options.pack?.id);
          if (state?.held || runtime?.tree?.isHeld?.()) return nestFailure("held", "pet.nest.held");
          if (runtime?.tree?.isAirborne?.()) return nestFailure("airborne", "pet.nest.airborne");
        }
        if (["stale", "stale-turn", "gate"].includes(reason)) return nestFailure("stale", "pet.action.stale");
        return nestFailure("interrupted", "pet.nest.interrupted");
      }
      if (reason === "stale" || reason === "stale-turn") return { ok: false, reason: "stale", error: "The character has left the original space." };
      if (!["walk", "space"].includes(op)) return { ok: false, reason };
      if (throughTree()) return { ok: false, reason: "behavior-tree-rejected" };
      const failure = reason === "moving" ? reason : "interrupted";
      return op === "space" ? spaceFailure(failure, runtime?.space?.snapshot()?.space)
        : positionFailure(failure, runtime?.modelPosition?.()?.position);
    }
    function play(fragment, { signal, modelSignal, line, onReceipt }) {
      const op = fragment.script.steps[0].op;
      function execute(step, context) {
        const { signal, pausedScript } = context;
        if (op === "nest") return runtime.router.setNest({ to: step.toNest, signal }, { ownedByTree: pausedScript });
        if (op === "act" || op === "pose") {
          const result = options.applyPlay?.(step.performance ?? step.posture, line, undefined, { pausedScript, signal });
          onReceipt?.(result);
          return result ?? true;
        }
        const type = op === "space" ? "move_to_space" : "move_to";
        const request = op === "space" ? { to: step.toSpace, signal } : { to: step.toRatio ?? step.to, run: step.run, signal };
        if (throughTree()) {
          const proposed = runtime.tree.propose({ ...request, type }, { signal, canProceed, pausedScript });
          if (op !== "space" || !options.onSpaceReceipt) return proposed;
          return proposed.then(result => {
            if (result.ok) options.onSpaceReceipt(step.toSpace);
            return result;
          });
        }
        return op === "space" ? runtime.moveToSpace(request) : runtime.moveToPosition({ ...request, source: "model", ownedByTree: pausedScript });
      }
      const refusal = reason => refuse(op, reason);
      if (ticket && modelSignal && options.runChatReaction) {
        return options.runChatReaction(({ signal, isCurrent }) => runtime.tree.modelReact(fragment, {
          ticket, priority, signal: AbortSignal.any([modelSignal, signal]), isCurrent, canPresent, refuse: refusal,
        }));
      }
      if (ticket) return runtime.tree.modelReact(fragment, { ticket, priority, signal, isCurrent: isTurnCurrent, canPresent,
        execute: fragment.legacy ? execute : undefined, refuse: refusal });
      // Runtime-less callers still use the same playback and raw step receipt.
      if (!canProceed()) return Promise.resolve(refusal("stale"));
      return playInstant(fragment, { signal, facts: () => ({ space: surface === "wallpaper" ? "wallpaper" : "desktop" }),
        execute }).done.then(result => result.receipt);
    }
    const reschedule = canOfferReservation(options) ? runtime?.scriptSchedule?.requestTool(options.pack?.id) : undefined;
    return require("../lib/agent").runAgentTurn({ ...options, settings: { ...options.settings, surface }, behaviorRecord,
      isTurnCurrent: options.isReceiptCurrent ?? isTurnCurrent,
      requestReschedule: reschedule && (args => isTurnCurrent() ? reschedule(args) : { ok: false, error: "stale" }),
      getPosition: () => runtime?.modelPosition?.(),
      getPetSelfState: () => runtime?.modelSelfState?.(options.pack?.id),
      instantPlayer: { position: Boolean(runtime?.moveToPosition), travel: Boolean(runtime?.moveToSpace && options.pack?.wallpaper),
        nest: Boolean(runtime?.router?.setNest), react: Boolean(ticket), play },
    });
  });
}
function playDeferredBody(pack, action, { signal, canProceed, execute }) {
  const runtime = require("./pet-space-runtime").getActive();
  const surface = runtime?.space?.snapshot()?.activeSurface || "pet";
  const { rests } = surfaceCapabilities(pack, { surface });
  const fragment = instantScripts(pack, { surface, allowSay: false }).compile(
    rests.includes(action) ? { posture: action } : { performance: action }, true);
  if (!fragment.ok || !canProceed()) return;
  const ticket = runtime?.tree?.issueModelTicket?.("event");
  const run = (step, context) => execute(step.performance ?? step.posture, context);
  if (ticket) return runtime.tree.modelReact(fragment, { ticket, priority: "background", signal,
    isCurrent: canProceed, canPresent: canProceed, execute: run, refuse: reason => ({ ok: false, reason }) });
  return playInstant(fragment, { signal, facts: () => ({ space: surface === "wallpaper" ? "wallpaper" : "desktop" }),
    execute: run }).done;
}

module.exports = { runAgentTurn, withBehaviorRecord, modelConfigured, playDeferredBody };
