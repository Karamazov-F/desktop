const requestAudit = require("./request-audit");
const promptConfig = require("./prompt-config");
const { unconfirmedEffect, unbackedScene, readEvidence } = require("./chat-receipts");
const { createMemoryToolTurn } = require("./memory-tool-turn");
const { SCHEDULE_TOOL } = require("./schedule-controls");
const { REQUEST_RESCHEDULE_TOOL, sceneTool, canOfferReservation } = require("./script-schedule-client");
const { modelAvailability } = require("./model-availability");
const { toolCapability, rejectsTools } = require("./model-capabilities");
const { parseControlDialogue, chooseAction, stripModelProtocol } = require("./control-tags");
const { assemblePrompt, promptMessages, prepareModelPack } = require("./prompt-assembly");
const { annotateReply, safeErrorDetails } = require("./user-errors");
const memory = require("./memory");
const { chatCompletionsRetry, DEFAULT_CHAT_MAX_TOKENS = 4096 } = require("./deepseek");
const { describeScreenshot } = require("./vision");
const { validateReplyOptions } = require("./reply-options");
const { llmFailure, unavailableReply, toolTraceToken } = require("./llm-failure");
const { withCurrentTime, historyMinute } = require("./time-context");
const expressions = require("./model-expressions");
const { destination, positionPrompt, resultText, refusedText } = require("./model-position");
const { instantScripts, nestFailure, standalonePlayer } = require("./instant-script");
const { t, getLanguage } = require("./i18n");
const { createModelTurn, createToolRefusals, MAX_CHAT_ROUNDS: MAX_ROUNDS, MAX_CHAT_TURN_MS: MAX_TURN_MS } = require("./model-turn");
const { USER_NOT_CONFIRMED } = require("./user-tool-cap");
const { needsTurnConfirmation, features } = require("./feature-registry");
const {
  toolDefs,
  normalizeToolName,
  allowedToolNames,
  validatePlayAction,
  validateRest,
  NEST_TOOL,
} = require("./tools");

const sessions = new Map();
const sessionVersions = new Map();
const MAX_SESSION_MESSAGES = 100;
let nextSessionRef = 0;

const CHAT_DIARY_TOOL_NAMES = new Set([
  "get_local_time",
  "search_diary",
  "read_diary_excerpt",
  "open_diary",
]);
const CHAT_HISTORY_TOOL_NAMES = new Set(["search_chat_history", "read_chat_history_excerpt"]);

function diaryHostReady(host) {
  return Boolean(
    host &&
      typeof host.tools === "function" &&
      typeof host.execute === "function"
  );
}

function turnSuperseded(isTurnCurrent) {
  if (typeof isTurnCurrent !== "function") return false;
  try {
    return isTurnCurrent() !== true;
  } catch {
    return true;
  }
}

function stringifyDiaryToolResult(payload) {
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({ ok: false, error: promptConfig.text("tool_serialization_failed") });
  }
}

function mergeChatDiaryTools(baseTools, allowed, chatDiaryTools) {
  const tools = baseTools.slice();
  const seen = new Set(tools.map((t) => normalizeToolName(t.function?.name)));
  for (const def of chatDiaryTools.tools() || []) {
    const name = normalizeToolName(def?.function?.name || def?.name);
    if (!CHAT_DIARY_TOOL_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    tools.push(def);
    allowed.add(name);
  }
  return tools;
}

function sessionKey(packId) {
  return String(packId || "default");
}

function getHistory(packId) {
  return sessions.get(sessionKey(packId))?.slice() ?? [];
}

function pushHistory(packId, role, content, meta) {
  const key = sessionKey(packId);
  if (!sessions.has(key)) sessions.set(key, []);
  const h = sessions.get(key);
  const text = String(content || "");
  h.push({ role, content: !meta && role !== "user" ? text.slice(0, 8000) : text,
    sessionRef: meta?.ref || `session-${++nextSessionRef}`,
    ...(meta ? { contextMeta: meta } : { at: new Date().toISOString() }) });
  if (h.length > MAX_SESSION_MESSAGES) h.shift();
}

function sessionContextRows(packId) {
  return getHistory(packId).map(row => ({ role: row.role, text: row.content, ref: row.sessionRef,
    event_date: row.contextMeta?.date, at: row.contextMeta?.at ?? row.at,
    timezone: row.contextMeta?.timezone || row.timezone }));
}

function buildSystemPrompt(pack, settings, mem) {
  return assemblePrompt({ pack, settings, mem }).segments.map((segment) => segment.content).join("\n");
}

function clearSessions() {
  for (const key of new Set([...sessions.keys(), ...sessionVersions.keys()])) {
    sessionVersions.set(key, sessionVersion(key) + 1);
  }
  sessions.clear();
  require("./chat-context").clearAllContexts();
}

function clearSession(packId, userData, options) {
  const key = sessionKey(packId);
  sessions.delete(key);
  sessionVersions.set(key, sessionVersion(packId) + 1);
  require("./chat-context").clearRoleContext(key, userData, options);
}

function sessionVersion(packId) {
  return sessionVersions.get(sessionKey(packId)) || 0;
}

function isSessionCurrent(packId, version) {
  return sessionVersion(packId) === version;
}

function invalidateSession(packId) {
  sessionVersions.set(sessionKey(packId), sessionVersion(packId) + 1);
}

function visionIsOn(settings, allowVision = true) {
  return Boolean(settings?.visionEnabled && allowVision);
}

async function runAgentTurn({
  pack,
  settings,
  userText,
  userData,
  captureScreen,
  applyPlay,
  moveToPosition, moveToSpace, getPosition, setNest, getPetSelfState, instantPlayer,
  allowVision = true,
  notifyCapture,
  signal,
  userInitiated = false,
  backgroundBehavior,
  userToolCap,
  requestTarot,
  requestDailyTarot,
  fixedEventContext,
  scheduleEventContext,
  createScheduleEvent,
  requestReschedule,
  behaviorRecord,
  allowEmptyReply = false,
  allowDisplayPlan = false,
  onMemoryChanged,
  chatDiaryTools,
  isTurnCurrent,
  forgetMemory,
  chatContext,
  recentHistory,
  memorySources,
  memorySnapshot,
  deferHistory = false,
  onStage,
  now = () => new Date(),
  turnSource, turnOwner, beforeModelRequest, midDir,
}, vision) {
  pack = prepareModelPack(pack);
  const player = instantPlayer ?? standalonePlayer({ surface: settings.surface, moveToPosition, moveToSpace, setNest, applyPlay });
  const instant = instantScripts(pack, { surface: settings.surface, allowSay: !userInitiated });
  const version = sessionVersion(pack.id);
  sessionVersions.set(sessionKey(pack.id), version);
  const displayName = pack.persona?.displayName || pack.name || promptConfig.uiText("display_name", "menu.default_name");
  const diaryEnabled = userInitiated === true && diaryHostReady(chatDiaryTools);
  const tarotAvailable = features.tarot.available();
  if (!userInitiated && fixedEventContext?.kind === "daily" && !tarotAvailable) return { text: "", skipped: "unavailable" };
  // This host-only marker never rides on a user-initiated chat request.
  const fixedEvent = !userInitiated && ["startup", "daily"].includes(fixedEventContext?.kind)
    ? { kind: fixedEventContext.kind, ...(tarotAvailable && { inviteDaily: fixedEventContext.inviteDaily === true }),
      cycleId: String(fixedEventContext.cycleId || "") } : null;
  const scheduleEvent = !userInitiated && !fixedEvent ? scheduleEventContext : null;
  const reminder = userInitiated === true && !fixedEventContext && !scheduleEventContext
    ? require("./reminder-turn").reminderTurn(pack.id, userText) : null;
  const scheduleCreation = reminder?.permitted && typeof createScheduleEvent === "function";

  if (signal?.aborted || turnSuperseded(isTurnCurrent)) return { text: "", stale: true };

  if (modelAvailability(settings) !== "ready") {
    return { text: "", source: "model-unavailable", displayName };
  }

  const toolSupport = toolCapability(userData, settings);
  let toolsUnavailable = toolSupport.status === "no";
  let probingTools = toolSupport.status === "unknown";
  let retriedWithoutTools = false;
  const visionOn = visionIsOn(settings, allowVision);
  const tarotEnabled = tarotAvailable && userInitiated === true && typeof requestTarot === "function";
  const dailyTarotEnabled = tarotAvailable && userInitiated === true && typeof requestDailyTarot === "function";
  const effective = { ...settings, visionEnabled: visionOn, tarotEnabled,
    dailyTarotEnabled, replyOptionsEnabled: true, nestEnabled: player.nest };
  const loadedMem = settings.memoryEnabled
    ? (memorySnapshot === undefined ? memory.loadMemory(userData, pack.id) : memorySnapshot)
    : memory.emptyMemory();
  let fileMemory = null;
  if (!toolsUnavailable && userInitiated === true && loadedMem.memoryFiles) {
    try { fileMemory = memory.openMemoryTools(userData, pack.id); } catch { /* retain a read-only prompt */ }
  }
  const indexedMemory = Boolean(fileMemory);
  const legacyMemoryWrite = userInitiated === true && !loadedMem.memoryFiles;
  const memoryTurn = fileMemory && createMemoryToolTurn(fileMemory, memorySources);
  // Source-backed continuity replaces the old lossy substring summary in the
  // production chat path. Explicit remembered facts continue to be available.
  const mem = chatContext ? { ...loadedMem, summary: "" } : loadedMem;
  const capabilities = require("./capability-catalog").surfaceCapabilities(pack, settings);
  const actions = capabilities.performances;
  let tools = toolDefs({
    memoryEnabled: settings.memoryEnabled,
    indexedMemory,
    visionEnabled: visionOn,
    actions,
    capabilities,
    position: getPosition?.(),
    spaceTravel: player.travel,
    nestEnabled: effective.nestEnabled,
    tarotEnabled,
    dailyTarotEnabled,
    replyOptionsEnabled: true,
    tarotAvailable,
  });
  const allowed = allowedToolNames({ ...effective, indexedMemory });
  if (player.react) {
    tools.push(instant.definition());
    allowed.add("react_now");
  }
  const directChat = canOfferReservation({ userInitiated, userText, turnSource, backgroundBehavior, fixedEventContext, scheduleEventContext });
  const reservationAllowed = directChat && typeof requestReschedule === "function";
  if (reservationAllowed) {
    const description = promptConfig.loadJson("tools-general.json").requestReschedule ?? REQUEST_RESCHEDULE_TOOL.description;
    tools.push(sceneTool(description, capabilities));
    allowed.add(REQUEST_RESCHEDULE_TOOL.name);
  }
  if (scheduleCreation) {
    tools.push(SCHEDULE_TOOL);
    allowed.add(SCHEDULE_TOOL.function.name);
  }
  const unavailable = new Set();
  if (!actions.length) unavailable.add("play_action");
  if (!capabilities.directions.length || !player.position) unavailable.add("pet_move_to");
  if (!player.travel) unavailable.add("move_to_space");
  if (!capabilities.rests.length) unavailable.add("set_pet_rest");
  // A fixed host event has no user statement to persist as a new fact.
  // Existing memory still informs its prompt, but no write tool is exposed.
  if (!legacyMemoryWrite) unavailable.add("remember");
  if (fixedEvent) unavailable.add("forget");
  tools = tools.filter(def => !unavailable.has(normalizeToolName(def.function?.name)));
  for (const name of unavailable) allowed.delete(name);
  const forgetEnabled = userInitiated === true && typeof forgetMemory === "function";
  if (!forgetEnabled) {
    tools = tools.filter(def => normalizeToolName(def.function?.name) !== "forget");
    allowed.delete("forget");
  }
  if (diaryEnabled) {
    tools = mergeChatDiaryTools(tools, allowed, chatDiaryTools);
  }
  if (chatContext) {
    for (const def of chatContext.tools()) {
      const name = normalizeToolName(def.function?.name);
      if (CHAT_HISTORY_TOOL_NAMES.has(name)) { tools.push(def); allowed.add(name); }
    }
  }
  if (scheduleEvent) {
    // Existing reminders work with models that do not implement tool calls.
    tools = [];
    allowed.clear();
  }
  const sourceKind = userInitiated ? "chat" : fixedEvent ? "daily_event" : scheduleEvent ? "schedule_event"
    : turnSource === "poke" ? "poke" : "chatter";
  const turn = createModelTurn({ source: sourceKind, owner: turnOwner, signal,
    isCurrent: () => !turnSuperseded(isTurnCurrent) && isSessionCurrent(pack.id, version),
    beforeRequest: beforeModelRequest, requestWithRetry: chatCompletionsRetry });
  const { ensureActive } = turn;
  let sceneReceipt;
  let reacted = false;
  function playInstantAction(args, playbackSignal, line, onReceipt) {
    const fragment = instant.compile(args, true);
    return fragment.ok ? player.play(fragment, { signal: playbackSignal, line, onReceipt }) : undefined;
  }
  function playFinalAction(action, line) {
    if (!applyPlay) return;
    let receipt;
    void playInstantAction(capabilities.rests.includes(action) ? { posture: action } : { performance: action },
      signal, line, result => { receipt = result; })?.catch(() => {});
    return receipt;
  }
  const authorizeUserTool = name => userInitiated && userToolCap
    ? turn.duringUserWait(() => userToolCap.authorize(name)) : null;
  async function claimUserTool(name) {
    const ticket = await authorizeUserTool(name);
    ensureActive();
    return Boolean(ticket && userToolCap.claim(name, ticket));
  }
  const promptOptions = { pack, settings: effective, mem, midDir, indexedMemory, legacyMemoryWrite };
  let prompt = assemblePrompt({ ...promptOptions, toolsUnavailable });
  const toolSkillIds = new Set(["schedule-creation", "reply-options", "user-address", "fixed-event", "daily-tarot", "tarot", "chat-diary", "continuity-lookup"]);
  const restatement = prompt.segments.at(-1);
  const tailSegments = [restatement];
  const addSkill = (id, filename, append = false) => {
    if (toolsUnavailable && toolSkillIds.has(id)) return;
    const segment = { id, layer: "base", content: promptConfig.loadText(filename) };
    prompt.segments.splice(-1, 0, segment);
    if (append) tailSegments.push(segment);
    else tailSegments.unshift(segment);
  };
  if (!scheduleEvent) addSkill("reply-options", tarotAvailable ? "reply-options-skill.md" : "reply-options-basic-skill.md");
  if (!scheduleEvent) prompt.segments.splice(-1, 0, { id: "expression-catalog", layer: "base",
    content: `For a clear emotion, you may add one separate sticker per turn: <<expr:expression_id>>. Stickers are independent of actions. ${userInitiated ? "Keep natural text when replying." : "A sticker alone is fine."} Available: ${expressions.list()}` });
  const mayAskAddress = userInitiated && typeof userData === "string" && !settings.userName?.trim() &&
    !memory.userProfileFacts(loadedMem).address && !memory.hasOfferedUserAddress(userData, pack.id, loadedMem);
  if (mayAskAddress) addSkill("user-address", "chat-address-introduction.md");
  if (allowDisplayPlan && actions.length) prompt.segments.splice(-1, 0, {
    id: "dialogue-display-cues", layer: "base",
    content: `Speak normally. To sync actions with dialogue, split beats with <<beat>> and cue an action with <<cue:action_id>>. At the start, act before speaking. Mid-beat, act when text reaches the cue. Up to six beats. Actions: ${actions.join(", ")}. Don't also call a tool for the same action.`,
  });
  if (behaviorRecord?.text) prompt.segments.splice(-1, 0, {
    id: "behavior-record", layer: "base", content: behaviorRecord.text,
  });
  const fixedEventSegment = readOnly => ({
    id: "fixed-event-context", layer: "base",
    content: !tarotAvailable ? promptConfig.loadText("fixed-event-greeting.md")
      : readOnly ? promptConfig.loadText("fixed-event-without-tools.md") : JSON.stringify(fixedEvent),
  });
  if (fixedEvent) {
    if (tarotAvailable) addSkill("fixed-event", "fixed-event-skill.md");
    prompt.segments.splice(-1, 0, fixedEventSegment(toolsUnavailable));
  }
  if (scheduleEvent) {
    addSkill("schedule-event", "schedule-event-skill.md");
    prompt.segments.splice(-1, 0, { id: "schedule-event-context", layer: "base",
      content: JSON.stringify(scheduleEvent) });
  }
  if (dailyTarotEnabled) addSkill("daily-tarot", "daily-tarot-skill.md");
  if (tarotEnabled) addSkill("tarot", "chat-tarot-skill.md", true);
  if (diaryEnabled) addSkill("chat-diary", "chat-diary-skill.md", true);
  if (scheduleCreation) addSkill("schedule-creation", "schedule-creation-skill.md", true);
  prompt.segments[prompt.segments.length - 1] = {
    ...restatement, content: tailSegments.map(segment => segment.content).join("\n"),
  };
  function finishReminder(text) {
    applyPlay?.(null, text);
    if (!deferHistory) {
      const meta = chatContext?.meta;
      pushHistory(pack.id, "user", userText, meta && { ref: meta.userRef, date: meta.date, at: meta.at });
      pushHistory(pack.id, "assistant", text, meta && { ref: meta.botRef, date: meta.date, at: meta.at });
    }
    return annotateReply({ text, source: "deepseek", matched: true, action: null, displayName, contextInfo });
  }
  let messages = chatContext ? [] : [
    ...(recentHistory ?? getHistory(pack.id)).map(row => {
      const time = historyMinute(row) || row.event_date;
      return { role: row.role, content: time ? `[${time}] ${row.content}` : row.content };
    }),
    // Interactions drops empty user messages. A host marker supplies a nonempty
    // input even before any chat history exists. It is never a user chat row.
    { role: "user", content: scheduleEvent ? JSON.stringify({ event: "scheduled_reminder_due" }) : String(userText || "") },
  ];

  let lastAction = null;
  let lastText = "";
  let source = "deepseek";
  let didMove = false;
  let didMoveToSpace = false;
  let didNest = false;
  let privacyReset = false;
  let contextInfo;
  let replyChoice = null;
  let responseCompleted = false;
  const toolTrace = [];
  const confirmed = new Set(); // Per-turn evidence of effects, not accepted arguments.
  // A native Claude history keeps its tool_use blocks, so every tool must stay declared there.
  const refusals = createToolRefusals({ keepAll: require("./model-providers").requiresDeclaredTools(settings.modelConnection) });

  turn.arm();

  try {
    if (chatContext) {
      const prepared = await chatContext.prepare({ prompt, tools: toolsUnavailable ? [] : tools, userText,
        fallbackRows: sessionContextRows(pack.id),
        signal: turn.signal, ensureActive,
        generate: options => turn.send({ ...options,
          messages: withCurrentTime(options.messages, now()), connection: settings.modelConnection, audit: { source: "context" }, apiKey: settings.deepseekApiKey,
          baseUrl: settings.deepseekBaseUrl, model: settings.deepseekModel, thinking: "disabled" }, { purpose: "context" }),
      });
      ensureActive();
      // The prepared messages retain the sources not covered by an available checkpoint.
      if (prepared.compactionError && !prepared.storageError && prepared.compactionError !== "CONTEXT_SUMMARY_FORMAT") {
        throw Object.assign(new Error("上下文模型处理失败"), { code: "CONTEXT_MODEL" }); // i18n-keep: 内部错误，经 llmFailure 映射为已有界面 key
      }
      prompt = prepared.prompt;
      messages = prepared.messages.slice();
      contextInfo = { compacted: prepared.compacted, estimate: prepared.estimate,
        covered: prepared.covered, compactionError: prepared.compactionError };
    }
    let currentRequest;
    const makeRequest = round => {
      onStage?.("generating");
      const offered = toolsUnavailable ? [] : refusals.offer(reminder?.required
        ? tools.filter(def => def === SCHEDULE_TOOL || (def.function.name === "get_local_time" &&
          (!reminder.correcting || toolTrace.some(entry => entry.tool === "get_local_time"))))
        : tools);
      // Some providers need past tools declared even when the host won't execute them.
      const toolChoice = offered.length && (reminder?.settled || round >= MAX_ROUNDS - 1) ? "none" : undefined;
      currentRequest = { round, toolChoice, offers: new Map(offered.map(def => {
        const tool = def.function ?? def;
        return [normalizeToolName(tool.name), !tool.parameters?.required?.length];
      })) };
      return {
        apiKey: settings.deepseekApiKey,
        baseUrl: settings.deepseekBaseUrl,
        model: settings.deepseekModel,
        messages: withCurrentTime(promptMessages(prompt, messages).map((message, index) => {
          const position = index === 0 ? positionPrompt(getPosition?.()) : "";
          return position && message.role === "system" ? { ...message, content: `${message.content}\n${position}` } : message;
        }), now(), getPetSelfState?.()),
        connection: settings.modelConnection,
        audit: { segments: prompt.segments.map(({ id, layer, content }) => ({ id, layer, content })),
          ...(beforeModelRequest && { tailSegments }) },
        tools: offered,
        ...(probingTools && offered.length && round === 0 ? { probeTools: true } : {}),
        // The last round must end in words: tools stay declared (a history with tool calls needs
        // them on some providers) but may not be called, so a looping model still answers.
        // Nothing left to offer: no tools and no tool_choice at all.
        ...(toolChoice ? { toolChoice } : {}),
        temperature: 0.8,
        maxTokens: DEFAULT_CHAT_MAX_TOKENS,
        thinking: "disabled",
      };
    };
    const checkedArgs = ({ call, name }) => {
      const { offers } = currentRequest;
      if (!offers.has(name) || !allowed.has(name) || refusals.refused(name)) return null;
      const nestedArgs = call.function?.arguments;
      const raw = nestedArgs === undefined ? call.arguments : nestedArgs;
      if (raw === undefined) return offers.get(name) ? {} : null;
      try {
        const args = typeof raw === "string" ? JSON.parse(raw) : raw;
        return args && typeof args === "object" && !Array.isArray(args) ? args : null;
      } catch {
        return null;
      }
    };
    const retryWithoutTools = (error, request, round) => {
      if (!request.probeTools || !rejectsTools(error)) return null;
      probingTools = false;
      toolsUnavailable = true;
      retriedWithoutTools = true;
      const readOnly = assemblePrompt({ ...promptOptions, indexedMemory: false, toolsUnavailable: true,
        legacyMemoryWrite: false });
      const substitutions = new Map(readOnly.segments.filter(segment =>
        segment.id === "memory" || segment.id === "whitelists").map(segment => [segment.id, segment]));
      if (fixedEvent) {
        const segment = fixedEventSegment(true);
        substitutions.set(segment.id, segment);
      }
      const last = readOnly.segments.at(-1);
      const activeTail = tailSegments.filter(segment => !toolSkillIds.has(segment.id))
        .map(segment => segment.id === last.id ? last : segment);
      prompt = { ...prompt, segments: [
        ...prompt.segments.slice(0, -1).filter(segment => !toolSkillIds.has(segment.id))
          .map(segment => substitutions.get(segment.id) || segment),
        { ...last, content: activeTail.map(segment => segment.content).join("\n") },
      ] };
      tailSegments.splice(0, tailSegments.length, ...activeTail);
      return makeRequest(round);
    };
    for await (const result of turn.replies(makeRequest, retryWithoutTools)) {
      ensureActive();
      if (retriedWithoutTools) {
        toolSupport.record("no");
        retriedWithoutTools = false;
      } else if (probingTools && currentRequest.offers.size) {
        toolSupport.record("yes");
        probingTools = false;
      }
      if (toolsUnavailable && result.tool_calls?.length && !reminder?.required) {
        if (!userInitiated) return unavailableReply("unsolicited-tools", { displayName });
        return { text: t("chat.tools_unavailable"), action: null,
          source: "tools-unavailable", displayName, privacyReset: false };
      }
      const finishReason = result.raw?.choices?.[0]?.finish_reason ?? result.finish_reason;
      if (["length", "incomplete", "content_filter"].includes(finishReason)) {
        throw Object.assign(new Error(t('errors.model.request_incomplete')), { code: "EINCOMPLETE" });
      }
      // A daily-only turn cannot present or record an invitation after falling back to text.
      if (toolsUnavailable && fixedEvent?.kind === "daily") return { text: "", skipped: "tools-unavailable" };
      const { round, toolChoice } = currentRequest;
      let calls = toolsUnavailable || toolChoice === "none" ? [] : (result.tool_calls ?? []).map(call => ({
        call, name: normalizeToolName(call?.function?.name || call?.name),
      }));
      // Never replay an unrelated side effect while correcting an omitted reminder.
      if (reminder?.required && calls.some(({ name }) => !currentRequest.offers.has(name) ||
          (name === "get_local_time" && toolTrace.some(entry => entry.tool === name)))) calls = [];
      if (!tarotAvailable && calls.some(entry => features.tarot.model.tools.includes(entry.name) ||
        entry.name === "show_reply_options" && checkedArgs(entry)?.purpose === "daily_tarot")) calls = [];

      if (calls.some(({ name }) => name === "request_daily_tarot_reading")) {
        const args = calls.length === 1 ? checkedArgs(calls[0]) : null;
        if (!args || Object.keys(args).length) throw new Error("每日占卜请求无效"); // i18n-keep: 内部错误，经 llmFailure 映射为用户提示
        const ticket = await authorizeUserTool("request_daily_tarot_reading");
        ensureActive();
        if (ticket) {
          const language = getLanguage();
          const translate = (key, params) => t(key, params, language);
          const reading = await requestDailyTarot({ signal: turn.signal, ticket });
          ensureActive();
          if (reading) {
            const card = reading.card, original = require("./tarot-deck").getCard(card?.id, translate);
            if (!original || typeof card.reversed !== "boolean" || typeof reading.reading !== "string" || !reading.reading.trim()) {
              throw new Error("每日占卜返回无效"); // i18n-keep: 内部错误，经 llmFailure 映射为用户提示
            }
            const reply = require("./tarot-reading").dailyTarotReply({ remark: reading.remark || "",
              reading: reading.reading, card: { id: original.id, name: original.name, reversed: card.reversed } }, displayName, translate);
            if (!deferHistory) {
              pushHistory(pack.id, "user", userText);
              pushHistory(pack.id, "assistant", reply.recordText);
            }
            return { ...reply, action: null, source: "deepseek", displayName };
          }
        }
      }

      if (calls.some(({ name }) => name === "request_tarot_reading")) {
        const args = calls.length === 1 ? checkedArgs(calls[0]) : null;
        if (!args) {
          return { text: promptConfig.uiText("tarot_not_started", "tarot.chat.not_started"), source: "tarot", displayName };
        }
        const proposal = require("./tarot-reading").validateProposal({
          ...args,
          question: typeof args.question === "string" ? stripModelProtocol(args.question) : args.question,
        });
        const ticket = await authorizeUserTool("request_tarot_reading");
        ensureActive();
        if (ticket) {
          const pending = await requestTarot(proposal, ticket);
          ensureActive();
          if (pending) return { text: promptConfig.uiText("tarot_ready", "tarot.chat.ready"), source: "tarot", displayName, tarot: pending };
        }
      }

      if (calls.length) {
        if (calls.length !== 1 && calls.some(({ name }) => name === "forget")) {
          return annotateReply({ text: promptConfig.uiText("forget_separate", "chat.forget.separate"), source: "memory", displayName });
        }
        messages.push({
          role: "assistant",
          content: stripModelProtocol(result.content),
          tool_calls: result.tool_calls,
          ...(result.providerItems ? { providerItems: result.providerItems } : {}),
        });
        onStage?.("executing");
        for (const entry of calls) {
          ensureActive();
          const { call, name } = entry;
          const args = checkedArgs(entry);
          const id = call?.id || `call_${round}_${name}`;
          let toolResult = promptConfig.text("tool_ok");
          const traced = { tool: name, ok: args !== null && !(name === "show_reply_options" && replyChoice) };
          toolTrace.push(traced);
          // The count is taken once the call is answered (see below), whichever branch refused it.
          if (scheduleCreation && name === SCHEDULE_TOOL.function.name && currentRequest.offers.has(name)) {
            const receipt = reminder.create(args, createScheduleEvent);
            traced.ok = receipt.ok;
            toolResult = JSON.stringify(receipt);
          } else if (!traced.ok) {
            toolResult = promptConfig.text("tool_not_allowed", { name });
          } else if (name === "request_tarot_reading" || name === "request_daily_tarot_reading") {
            traced.ok = false;
            toolResult = JSON.stringify(USER_NOT_CONFIRMED);
          } else if (userInitiated && name !== "open_diary" && needsTurnConfirmation(name) && !(await claimUserTool(name))) {
            traced.ok = false;
            toolResult = JSON.stringify(USER_NOT_CONFIRMED);
          } else if (name === "show_reply_options") {
            try {
              replyChoice = validateReplyOptions(args, { inviteDaily: fixedEvent?.inviteDaily === true, tarotAvailable });
              const copy = promptConfig.loadJson("reply-options.json");
              toolResult = copy.accepted;
            } catch (error) {
              toolResult = error.message; traced.ok = false;
            }
          } else if (reservationAllowed && name === REQUEST_RESCHEDULE_TOOL.name) {
            const receipt = requestReschedule(args);
            if (!sceneReceipt?.ok) sceneReceipt = receipt;
            traced.ok = receipt.ok;
            toolResult = receipt.ok ? receipt.message : receipt.error;
          } else if (name === "react_now") {
            const fragment = instant.compile(args, false);
            if (reacted || !fragment.ok) {
              toolResult = reacted ? promptConfig.text("tool_behavior_conflict") : fragment.error;
              traced.ok = false;
            } else {
              reacted = true;
              const playbackSignal = signal ? AbortSignal.any([signal, turn.signal]) : turn.signal;
              void player.play(fragment, { signal: playbackSignal, modelSignal: turn.signal }).catch(() => {});
              toolResult = promptConfig.text("tool_react_requested");
            }
          } else if (name === "play_action") {
            const v = validatePlayAction(pack, args.action, settings);
            if (v.ok) {
              lastAction = v.action;
              toolResult = promptConfig.text("tool_played", { action: v.action });
            } else { toolResult = v.error; traced.ok = false; }
          } else if (name === "pet_move_to") {
            const goal = destination(args);
            if (lastAction && capabilities.rests.includes(lastAction)) {
              toolResult = promptConfig.text("tool_behavior_conflict"); traced.ok = false;
            } else if (!goal) {
              toolResult = "Choose 0–1, left, center, right, or cursor on the desktop."; traced.ok = false;
            } else {
              const target = typeof goal.to === "number" ? { toRatio: goal.to } : { to: goal.to };
              const result = await playInstantAction({ ...target, run: goal.run }, turn.signal);
              ensureActive();
              if (result?.ok === true) { didMove = true; confirmed.add(name); } else traced.ok = false;
              toolResult = resultText(result);
            }
          } else if (name === "move_to_space") {
            if (didMoveToSpace) {
              toolResult = promptConfig.text("tool_behavior_conflict"); traced.ok = false;
            } else if (!["desktop", "wallpaper"].includes(args.to)) {
              toolResult = "Choose desktop or wallpaper."; traced.ok = false;
            } else {
              const result = await playInstantAction({ toSpace: args.to }, turn.signal);
              ensureActive();
              if (result?.ok) {
                didMoveToSpace = true;
                didMove = true;
              } else { traced.ok = false; }
              toolResult = result?.ok ? "Started moving to the target space." : refusedText(result, "The target space is unavailable.");
            }
          } else if (name === NEST_TOOL) {
            if (didNest) {
              toolResult = promptConfig.text("tool_behavior_conflict"); traced.ok = false;
            } else {
              const result = ["inside", "outside"].includes(args?.to)
                ? await playInstantAction({ toNest: args.to }, turn.signal) : nestFailure("invalid-target", "pet.nest.invalid_target");
              ensureActive();
              if (result?.ok === true) { didNest = true; confirmed.add(name); } else traced.ok = false;
              toolResult = result?.ok ? result.text : result?.error || nestFailure("interrupted", "pet.nest.interrupted").error;
            }
          } else if (name === "set_pet_rest") {
            const v = validateRest(pack, args.posture, settings);
            if (didMove || didNest) { toolResult = promptConfig.text("tool_behavior_conflict"); traced.ok = false; }
            else if (v.ok) { lastAction = v.action; toolResult = promptConfig.text("tool_rest_requested", { action: v.action }); }
            else { toolResult = v.error; traced.ok = false; }
          } else if (name === "memory") {
            const receipt = memoryTurn.execute(args);
            traced.ok = receipt.ok;
            toolResult = receipt.text;
            if (receipt.ok && receipt.changed && ["create", "insert", "str_replace"].includes(args.command)) confirmed.add("remember");
            if (receipt.changed) {
              try { onMemoryChanged?.(pack.id, "memory"); } catch (_) {}
            }
          } else if (name === "remember") {
            const fact = typeof args.fact === "string" ? stripModelProtocol(args.fact).trim() : "";
            if (!fact) {
              toolResult = promptConfig.text("tool_not_allowed", { name }); traced.ok = false;
            } else {
              memory.rememberFact(userData, pack.id, fact,
                memorySources === undefined ? undefined : { sources: memorySources });
              // A held write can return an in-memory candidate without publishing it.
              const storedFact = fact.slice(0, 240).replace(/[\uD800-\uDBFF]$/, "");
              const stored = memory.loadMemory(userData, pack.id);
              if (!stored.facts.some(value => value.toLowerCase() === storedFact.toLowerCase())) {
                traced.ok = false;
                toolResult = "The memory write could not be confirmed. Do not claim it was saved.";
              } else {
                confirmed.add(name);
                if (args.displayText !== undefined) {
                  const display = require("./memory-display");
                  try {
                    display.remember(userData, pack.id, storedFact, args.displayText,
                      () => { ensureActive(); return true; });
                  } catch { display.reportSaveFailure(userData, pack.id); }
                }
                toolResult = promptConfig.text("tool_remembered");
                try { onMemoryChanged?.(pack.id, "remember"); } catch (_) {}
              }
            }
          } else if (name === "forget") {
            const outcome = await forgetMemory(args.query, { signal: turn.signal });
            ensureActive();
            traced.ok = outcome?.privacyReset === true && outcome.ok === true && outcome.status === "forgotten";
            toolResult = stringifyDiaryToolResult(outcome);
            if (outcome?.privacyReset === true) {
              privacyReset = true;
              sessions.delete(sessionKey(pack.id));
              try { onMemoryChanged?.(pack.id, "forget"); } catch (_) {}
              if (outcome.ok !== true || outcome.status !== "forgotten") {
                const text = outcome.status === "partial"
                  ? promptConfig.uiText("forget_partial", "chat.forget.partial")
                  : promptConfig.uiText("forget_failed", "chat.forget.failed");
                return annotateReply({ text, source: "memory", displayName, privacyReset: true,
                  memoryResult: outcome.status, action: null });
              }
              // Discard old prompt, raw request, tool arguments, history and
              // excerpts before another HTTP request following approved forget.
              prompt = assemblePrompt({ pack, settings: effective, mem: memory.loadMemory(userData, pack.id), legacyMemoryWrite: false });
              prompt.segments.splice(-1, 0, { id: "forget-result", layer: "base",
                content: promptConfig.loadText("chat-forget-result.md") });
              tailSegments.splice(0, tailSegments.length, prompt.segments.at(-1));
              messages.length = 0;
              messages.push({ role: "user", content: promptConfig.text("forget_confirm_task") });
              tools = [];
              allowed.clear();
              break;
            }
          } else if (name === "glance_screen") {
            if (vision.sent) {
              toolResult = promptConfig.text("tool_not_allowed", { name }); traced.ok = false;
            } else if (!visionOn || typeof captureScreen !== "function") {
              traced.ok = false;
              toolResult = promptConfig.text("tool_vision_disabled");
            } else {
              try {
                if (notifyCapture) await notifyCapture(true);
                try {
                ensureActive();
                const jpeg = await captureScreen();
                ensureActive();
                const desc = await describeScreenshot({
                  connection: settings.modelConnection,
                  apiKey: settings.deepseekApiKey,
                  baseUrl: settings.deepseekBaseUrl,
                  model: settings.visionModel || settings.deepseekModel,
                  jpegBuffer: jpeg,
                  extraHint: userText,
                  signal: turn.signal,
                });
                ensureActive();
                vision.sent = true;
                traced.ok = typeof desc === "string" && Boolean(desc.trim());
                if (traced.ok) confirmed.add(name);
                toolResult = traced.ok ? desc : promptConfig.text("tool_vision_empty");
                } finally {
                  if (notifyCapture) await notifyCapture(false);
                }
              } catch (error) {
                ensureActive();
                if (error?.name === "AbortError") throw error;
                throw error;
              }
            }
          } else if (chatContext && CHAT_HISTORY_TOOL_NAMES.has(name)) {
            ensureActive();
            const payload = await chatContext.execute(name, args);
            traced.ok = payload?.ok === true;
            if (readEvidence(name, payload)) confirmed.add(name);
            toolResult = JSON.stringify(payload);
            ensureActive();
          } else if (diaryEnabled && CHAT_DIARY_TOOL_NAMES.has(name)) {
            try {
              ensureActive();
              const payload = await chatDiaryTools.execute(name, args,
                name === "open_diary" ? () => authorizeUserTool(name) : undefined);
              ensureActive();
              traced.ok = payload?.ok === true;
              if (readEvidence(name, payload)) confirmed.add(name);
              if (name === "open_diary" && result.tool_calls.length === 1 && payload?.ok === true &&
                  ["opened", "empty"].includes(payload.status)) {
                const text = payload.status === "empty" ? promptConfig.uiText("diary_empty", "chat.diary.empty") : promptConfig.uiText("diary_opened", "chat.diary.opened");
                applyPlay?.(null, text);
                ensureActive();
                if (!deferHistory) {
                  const meta = chatContext?.meta;
                pushHistory(pack.id, "user", userText, meta && { ref: meta.userRef, date: meta.date, at: meta.at });
                pushHistory(pack.id, "assistant", text, meta && { ref: meta.botRef, date: meta.date, at: meta.at });
                }
                return annotateReply({ text, source: "diary", action: null, displayName });
              }
              toolResult = stringifyDiaryToolResult(payload);
            } catch (execErr) {
              if (execErr && execErr.name === "AbortError") throw execErr;
              traced.ok = false;
              toolResult = stringifyDiaryToolResult({
                ok: false,
                error: promptConfig.text("tool_diary_failed"),
              });
            }
          }
          // Invalid memory commands have their own reply and write budget.
          // Keep reads available, including after the model exhausts writes.
          if (name !== "memory") refusals.note(name, traced.ok);
          const toolContent =
            name === "memory" || (diaryEnabled && CHAT_DIARY_TOOL_NAMES.has(name)) || (chatContext && CHAT_HISTORY_TOOL_NAMES.has(name))
              ? String(toolResult)
              : String(toolResult).slice(0, 1500);
          messages.push({
            role: "tool",
            tool_call_id: id,
            content: name === "memory" && !traced.ok && !toolContent.startsWith("Error: ") ? "Error: " + toolContent : toolContent,
            ...(name === "memory" && !traced.ok ? { isError: true } : {}),
          });
        }
        if (reminder?.correcting && reminder.settled) break;
        continue;
      }

      if (reminder?.required && !reminder.settled && scheduleCreation && !toolsUnavailable &&
          reminder.omit(round < MAX_ROUNDS - 2)) {
        // Do not feed the ungrounded answer back into history, context or the retry.
        const correction = { id: "schedule-retry", layer: "base", content: promptConfig.loadText("schedule-retry.md") };
        tailSegments.push(correction);
        prompt.segments.at(-1).content += "\n" + correction.content;
        continue;
      }
      lastText = stripModelProtocol(result.content).trim();
      responseCompleted = toolChoice !== "none" || Boolean(parseControlDialogue(lastText).display.trim());
      break;
    }
    ensureActive();
  } catch (err) {
    if (!isSessionCurrent(pack.id, version)) return { text: "", stale: true };
    if (turnSuperseded(isTurnCurrent)) return { text: "", stale: true };
    if (privacyReset) return annotateReply({ text: promptConfig.uiText("forget_completed", "chat.forget.completed"), source: "memory", displayName,
      privacyReset: true, action: null });
    // A transport can time out its own HTTP controller while this turn remains
    // live. Only explicit parent cancellation is silent; request timeouts fail.
    if (signal?.aborted) return { text: "", stale: true };
    // One entry per failure (the model layer may have recorded it already); the
    // developer console keeps its redacted line without adding a second log entry.
    require("./error-log").report("agent", err, { echo: ["agent turn failed", safeErrorDetails(err, [settings.deepseekApiKey])] });
    if (reminder?.settled) return finishReminder(reminder.reply());
    return llmFailure(err, { displayName });
  } finally {
    turn.close();
  }

  if (signal?.aborted || turnSuperseded(isTurnCurrent) || !isSessionCurrent(pack.id, version)) return { text: "", stale: true };
  const receiptText = !privacyReset && reminder?.reply(lastText, toolsUnavailable || !scheduleCreation);
  if (receiptText) return finishReminder(receiptText);
  // Every round ended in tool calls: the model never produced a final line.
  if (!responseCompleted && !privacyReset) return unavailableReply("rounds-exhausted", { displayName, tools: toolTraceToken(toolTrace, new Set(tools.map(def => def.function?.name))) });
  if (!lastText && privacyReset) lastText = promptConfig.uiText("forget_fallback", "chat.forget.confirm");
  if (directChat && !privacyReset) {
    const status = sceneReceipt?.status;
    if (sceneReceipt?.ok === true && status === "preparing") lastText = t("chat.scene_pending");
    else if ((!sceneReceipt?.ok || status !== "reserved") &&
        (toolTrace.some(row => row.tool === REQUEST_RESCHEDULE_TOOL.name) || unbackedScene(userText, lastText))) {
      lastText = t("chat.scene_unavailable");
    } else if (unconfirmedEffect(userText, parseControlDialogue(lastText).display.trim(), confirmed, toolTrace)) {
      lastText = t("chat.tool_unconfirmed");
      replyChoice = null;
    }
  }
  const raw = lastText;
  const expressionId = privacyReset ? null : expressions.parse(raw);
  const cue = parseControlDialogue(raw, { takeLast: true, accepts: id => actions.includes(id) });
  lastAction = didNest ? null : (lastAction && capabilities.rests.includes(lastAction)) ? lastAction
    : chooseAction(pack, lastAction, cue, { keepPreset: Boolean(lastAction), settings });
  lastText = cue.display;
  const displayPlan = allowDisplayPlan && !privacyReset && !didMove && !didNest && !lastAction
    ? require("./dialogue-display-plan").build(raw, actions) : null;
  if (!lastText.trim()) {
    if (!privacyReset && (didMove || didNest || lastAction || expressionId)) {
      if (!didMove && lastAction && playFinalAction(lastAction, null)?.ok === false && !expressionId) return { text: "", source, displayName };
      return { text: "", action: didMove ? capabilities.gait : lastAction,
        source, displayName, expressionId, contentKind: "legal_nontext" };
    }
    if (allowEmptyReply || raw !== lastText) return { text: "", source, displayName };
    return unavailableReply("empty-reply", { displayName });
  }
  if (privacyReset) {
    lastAction = null;
    applyPlay?.(null, lastText);
  } else if (didMove || didNest || displayPlan) {
    applyPlay?.(null, lastText);
  } else {
    if (lastAction) playFinalAction(lastAction, lastText);
    else applyPlay?.(null, lastText);
  }

  if (!deferHistory) {
  const meta = chatContext?.meta;
  pushHistory(pack.id, "user", privacyReset ? promptConfig.text("forget_history") : userText,
    meta && { ref: meta.userRef, date: meta.date, at: meta.at });
  pushHistory(pack.id, "assistant", lastText,
    meta && { ref: meta.botRef, date: meta.date, at: meta.at });
  }

  if (settings.memoryEnabled && !fixedEvent && !scheduleEvent && !privacyReset && !chatContext && !deferHistory) {
    const m = memory.loadMemory(userData, pack.id);
    const snippet = promptConfig.text("summary_turn", { user: String(userText).slice(0, 80), assistant: lastText.slice(0, 80) });
    m.summary = `${m.summary ? m.summary + promptConfig.text("summary_separator") : ""}${snippet}`.slice(-800);
    memory.saveMemory(userData, pack.id, m);
  }

  return annotateReply({
    text: lastText,
    ...(expressionId ? { expressionId } : {}),
    ...(displayPlan ? { displayPlan } : {}),
    action: privacyReset ? null : lastAction || (didMove ? "walk" : null),
    matched: true,
    source,
    usedVision: vision.sent,
    displayName,
    privacyReset,
    ...(replyChoice?.options && !privacyReset ? { replyOptions: replyChoice.options } : {}),
    ...(replyChoice?.purpose === "daily_tarot" && !privacyReset
      ? { dailyInvitation: true } : {}),
    ...(contextInfo ? { contextInfo } : {}),
    ...(mayAskAddress && !toolsUnavailable && !privacyReset && source === "deepseek" && /<<\s*address-asked\s*>>/i.test(raw) ? { addressPromptOffered: true } : {}),
  });
}

// Keep the disclosure on the turn, independent of which tool or error ends
// the exchange. Never send an earlier role's receipt to a replacement turn.
function auditedTurn(options) {
  const roleId = options.pack?.id;
  const version = roleId ? sessionVersion(roleId) : null;
  return requestAudit.run({ roleId, version, source: options.userInitiated ? "chat" : "chatter" }, async () => {
    const vision = { sent: false };
    const reply = await runAgentTurn(options, vision);
    if (!vision.sent || reply.stale || reply.cancelled) return reply;
    if (options.signal?.aborted || turnSuperseded(options.isTurnCurrent) ||
        (roleId && !isSessionCurrent(roleId, version))) return { text: "", stale: true };
    return { ...reply, usedVision: true };
  });
}

module.exports = {
  runAgentTurn: auditedTurn,
  getHistory,
  pushHistory,
  sessionContextRows,
  clearSessions,
  clearSession,
  invalidateSession,
  sessionVersion,
  isSessionCurrent,
  buildSystemPrompt,
  MAX_ROUNDS,
  MAX_TURN_MS,
  visionIsOn,
};
