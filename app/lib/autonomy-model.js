"use strict";

/**
 * A4b: real autonomy model adapter — DeepSeek chatCompletions + submit_autonomy_plan only.
 * Key stays main-process only; failures throw (fail closed) so the scheduler sees transport errors.
 */

const fs = require("fs");
const { loadText, loadJson } = require("./prompt-config");
const { readPrompt } = require("./prompt-overrides");
const { normalizePlan, MAX_LINE } = require("./autonomy-plan");
const { createModelTurn } = require("./model-turn");
const { normalizeToolName } = require("./tools");
const { prepareModelPack, cardTextContext, loadMidLayer } = require("./prompt-assembly");
const deepseek = require("./deepseek");
const { captureAutonomyFrame } = require("./autonomy-perception");
const { autonomyScreenAllowed } = require("./settings");
const { formatMinute, resolveTimezone } = require("./time-context");

const CARD_FIELDS = ["system_prompt", "description", "personality", "scenario", "mes_example"];
const TOOL_NAME = "submit_autonomy_plan";
const MAX_TOKENS = 600;
const TIMEOUT_MS = 45_000;

function loadSkillText(skillPath) {
  return skillPath ? fs.readFileSync(skillPath, "utf8") : readPrompt("skills", "autonomy-plan.md");
}

function throwCoded(code, message) {
  const err = new Error(message || code);
  err.code = code;
  throw err;
}

function permissionsOk(settings) {
  if (!settings || settings.deepseekEnabled !== true) {
    return { ok: false, error: "deepseek-off" };
  }
  const key = settings.deepseekApiKey;
  if (typeof key !== "string" || !key.trim()) {
    return { ok: false, error: "missing-key" };
  }
  return { ok: true };
}

function autonomyPlanTools({ topicAllowed, pauseSpeech } = {}) {
  return [{
    type: "function",
    function: {
      name: TOOL_NAME,
      description: loadJson("autonomy-tools.json").description,
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: topicAllowed === false || pauseSpeech ? ["none"] : ["none", "topic"] },
          text: { type: "string", maxLength: MAX_LINE },
          basis_refs: { type: "array", items: { type: "string" } },
          fiction: { type: "boolean" },
          topic_fingerprint: { type: "string" },
        },
        required: ["kind"],
        additionalProperties: false,
      },
    },
  }];
}

/**
 * Project role card without first_mes / opening as resident facts.
 * @returns {{ name: string, personaBlock: string }}
 */
function projectAutonomyCard(pack, settings) {
  if (!pack) {
    return { name: "", personaBlock: "" };
  }
  const prepared = prepareModelPack(pack);
  const { name, replace } = cardTextContext(prepared, settings || {});
  const data = prepared.card?.data || {
    system_prompt: prepared.persona?.systemPrompt,
    description: prepared.persona?.summary,
    personality: prepared.persona?.personality,
    scenario: prepared.persona?.scenario,
    mes_example: prepared.persona?.mes_example,
  };
  const lines = [loadText("autonomy-card.md", { name })];
  for (const field of CARD_FIELDS) {
    const text = replace(data[field]);
    if (text) lines.push(loadText("autonomy-card-field.md", { field, text }));
  }
  return { name, personaBlock: lines.join("\n") };
}

function finishReasonOf(result) {
  return result?.raw?.choices?.[0]?.finish_reason || result?.finish_reason || null;
}

function parseToolArgsStrict(raw) {
  if (raw == null || raw === "") {
    throwCoded("bad-json", "empty tool arguments");
  }
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    throwCoded("bad-json", "tool arguments are not valid JSON");
  }
}

function extractSubmitCall(result) {
  const calls = result?.tool_calls || [];
  if (!calls.length) throwCoded("no-tool-call", "model returned no tool call");
  if (calls.length !== 1) throwCoded("multi-tool", "expected exactly one tool call");
  const name = normalizeToolName(calls[0].function?.name || calls[0].name);
  if (name !== TOOL_NAME) throwCoded("wrong-tool", `expected ${TOOL_NAME}, got ${name}`);
  const args = parseToolArgsStrict(calls[0].function?.arguments ?? calls[0].arguments);
  return args;
}

function validRefSet(ctx, modelCtx) {
  const fromCtx = Array.isArray(ctx?.validBasisRefs) ? ctx.validBasisRefs : null;
  const fromModel = Array.isArray(modelCtx?.validBasisRefs) ? modelCtx.validBasisRefs : null;
  const list = fromCtx || fromModel || [];
  return new Set(list.map(String));
}

function buildMessages({ skillText, modelCtx, ctx, frame, now }) {
  const persona =
    modelCtx.personaBlock ||
    (modelCtx.pack ? projectAutonomyCard(modelCtx.pack, modelCtx.settings || {}).personaBlock : "");
  const time = now || ctx?.now;
  const tz = resolveTimezone(modelCtx.timezone, time?.timezone);
  const timeLabel =
    formatMinute(time, tz) ||
    modelCtx.localTimeLabel ||
    modelCtx.datetime ||
    (ctx?.now && (ctx.now.localLabel || ctx.now.iso)) ||
    (ctx?.today ? String(ctx.today) : "");
  const topicAllowed = ctx?.topicAllowed === true || modelCtx.topicAllowed === true;
  const perms = modelCtx.permissions || {};
  const memoryBits = perms.memoryEnabled === true ? modelCtx.memoryNotes || modelCtx.limitedMemory || "" : "";
  const refs = [
    ...(Array.isArray(ctx?.validBasisRefs) ? ctx.validBasisRefs : []),
    ...(Array.isArray(modelCtx.validBasisRefs) ? modelCtx.validBasisRefs : []),
  ];
  const uniqueRefs = perms.memoryEnabled === true ? [...new Set(refs.map(String))] : [];

  const labels = loadJson("autonomy-labels.json");
  const meta = [loadText("autonomy-metadata.md", {
    time: timeLabel || labels.missingTime,
    timezone: tz,
    topicAllowed: topicAllowed ? "true" : "false",
    memoryEnabled: perms.memoryEnabled === true ? "true" : "false",
    visionEnabled: perms.visionEnabled === true ? "true" : "false",
    basisRefs: uniqueRefs.length ? uniqueRefs.join(", ") : labels.emptyRefs,
    pauseSpeech: ctx?.pauseSpeech === true ? "true" : "false",
    observation: frame
      ? loadText("autonomy-observation-frame.md", { observedAt: frame.observedAt })
      : loadText("autonomy-observation-none.md"),
  })];
  if (memoryBits) meta.push(loadText("autonomy-memory.md", { memory: memoryBits }));

  const system = loadText("autonomy-system.md", {
    skill: skillText.trim(),
    mid: loadMidLayer(),
    persona: persona || labels.missingPersona,
    metadata: meta.join("\n"),
    toolName: TOOL_NAME,
  });

  const userPayload = {
    mode: "autonomy",
    today: ctx?.today || null,
    topicAllowed,
    topicDue: Boolean(ctx?.topicDue),
    ...(perms.memoryEnabled === true && modelCtx.recentConversation?.length
      ? { recentConversation: modelCtx.recentConversation } : {}),
    speechMaxLength: MAX_LINE,
    validBasisRefs: uniqueRefs,
    pauseSpeech: Boolean(ctx?.pauseSpeech),
    visionEnabled: Boolean(ctx?.visionEnabled ?? perms.visionEnabled),
  };

  return [
    { role: "system", content: system },
    {
      role: "user",
      content: loadText("autonomy-user.md", { payload: JSON.stringify(userPayload) }),
    },
  ];
}

/**
 * @param {object} deps
 * @param {() => object} deps.getSettings
 * @param {(ctx?: object) => object} [deps.getModelContext]
 * @param {Function} [deps.request] - default deepseek.chatCompletions
 * @param {string} [deps.skillPath]
 */
function createAutonomyModel(deps = {}) {
  if (typeof deps.getSettings !== "function") {
    throw new Error("createAutonomyModel requires getSettings");
  }
  const getModelContext =
    typeof deps.getModelContext === "function" ? deps.getModelContext : () => ({});
  const request =
    typeof deps.request === "function"
      ? deps.request
      : (opts) => deepseek.chatCompletions(opts);
  const skillPath = deps.skillPath;

  return {
    // INTERNAL: scheduler may supply beforeRequest for precise billing.
    supportsBeforeRequest: true,
    async decide(ctx = {}, { signal, beforeRequest, canProceed, tracePlan, behaviorRecord } = {}) {
      if (signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }

      const settings = deps.getSettings() || {};
      const requestIdentity = [settings.deepseekApiKey, settings.deepseekBaseUrl,
        settings.deepseekModel, settings.visionModel, settings.deepseekEnabled,
        settings.autonomyEnabled, settings.visionEnabled, autonomyScreenAllowed(settings)];
      if (settings.autonomyEnabled === false || ctx.topicAllowed !== true || ctx.pauseSpeech === true) {
        return { kind: "none" };
      }
      const perm = permissionsOk(settings);
      if (!perm.ok) {
        throwCoded(perm.error, perm.error);
      }

      const modelCtx = getModelContext(ctx) || {};
      const persona = modelCtx.personaBlock || (modelCtx.pack && projectAutonomyCard(modelCtx.pack, settings).personaBlock);
      const time = modelCtx.localTimeLabel || modelCtx.datetime || ctx.now?.utcIso || ctx.now?.iso;
      if (!String(persona || "").trim() || !String(time || "").trim()) return { kind: "none" };
      const skillText = loadSkillText(skillPath);
      const frame = await captureAutonomyFrame({
        ctx, signal, canProceed, getSettings: deps.getSettings,
        getOwnerSnapshot: deps.getOwnerSnapshot,
        captureScreen: deps.captureScreen, notifyCapture: deps.notifyCapture,
      });
      const live = deps.getSettings() || {};
      const liveIdentity = [live.deepseekApiKey, live.deepseekBaseUrl,
        live.deepseekModel, live.visionModel, live.deepseekEnabled,
        live.autonomyEnabled, live.visionEnabled, autonomyScreenAllowed(live)];
      if (requestIdentity.some((value, i) => value !== liveIdentity[i])) {
        throw Object.assign(new Error("Autonomy settings changed"), { name: "AbortError" });
      }
      if (signal?.aborted || (typeof canProceed === "function" && canProceed() !== true)) {
        throw Object.assign(new Error("Autonomy lease changed"), { name: "AbortError" });
      }
      const messages = buildMessages({ skillText, modelCtx, ctx, frame, now: deps.now?.() });
      if (behaviorRecord?.text) messages.unshift({ role: "system", content: behaviorRecord.text });
      if (frame) {
        const last = messages[messages.length - 1];
        last.content = [{ type: "text", text: last.content }, frame.image];
      }

      const turn = createModelTurn({ source: "autonomy", owner: ctx.identity, signal, request,
        isCurrent: () => typeof canProceed !== "function" || canProceed() === true,
        beforeRequest: () => beforeRequest?.({ ctx, settings, messages }) });
      turn.arm();
      let result;
      try {
        result = await turn.send({
        audit: { roleId: modelCtx?.pack?.id || ctx?.identity?.roleId || settings.packId, source: "autonomy" },
        connection: settings.modelConnection,
        apiKey: settings.deepseekApiKey,
        baseUrl: settings.deepseekBaseUrl,
        model: frame ? settings.visionModel || settings.deepseekModel : settings.deepseekModel,
        messages,
        tools: autonomyPlanTools(ctx),
        toolChoice: { type: "function", function: { name: TOOL_NAME } },
        thinking: "disabled",
        maxTokens: MAX_TOKENS,
          timeoutMs: TIMEOUT_MS,
        });
      } finally { turn.close(); }

      const fr = finishReasonOf(result);
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (fr === "length") {
        throwCoded("truncated", "model output truncated");
      }

      const rawArgs = extractSubmitCall(result);
      if (typeof tracePlan === "function") {
        try {
          tracePlan({
            kind: ["none", "topic"].includes(rawArgs?.kind) ? rawArgs.kind : "invalid",
            hasText: typeof rawArgs?.text === "string" && Boolean(rawArgs.text.trim()),
          });
        } catch (_) { /* Diagnostics must not affect execution. */ }
      }

      if (String(result.content || "").trim()) throwCoded("extra-content", "Unexpected prose outside plan");
      const normalized = normalizePlan(rawArgs, { topicAllowed: ctx.topicAllowed === true });
      if (!normalized.ok) {
        throwCoded(normalized.error || "illegal-plan", normalized.maxLength
          ? `${normalized.error}: ${normalized.field} must be at most ${normalized.maxLength} characters`
          : normalized.error || "illegal-plan");
      }

      const plan = normalized.plan;
      if (plan.kind === "topic" && Array.isArray(plan.basis_refs) && plan.basis_refs.length) {
        const allowed = modelCtx.permissions?.memoryEnabled === true ? validRefSet(ctx, modelCtx) : new Set();
        for (const ref of plan.basis_refs) {
          if (!allowed.has(String(ref))) {
            throwCoded("forged-refs", `basis_ref not in catalog: ${ref}`);
          }
        }
      }

      return plan;
    },
  };
}

module.exports = {
  createAutonomyModel,
  projectAutonomyCard,
  permissionsOk,
  autonomyPlanTools,
  TOOL_NAME,
  CARD_FIELDS,
  MAX_TOKENS,
  TIMEOUT_MS,
  buildMessages,
};
