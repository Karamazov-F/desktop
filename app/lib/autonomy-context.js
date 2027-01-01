"use strict";
const promptConfig = require("./prompt-config");

// One snapshot for topic permission, memory references and owner identity.
const crypto = require("crypto");
const { projectAutonomyCard } = require("./autonomy-model");
const { formatMinute: formatLocalTimeLabel, historyMinute, resolveTimezone } = require("./time-context");
const { loadChatPage } = require("./chat-log");
const { conversationSource, isBlockedSource } = require("./chat-sources");
const { fileMemoryContext } = require("./memory");
const { stripModelProtocol } = require("./control-tags");

const MAX_FACTS = 24;
const MAX_FACT_CHARS = 240;
const MAX_MEMORY_CHARS = 6000;
const LEGACY_UNNAMED_CARD_SOURCE_NAME = "未命名角色"; // i18n-keep: Historical input to the role source-version hash only.

function shortHash(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, 10);
}

function epochFromPayload(payload) {
  const hex = shortHash(payload).slice(0, 8);
  const n = parseInt(hex, 16);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/**
 * @param {object} deps
 * @param {() => object} deps.loadSettings
 * @param {() => object|null} deps.currentPack
 * @param {() => string} deps.userData
 * @param {object} deps.clock
 * @param {object} [deps.agent] - { sessionVersion(roleId) }
 * @param {object} [deps.memory] - { loadMemory(userData, packId) }
 * @param {(pack, settings) => {name, personaBlock}} [deps.projectCard]
 * @param {(userData, roleId) => { getState(): { roleGeneration?: number } }} [deps.createDiaryStore]
 * @param {object} [deps.diaryHook] - { ensureAnchors(ymd) }
 */
function createAutonomyContext(deps = {}) {
  if (typeof deps.loadSettings !== "function") {
    throw new Error("createAutonomyContext requires loadSettings()");
  }
  if (typeof deps.currentPack !== "function") {
    throw new Error("createAutonomyContext requires currentPack()");
  }
  if (typeof deps.userData !== "function") {
    throw new Error("createAutonomyContext requires userData()");
  }
  if (!deps.clock || typeof deps.clock.now !== "function") {
    throw new Error("createAutonomyContext requires clock");
  }

  const projectCard =
    typeof deps.projectCard === "function" ? deps.projectCard : projectAutonomyCard;
  const agent = deps.agent || null;
  const memoryApi = deps.memory || null;

  /** @type {null | object} */
  let pair = null;
  let pairId = 0;

  function invalidate() {
    pair = null;
  }

  function sessionVersionOf(roleId) {
    if (!roleId || !agent || typeof agent.sessionVersion !== "function") return 0;
    try {
      return Number(agent.sessionVersion(roleId)) || 0;
    } catch {
      return 0;
    }
  }

  function roleGenerationOf(roleId) {
    if (!roleId || typeof deps.createDiaryStore !== "function") return 1;
    try {
      const store = deps.createDiaryStore(deps.userData(), roleId);
      const gen = store && store.getState && store.getState().roleGeneration;
      const n = Number(gen);
      return Number.isFinite(n) && n > 0 ? n : 1;
    } catch {
      return 1;
    }
  }

  function sourceVersionOf(pack) {
    if (!pack) return 1;
    const data = (pack.card && pack.card.data) || {};
    const persona = pack.persona || {};
    // Keep the historical name in the identity of an unnamed card across UI languages.
    const sourceName = data.name || (pack.cardId && pack.card?.data
      ? LEGACY_UNNAMED_CARD_SOURCE_NAME
      : persona.displayName || pack.name || "");
    return epochFromPayload(
      JSON.stringify({
        id: pack.id,
        resourcePackId: pack.resourcePackId || null,
        name: sourceName,
        system_prompt: data.system_prompt || persona.systemPrompt || "",
        description: data.description || persona.summary || "",
        personality: data.personality || persona.personality || "",
        scenario: data.scenario || persona.scenario || "",
      })
    );
  }

  function loadMemorySafe(roleId) {
    if (!memoryApi || typeof memoryApi.loadMemory !== "function" || !roleId) {
      return { facts: [], rounds: [], summary: "", updatedAt: null };
    }
    try {
      return memoryApi.loadMemory(deps.userData(), roleId) || {
        facts: [],
        rounds: [],
        summary: "",
        updatedAt: null,
      };
    } catch {
      return { facts: [], rounds: [], summary: "", updatedAt: null };
    }
  }

  function memoryEpochOf(roleId, mem) {
    return epochFromPayload(
      JSON.stringify({
        roleId,
        facts: mem.facts || [],
        summary: mem.summary || "",
        updatedAt: mem.updatedAt || null,
      })
    );
  }

  function buildMemorySlice(roleId, mem, memoryEpoch, memoryEnabled) {
    if (!memoryEnabled) {
      return { memoryNotes: "", validBasisRefs: [], facts: [] };
    }
    if (mem.memoryFiles) {
      const { text, facts } = fileMemoryContext(mem, MAX_MEMORY_CHARS, {
        reference: text => ({ text, basis_ref: `mem:${roleId}:e${memoryEpoch}:${shortHash(text)}` }),
      });
      return { memoryNotes: text, validBasisRefs: facts.map(fact => fact.basis_ref), facts };
    }
    const factsOut = [];
    const refs = [];
    let used = 0;
    const rawFacts = Array.isArray(mem.facts) ? mem.facts : [];
    const slice = rawFacts.slice(-MAX_FACTS);
    for (const raw of slice) {
      const text = String(raw || "").trim().slice(0, MAX_FACT_CHARS);
      if (!text) continue;
      const basis_ref = `mem:${roleId}:e${memoryEpoch}:${shortHash(text)}`;
      const line = promptConfig.text("memory_ref", { text, basis_ref });
      if (used + line.length > MAX_MEMORY_CHARS) break;
      factsOut.push({ text, basis_ref });
      refs.push(basis_ref);
      used += line.length + 1;
    }
    const noteParts = [];
    if (factsOut.length) {
      noteParts.push(
        promptConfig.text("facts", { facts: factsOut.map((f) => promptConfig.text("memory_ref", { text: f.text, basis_ref: f.basis_ref })).join(promptConfig.text("fact_separator")) })
      );
    }
    // Legacy summaries mixed assistant wording with facts. Preserve that file,
    // but do not feed unowned old lines back into autonomous speech templates.
    return {
      memoryNotes: noteParts.join(promptConfig.text("memory_join")),
      validBasisRefs: refs,
      facts: factsOut,
    };
  }

  function buildAll() {
    const settings = deps.loadSettings() || {};
    const pack = deps.currentPack();
    const clockNow = deps.clock.now();
    const clockTimezone = clockNow?.timezone;
    const timezone = resolveTimezone(clockTimezone == null || clockTimezone === ""
      ? (typeof deps.clock.getTimezone === "function" ? deps.clock.getTimezone() : undefined)
      : clockTimezone);
    const today =
      (typeof deps.clock.localDate === "function" && deps.clock.localDate()) ||
      (clockNow && clockNow.localDate) ||
      null;

    const packIdSetting =
      typeof settings.packId === "string" && settings.packId ? settings.packId : null;
    const roleId = (pack && (pack.id || pack.cardId)) || packIdSetting || "unknown";
    const resourcePackId = pack ? pack.resourcePackId || null : null;

    const memoryEnabled = settings.memoryEnabled === true;
    const visionEnabled = settings.visionEnabled === true;
    const deepseekEnabled = settings.deepseekEnabled === true;
    const hasModelKey = Boolean(
      deepseekEnabled &&
        typeof settings.deepseekApiKey === "string" &&
        settings.deepseekApiKey.trim()
    );

    const missingRole = !pack || !pack.id;
    const missingClock = !today || !clockNow;
    const unclearPermission = settings.modelAutonomy === true && deepseekEnabled && !hasModelKey;
    const forbidAutonomousPlans = missingRole || missingClock || unclearPermission;
    let forbidReason = null;
    if (missingRole) forbidReason = "missing-role";
    else if (missingClock) forbidReason = "missing-clock";
    else if (unclearPermission) forbidReason = "unclear-permission";

    const sessVer = sessionVersionOf(roleId);
    const sessionId = `s${sessVer}`;
    const mem = memoryEnabled ? loadMemorySafe(roleId) : { facts: [], summary: "", updatedAt: null };
    const memoryEpoch = memoryEnabled ? memoryEpochOf(roleId, mem) : 1;
    const sourceVersion = sourceVersionOf(pack);
    const roleGeneration = roleGenerationOf(roleId);
    const memorySlice = buildMemorySlice(roleId, mem, memoryEpoch, memoryEnabled);

    const projected = projectCard(pack, settings);

    const identity = {
      roleId,
      sessionId,
      memoryEpoch,
      sourceVersion,
      roleGeneration,
      resourcePackId,
      cardId: pack && pack.cardId ? pack.cardId : roleId,
      sessionVersion: sessVer,
    };

    const permissions = {
      memoryEnabled,
      visionEnabled,
      deepseekEnabled,
      hasModelKey,
      modelAutonomy: settings.modelAutonomy === true,
      lifeStream: settings.lifeStream === true,
      clear: !forbidAutonomousPlans,
    };

    const context = {
      roleId,
      sessionId,
      memoryEpoch,
      sourceVersion,
      roleGeneration,
      resourcePackId,
      cardId: identity.cardId,
      validBasisRefs: memorySlice.validBasisRefs,
      memoryNotes: memorySlice.memoryNotes,
      memoryFacts: memorySlice.facts,
      permissions,
      forbidAutonomousPlans,
      forbidReason,
      today,
      timezone,
      personaName: projected.name || "",
      personaBlock: projected.personaBlock || "",
    };

    const modelContext = {
      personaName: projected.name || "",
      personaBlock: projected.personaBlock || "",
      datetime: clockNow?.utcIso,
      localTimeLabel: formatLocalTimeLabel(clockNow?.utcMs, timezone),
      timezone,
      validBasisRefs: memorySlice.validBasisRefs,
      memoryNotes: memorySlice.memoryNotes,
      permissions: {
        memoryEnabled,
        visionEnabled,
        deepseekEnabled,
      },
      pack: pack || null,
      settings,
    };

    return {
      context,
      modelContext,
      identity,
      settings,
      pack,
    };
  }

  function takePair() {
    if (!pair) {
      const built = buildAll();
      pair = built;
      const id = ++pairId;
      queueMicrotask(() => {
        if (pairId === id) pair = null;
      });
    }
    return pair;
  }

  function rebuild() {
    invalidate();
    return takePair();
  }

  function getContext() {
    const snap = takePair();
    return { ...snap.context };
  }

  function recentConversation(roleId, timezone) {
    try {
      const userData = deps.userData();
      const metadata = deps.createDiaryStore?.(userData, roleId)?.getState();
      if (!metadata || metadata.readBlocked) return [];
      const blocked = new Set((metadata.blocked_source_refs || []).map(row => typeof row === "string" ? row : row.id));
      const page = loadChatPage(userData, roleId);
      return page.messages.map((row, index) => conversationSource(row, page.cursor + index, roleId))
        .filter(row => row && ["user", "bot", "assistant", "expression"].includes(row.role) && !isBlockedSource(row, blocked))
        .flatMap(row => {
          const text = row.role === "expression"
            ? require("./model-expressions").tag(row.expressionId)
            : row.role === "user" ? row.text : stripModelProtocol(row.text);
          return text ? [{ role: row.role === "user" ? "user" : "assistant",
            time: historyMinute(row, timezone), text: Array.from(text).slice(0, 600).join("") }] : [];
        }).slice(-12);
    } catch {
      return [];
    }
  }

  function getModelContext(ctx) {
    const snap = takePair();
    const base = snap.modelContext;
    const now = (ctx && ctx.now) || deps.clock.now();
    const timezone = resolveTimezone(now?.timezone, base.timezone);
    const refs =
      (ctx && Array.isArray(ctx.validBasisRefs) && ctx.validBasisRefs) ||
      base.validBasisRefs;
    return {
      ...base,
      datetime: (now && now.utcIso) || base.datetime,
      localTimeLabel: formatLocalTimeLabel(
        (now && now.utcMs) || Date.parse(base.datetime) || Date.now(),
        timezone
      ),
      timezone,
      recentConversation: snap.pack?.id && base.permissions.memoryEnabled ? recentConversation(snap.pack.id, timezone) : [],
      validBasisRefs: refs,
      memoryNotes:
        ctx && typeof ctx.memoryNotes === "string" ? ctx.memoryNotes : base.memoryNotes,
    };
  }

  /**
   * Sync gate identity only when values actually change (avoids bumping epoch every poll).
   * @returns {boolean} true if identity was written
   */
  function syncGateIdentity(gate) {
    if (!gate || typeof gate.setIdentity !== "function") return false;
    const snap = takePair();
    const next = {
      roleId: snap.identity.roleId,
      sessionId: snap.identity.sessionId,
      memoryEpoch: snap.identity.memoryEpoch,
      sourceVersion: snap.identity.sourceVersion,
      roleGeneration: snap.identity.roleGeneration,
    };
    const cur =
      typeof gate.captureSnapshot === "function" ? gate.captureSnapshot() : null;
    if (
      cur &&
      cur.roleId === next.roleId &&
      cur.sessionId === next.sessionId &&
      cur.memoryEpoch === next.memoryEpoch &&
      cur.sourceVersion === next.sourceVersion &&
      cur.roleGeneration === next.roleGeneration
    ) {
      return false;
    }
    gate.setIdentity(next);
    return true;
  }

  function ensureAnchorsIfNeeded() {
    const settings = deps.loadSettings() || {};
    if (!(settings.modelAutonomy === true && settings.memoryEnabled === true)) {
      return null;
    }
    const hook = deps.diaryHook;
    if (!hook || typeof hook.ensureAnchors !== "function") return null;
    const ymd =
      (typeof deps.clock.localDate === "function" && deps.clock.localDate()) ||
      deps.clock.now().localDate;
    if (!ymd) return null;
    return hook.ensureAnchors(ymd);
  }

  return {
    invalidate,
    rebuild,
    getContext,
    getModelContext,
    syncGateIdentity,
    ensureAnchorsIfNeeded,
    takePair,
    /** test seam */
    _buildAll: buildAll,
  };
}

module.exports = {
  createAutonomyContext,
  formatLocalTimeLabel,
  shortHash,
  MAX_FACTS,
  MAX_FACT_CHARS,
  MAX_MEMORY_CHARS,
};
