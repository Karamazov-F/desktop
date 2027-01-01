"use strict";

const { isDeepStrictEqual } = require("node:util");
const { getLanguage } = require("../lib/i18n");
const { createFreshness } = require("../lib/freshness");
const { stripModelProtocol } = require("../lib/control-tags");
const { prepareModelPack } = require("../lib/prompt-assembly");
const { clipDurations, vocabularyOf } = require("../lib/script-library");
const { createScheduleClient, scheduleEntryToScript } = require("../lib/script-schedule-client");
const { canRequestSchedule } = require("../lib/script-schedule-planner");
const diagnostics = require("./behavior-diagnostics");

function sameConnection(before, after) {
  return before?.deepseekApiKey?.trim() === after?.deepseekApiKey?.trim() &&
    before?.deepseekBaseUrl === after?.deepseekBaseUrl && before?.deepseekModel === after?.deepseekModel &&
    isDeepStrictEqual(before?.modelConnection, after?.modelConnection);
}

function recentDialogue(rows) {
  const turns = [];
  for (const row of rows) {
    if (row.role !== "user" && row.role !== "assistant") continue;
    const text = stripModelProtocol(row.content ?? "").trim();
    if (!text) continue;
    const at = Date.parse(row.contextMeta?.at ?? row.at);
    if (row.role === "user" || !turns.length) turns.push({ text, at });
    else {
      const turn = turns.at(-1);
      turn.text += "\n" + text;
      if (Number.isFinite(at)) turn.at = at;
    }
  }
  return turns.slice(-6);
}

function createScriptScheduleHost({ tree, getRecentEvents, getHistory, record, budget, transport, clock, timers,
  getLocale = getLanguage, canStart = () => true }) {
  let pack, settings, vocabulary, durations, client, source, stopped, queued;
  const onLog = ({ kind, ...fields }) => record(kind, fields);
  const freshness = createFreshness({ onStaleDrop: onLog });

  function createClient(openingGreeting) {
    return createScheduleClient({
      budget, transport, clock, timers, freshness, openingGreeting,
      getContext() {
        const context = tree.scheduleContext();
        return { ...context, visible: context.visible && canStart(), settings };
      },
      getRequestContext() {
        const modelPack = prepareModelPack(pack);
        const facts = tree.scheduleFacts();
        const reachable = [facts.desktopAvailable && "desktop", facts.wallpaperAvailable && "wallpaper"]
          .filter(space => space && Object.hasOwn(vocabulary.surfaces, space));
        return { roleCard: modelPack.card?.data,
          persona: [modelPack.persona.systemPrompt, modelPack.persona.summary].filter(Boolean).join("\n"),
          library: pack.scriptData?.library, vocabulary, durations, facts, reachable,
          locale: getLocale(), events: getRecentEvents(), dialogue: recentDialogue(getHistory(pack.id)) };
      },
      playEntry(entry, options) {
        const locale = getLocale();
        return tree.playSchedule({ ...scheduleEntryToScript(entry, { vocabulary, locale }), durations }, { ...options, locale });
      },
      playLocalGreet: tree.playScheduleLocalGreet,
      onRequest() {
        const requestedPack = pack;
        return event => diagnostics.recordSchedule(requestedPack, event);
      },
      onIdleSource: value => { source = value; },
      onLog,
    });
  }

  function restartClient({ quiet = false } = {}) {
    const { openingGreetingSpoken } = tree.scheduleContext();
    const opening = { ...client.getOpeningGreeting(), spoken: quiet || openingGreetingSpoken };
    client.stop();
    source = "local";
    client = createClient(opening);
  }

  function tick() { client?.tick(); }
  function wake() {
    if (stopped || queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; tick(); });
  }

  return {
    update(next, nextSettings, replaced = false) {
      if (stopped) return;
      const roleChanged = pack?.id !== next?.id;
      if (roleChanged) {
        client?.stop({ roleChanged: true });
        client = null;
        source = "local";
      }
      if (next && (next !== pack || replaced)) {
        vocabulary = next.scriptData?.library.liveVocabulary ?? vocabularyOf(next);
        durations = next.scriptData?.durations ?? clipDurations(next, vocabulary);
      }
      const before = settings;
      settings = nextSettings;
      pack = next;
      if (next) {
        if (!client) client = createClient();
        else if (replaced || !sameConnection(before, nextSettings) ||
            (canRequestSchedule(before) && !canRequestSchedule(nextSettings))) restartClient();
      }
      wake();
    },
    tick, wake,
    resetForPrivacy(roleId) {
      if (stopped || !client || pack?.id !== roleId) return;
      // Keep the appearance deadline and check whether the first line actually displayed.
      restartClient();
      wake();
    },
    enterQuiet() {
      if (!stopped && client) restartClient({ quiet: true });
    },
    ownsIdle: () => source === "schedule",
    idleWindowMs: () => client?.idleWindowMs() ?? Infinity,
    requestTool(roleId) {
      if (!client || pack?.id !== roleId || tree.scheduleContext().quiet || !canStart() || !canRequestSchedule(settings)) return undefined;
      const current = client;
      return args => client === current && canStart() && canRequestSchedule(settings)
        ? current.handleRequestReschedule(args) : { ok: false, error: "stale" };
    },
    stop() {
      stopped = true;
      client?.stop();
      client = null;
      source = "local";
    },
  };
}

module.exports = { createScriptScheduleHost };
