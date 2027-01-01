/**
 * A4a: real diary_compose model job — DeepSeek chatCompletions + submit_diary_entry only.
 * Does not write disk itself; returns a validated candidate for runtime/canCommit.
 *
 * Chunking contract:
 * - Each HTTP request input is bounded to ~INPUT_TOKEN_BUDGET (incl. card/skill/facts).
 * - At most MAX_HTTP_PER_JOB calls per turn.
 * - Multi-block days extract at most two blocks per turn, then return pending+checkpoint.
 * - Synthesize only after every block has been extracted (facts carry provenance).
 * - Never flatten unextracted source into a synthesize call.
 */
"use strict";

const fs = require("fs");
const { stableHash } = require("./chat-sources");
const { loadText } = require("./prompt-config");
const { readPrompt } = require("./prompt-overrides");
const { prepareModelPack, cardTextContext } = require("./prompt-assembly");
const { diaryComposeTools, allowedNamesForMode } = require("./diary-tools");
const { parseToolArgs, normalizeToolName } = require("./tools");
const { stripModelProtocol } = require("./control-tags");
const { splitByGraphemeBudget } = require("./diary-reader");
const deepseek = require("./deepseek");
const { asSourceRefs } = require("./diary-source-refs");

const INPUT_TOKEN_BUDGET = 6000;
const OUTPUT_MAX_TOKENS = 1200;
const MAX_HTTP_PER_JOB = 2;
const APPROX_CHARS_PER_TOKEN = 2; // conservative for mixed CJK
/** Leave headroom inside the budget for JSON quoting / tool schemas the transport adds. */
const BUDGET_SAFETY_TOKENS = 200;
/** Soft cap on one source segment's text chars so a single message can be split. */
const DEFAULT_SEGMENT_CHAR_BUDGET = 2400;

// first_mes / opening_raw intentionally omitted from diary projection
// (CHAT-N1: first_mes is first-open only, not resident; style from mes_example + personality).
const CARD_FIELDS = ["system_prompt", "description", "personality", "scenario", "mes_example"];

function loadSkillText(skillPath) {
  return skillPath ? fs.readFileSync(skillPath, "utf8") : readPrompt("skills", "diary-compose.md");
}

function projectWriterCard(writerPack, settings) {
  const pack = prepareModelPack(writerPack);
  const { name, replace } = cardTextContext(pack, settings || {});
  const data = pack.card?.data || {
    system_prompt: pack.persona?.systemPrompt,
    description: pack.persona?.summary,
    personality: pack.persona?.personality,
    scenario: pack.persona?.scenario,
    mes_example: pack.persona?.mes_example,
    first_mes: pack.persona?.greeting,
  };
  const lines = [loadText("diary-compose-card.md", { name })];
  for (const field of CARD_FIELDS) {
    const text = replace(data[field]);
    if (text) lines.push(loadText("diary-compose-card-field.md", { field, text }));
  }
  return { name, cardBlock: lines.join("\n"), pack };
}

function estimateTokens(text) {
  return Math.ceil(String(text || "").length / APPROX_CHARS_PER_TOKEN);
}

function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of messages || []) {
    total += estimateTokens(m.content);
  }
  return total;
}

function serializeSourceMessage(m) {
  const row = {
    source_ref: m.source_ref || m.message_id,
    turn_id: m.turn_id,
    role: m.role,
    text: m.text,
    event_date: m.event_date,
  };
  if (m.range && typeof m.range.start === "number" && typeof m.range.end === "number") {
    row.range = { start: m.range.start, end: m.range.end };
  }
  return row;
}

function buildMessages({ skillText, cardBlock, job, sourceMessages, factsFromChunks, blockedRefs, extractMode, clientSources }) {
  const payload = {
    mode: "diary_compose",
    job_id: job.job_id,
    request_id: job.request_id || job.job_id,
    writer_role_id: job.writer_role_id || job.roleId,
    target_date: job.target_date,
    timezone: job.timezone,
    source_version: job.source_version,
    memory_epoch: job.memory_epoch,
    expires_at: job.expires_at || null,
    blocked_source_refs: blockedRefs || [],
    source_messages: (sourceMessages || []).map(serializeSourceMessage),
    facts_from_chunks: factsFromChunks || [],
  };
  const systemExtra = extractMode
    ? loadText("diary-compose-extract.md")
    : clientSources ? loadText("diary-compose-client-sources.md") : "";
  const identity = job.user_identity;
  const identityText = identity?.address || identity?.gender
    ? loadText("diary-compose-identity.md", { facts: JSON.stringify(identity) }) : "";
  return [
    {
      role: "system",
      content: loadText("diary-compose-system.md", {
        skill: skillText, extract: systemExtra, card: cardBlock, user_identity: identityText,
      }),
    },
    {
      role: "user",
      content: loadText("diary-compose-user.md", { payload: JSON.stringify(payload) }),
    },
  ];
}

/** Fixed overhead tokens for skill+card+job framing with empty sources/facts. */
function estimateFixedOverhead(options) {
  const msgs = buildMessages({ ...options, sourceMessages: [], factsFromChunks: [] });
  return estimateMessagesTokens(msgs);
}

function estimateFactsTokens(facts) {
  return estimateTokens(JSON.stringify(facts || []));
}

/**
 * Split oversized messages into grapheme-bounded sub-segments.
 * Keeps original source_ref and adds UTF-16 range into the original text.
 */
function expandMessagesToSegments(messages, maxChars) {
  const cap = Math.max(64, maxChars || DEFAULT_SEGMENT_CHAR_BUDGET);
  const out = [];
  for (const m of messages || []) {
    const text = String(m.text || "");
    const ref = m.source_ref || m.message_id;
    if (text.length <= cap) {
      out.push({ ...m, source_ref: ref, text });
      continue;
    }
    const parts = splitByGraphemeBudget(text, cap);
    let offset = 0;
    for (const part of parts) {
      const start = text.indexOf(part, offset);
      const end = start + part.length;
      out.push({
        ...m,
        source_ref: ref,
        text: part,
        range: { start, end },
      });
      offset = end;
    }
  }
  return out;
}

/**
 * Pack segments into blocks that each fit within sourceTokenBudget
 * when serialized into the request payload.
 */
function chunkSegments(segments, sourceTokenBudget) {
  const budget = Math.max(64, sourceTokenBudget || 1);
  const chunks = [];
  let cur = [];
  let used = 0;
  for (const m of segments || []) {
    const cost = estimateTokens(JSON.stringify(serializeSourceMessage(m)));
    // A single segment larger than budget still forms its own block — caller
    // should have split by grapheme first; if still over, oneCall will reject.
    if (cur.length && used + cost > budget) {
      chunks.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(m);
    used += cost;
  }
  if (cur.length) chunks.push(cur);
  return chunks.length ? chunks : [[]];
}

/** Compress fact texts to fit a token budget without dropping source_refs (provenance). */
function compressFactsToBudget(facts, tokenBudget) {
  const list = (facts || []).map((f) => ({
    text: String(f.text || ""),
    source_refs: Array.isArray(f.source_refs) ? [...f.source_refs] : [],
  }));
  if (estimateFactsTokens(list) <= tokenBudget) return list;
  // Progressive trim of text bodies; never remove entries or refs (provenance).
  let guard = 0;
  while (estimateFactsTokens(list) > tokenBudget && guard < 80) {
    guard += 1;
    let trimmed = false;
    for (const f of list) {
      if (f.text.length > 2) {
        f.text = f.text.slice(0, Math.max(2, Math.floor(f.text.length * 0.6)));
        trimmed = true;
      }
    }
    if (!trimmed) break;
  }
  return list;
}

function permissionsOk(settings) {
  if (!settings?.deepseekEnabled) return { ok: false, error: "deepseek-off" };
  if (!settings?.deepseekApiKey) return { ok: false, error: "missing-key" };
  if (settings?.memoryEnabled === false) {
    return { ok: false, error: "memory-off" };
  }
  if (settings?.modelAutonomy !== true && settings?.allowDiaryCompose !== true) {
    return { ok: false, error: "model-autonomy-off" };
  }
  if (settings?.lifeStream !== true && settings?.allowDiaryCompose !== true) {
    return { ok: false, error: "life-off" };
  }
  return { ok: true };
}

function eligibleSourceRefs(refs, blocked) {
  return [...refs].filter(ref => typeof ref === "string" && !blocked.has(ref));
}

function factWithSources({ text, source_refs }) {
  return source_refs.length ? { text, source_refs } : { text };
}

function validateCandidate(candidate, job, validRefs, { deferFallback = false, useAllSources = false } = {}) {
  if (!candidate || typeof candidate !== "object") return { ok: false, error: "no-candidate" };
  if (candidate.job_id !== job.job_id) return { ok: false, error: "job-mismatch" };
  if (candidate.target_date !== job.target_date) return { ok: false, error: "date-mismatch" };
  if (candidate.source_version !== job.source_version) return { ok: false, error: "source-mismatch" };
  if (candidate.status !== "entry" && candidate.status !== "no_entry") {
    return { ok: false, error: "bad-status" };
  }
  if (candidate.status === "no_entry") {
    if (Array.isArray(candidate.paragraphs) && candidate.paragraphs.length) {
      return { ok: false, error: "no-entry-with-paragraphs" };
    }
    return { ok: true, candidate };
  }
  if (!Array.isArray(candidate.paragraphs) || !candidate.paragraphs.length) {
    return { ok: false, error: "empty-paragraphs" };
  }
  if (typeof candidate.title !== "string" || !candidate.title.trim()) {
    return { ok: false, error: "missing-title" };
  }
  const refs = validRefs || new Set();
  const blocked = new Set(job.blocked_source_refs || []);
  const fallbackRefs = eligibleSourceRefs(refs, blocked);
  const paragraphs = [];
  for (const p of candidate.paragraphs) {
    if (!p || typeof p.text !== "string" || !p.text.trim()) {
      return { ok: false, error: "empty-paragraph-text" };
    }
    if (!useAllSources && p.source_refs != null && typeof p.source_refs !== "string" && !Array.isArray(p.source_refs)) {
      return { ok: false, error: "invalid-refs" };
    }
    let source_refs = useAllSources ? [] : asSourceRefs(p.source_refs);
    for (const r of source_refs) {
      if (typeof r !== "string" || !refs.has(r)) return { ok: false, error: "unknown-ref", ref: r };
      if (blocked.has(r)) {
        return { ok: false, error: "blocked-ref", ref: r };
      }
    }
    if (!source_refs.length) {
      if (!fallbackRefs.length) return { ok: false, error: "missing-ref" };
      if (!deferFallback) source_refs = fallbackRefs;
    }
    paragraphs.push({ ...p, source_refs });
  }
  return { ok: true, candidate: { ...candidate, paragraphs } };
}

function cleanCandidateText(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return candidate;

  const cleaned = { ...candidate };
  if (typeof cleaned.title === "string") cleaned.title = stripModelProtocol(cleaned.title);
  if (Array.isArray(cleaned.paragraphs)) {
    cleaned.paragraphs = cleaned.paragraphs.map(paragraph =>
      typeof paragraph?.text === "string"
        ? { ...paragraph, text: stripModelProtocol(paragraph.text) }
        : paragraph
    );
  }
  return cleaned;
}

function extractSubmitCall(result) {
  const calls = result?.tool_calls || [];
  if (!calls.length) return { ok: false, error: "no-tool-call" };
  if (calls.length !== 1) return { ok: false, error: "multi-tool" };
  const name = normalizeToolName(calls[0].function?.name || calls[0].name);
  if (name !== "submit_diary_entry") return { ok: false, error: "wrong-tool", name };
  const args = parseToolArgs(calls[0].function?.arguments || calls[0].arguments);
  return { ok: true, args };
}

function finishReasonOf(result) {
  return result?.raw?.choices?.[0]?.finish_reason || result?.finish_reason || null;
}

async function defaultTransport(opts) {
  return deepseek.chatCompletions(opts);
}

// Only unfinished work lives here. Old chunk indexes depended on prompt wording
// and line endings, so they cannot safely locate a row in today's chunks.
const CHECKPOINT_VERSION = 1;

function chunkLayoutOf(chunks) {
  return stableHash(chunks.map(block => JSON.stringify(
    block.map(m => [m.source_ref, m.range?.start, m.range?.end])
  )));
}

function normalizeCheckpoint(raw, job, chunks, layout) {
  if (!layout || raw?.formatVersion !== CHECKPOINT_VERSION || raw.source_version !== job.source_version ||
      raw.chunkLayout !== layout || raw.blocksTotal !== chunks.length ||
      !Number.isInteger(raw.chunkIndex) || raw.chunkIndex < 0 || raw.chunkIndex > chunks.length ||
      !Array.isArray(raw.facts) || raw.facts.some(fact => typeof fact?.text !== "string") ||
      typeof raw.hasMissingFactSources !== "boolean") {
    return { chunkIndex: 0, facts: [], hasMissingFactSources: false };
  }
  return {
    chunkIndex: raw.chunkIndex,
    facts: [...raw.facts],
    hasMissingFactSources: raw.hasMissingFactSources,
  };
}

function noEntryCandidate(job) {
  return {
    status: "no_entry",
    job_id: job.job_id,
    target_date: job.target_date,
    source_version: job.source_version,
    title: "",
    paragraphs: [],
    recall_terms: [],
  };
}

function isThenable(v) {
  return v != null && typeof v.then === "function";
}

async function awaitStrictBoolean(value) {
  const v = isThenable(value) ? await value : value;
  return v === true;
}

async function awaitVerifyOk(value) {
  const v = isThenable(value) ? await value : value;
  return v && v.ok === true;
}

/**
 * Run one diary compose job.
 * @returns {{ok, candidate?, error?, pending?, httpCalls, checkpoint?, requestCharCounts?}}
 */
async function runDiaryJob({
  writerPack,
  job,
  currentActiveSnapshot,
  settings,
  signal,
  canCommit,
  budget,
  transport,
  skillPath,
  verifyLive,
} = {}) {
  const perm = permissionsOk(settings);
  if (!perm.ok) return { ok: false, error: perm.error, httpCalls: 0 };

  if (!job?.job_id || !job?.target_date || !job?.source_version) {
    return { ok: false, error: "bad-job", httpCalls: 0 };
  }

  // Lease / epoch gates from active snapshot when provided.
  if (currentActiveSnapshot) {
    if (
      job.activity_epoch != null &&
      currentActiveSnapshot.activityEpoch != null &&
      job.activity_epoch !== currentActiveSnapshot.activityEpoch
    ) {
      return { ok: false, error: "activity-epoch", httpCalls: 0 };
    }
    if (
      job.clock_epoch != null &&
      currentActiveSnapshot.clockEpoch != null &&
      job.clock_epoch !== currentActiveSnapshot.clockEpoch
    ) {
      return { ok: false, error: "clock-epoch", httpCalls: 0 };
    }
    if (job.expires_at && Date.now() > Date.parse(job.expires_at)) {
      return { ok: false, error: "ttl-expired", httpCalls: 0 };
    }
  }

  async function gateCanCommit(phase) {
    if (typeof canCommit === "function") {
      try {
        const allowed = await awaitStrictBoolean(canCommit(phase));
        if (signal?.aborted) return { ok: false, error: "aborted" };
        if (!allowed) return { ok: false, error: "can-commit-false" };
      } catch {
        if (signal?.aborted) return { ok: false, error: "aborted" };
        return { ok: false, error: "can-commit-false" };
      }
    }
    if (signal?.aborted) return { ok: false, error: "aborted" };
    return { ok: true };
  }

  async function gateVerifyLive(phase) {
    if (typeof verifyLive === "function") {
      try {
        const live = await awaitVerifyOk(verifyLive(phase));
        if (signal?.aborted) return { ok: false, error: "aborted" };
        if (!live) return { ok: false, error: "verify-live-false" };
      } catch {
        if (signal?.aborted) return { ok: false, error: "aborted" };
        return { ok: false, error: "verify-live-false" };
      }
    } else {
      const c = await gateCanCommit(phase);
      if (!c.ok) return c;
    }
    if (signal?.aborted) return { ok: false, error: "aborted" };
    return { ok: true };
  }

  async function sanitizeCheckpoint(phase, checkpoint) {
    if (checkpoint == null) return null;
    const live = await gateVerifyLive(phase);
    if (!live.ok) return null;
    return checkpoint;
  }

  /** Strip or null checkpoint after async live gates; never trust stale checkpoints. */
  async function finalize(out) {
    const result = { ...out };
    if (result.checkpoint != null) {
      const cp = await sanitizeCheckpoint("before-checkpoint", result.checkpoint);
      if (cp == null && result.checkpoint != null) {
        result.checkpoint = null;
      } else {
        result.checkpoint = cp;
      }
    }
    return result;
  }

  const preflight = await gateCanCommit("preflight");
  if (!preflight.ok) return { ok: false, error: preflight.error, httpCalls: 0 };

  const sources = Array.isArray(job.source_messages) ? job.source_messages : [];
  const validRefs = new Set(sources.map((m) => m.source_ref || m.message_id).filter(Boolean));
  const { cardBlock } = projectWriterCard(writerPack, settings);
  const framing = { skillText: loadSkillText(skillPath), cardBlock };
  const tools = diaryComposeTools();
  const allowed = allowedNamesForMode("diary_compose");
  const callTransport = typeof transport === "function" ? transport : defaultTransport;

  // Empty sources: archive as no_entry without calling the model.
  if (!sources.length) {
    return {
      ok: true,
      candidate: noEntryCandidate(job),
      httpCalls: 0,
      checkpoint: null,
    };
  }

  const fixedOverhead = estimateFixedOverhead({
    ...framing,
    job,
    blockedRefs: job.blocked_source_refs || [],
  });
  if (fixedOverhead + BUDGET_SAFETY_TOKENS >= INPUT_TOKEN_BUDGET) {
    return {
      ok: false,
      error: "need-larger-context",
      detail: "character-setting-exceeds-budget",
      httpCalls: 0,
      estimated_tokens: fixedOverhead,
      budget: INPUT_TOKEN_BUDGET,
    };
  }

  const sourceTokenBudget = Math.max(
    64,
    INPUT_TOKEN_BUDGET - fixedOverhead - BUDGET_SAFETY_TOKENS
  );
  // Char budget for grapheme splits: leave room for JSON field wrappers per segment.
  const segmentCharBudget = Math.min(
    DEFAULT_SEGMENT_CHAR_BUDGET,
    Math.max(64, Math.floor(sourceTokenBudget * APPROX_CHARS_PER_TOKEN * 0.85))
  );

  const segments = expandMessagesToSegments(sources, segmentCharBudget);
  const chunks = chunkSegments(segments, sourceTokenBudget);

  let httpCalls = 0;
  const requestCharCounts = [];
  const layout = chunks.length > 1 ? chunkLayoutOf(chunks) : null;
  const checkpoint = normalizeCheckpoint(job.checkpoint, job, chunks, layout);

  async function oneCall(messages, callTools = tools) {
    if (httpCalls >= MAX_HTTP_PER_JOB) {
      return { ok: false, error: "http-cap", httpCalls };
    }
    // Pre-send gates: cancel / canCommit that never sent must not count as HTTP.
    const httpGate = await gateCanCommit("before-http");
    if (!httpGate.ok) return { ok: false, error: httpGate.error, httpCalls };

    const est = estimateMessagesTokens(messages);
    if (est > INPUT_TOKEN_BUDGET) {
      return {
        ok: false,
        error: "input-budget",
        httpCalls,
        estimated_tokens: est,
        budget: INPUT_TOKEN_BUDGET,
      };
    }

    if (budget && typeof budget.tryConsume === "function") {
      // Historical-day compose still charges today's quota — client Clock must set budget_day.
      if (!job.budget_day) {
        return { ok: false, error: "missing-budget-day", httpCalls };
      }
      const charged = budget.tryConsume(job.budget_day, 1);
      if (!charged.ok) return { ok: false, error: "budget", httpCalls, budget: charged };
    }

    // Count only once we are committed to sending.
    httpCalls += 1;
    const bodyChars = (messages || []).reduce((n, m) => n + String(m.content || "").length, 0);
    requestCharCounts.push(bodyChars);

    try {
      const result = await callTransport({
        audit: { roleId: job.writer_role_id || job.roleId, source: "diary" },
        ...(settings.modelConnection ? { connection: settings.modelConnection } : {}),
        apiKey: settings.deepseekApiKey,
        baseUrl: settings.deepseekBaseUrl,
        model: settings.deepseekModel,
        interfaceLanguage: settings.interfaceLanguage,
        messages,
        tools: callTools,
        temperature: 0.7,
        maxTokens: OUTPUT_MAX_TOKENS,
        thinking: "disabled",
        signal,
      });
      return { ok: true, result, httpCalls };
    } catch (err) {
      // After send started / transport invoked: attempt still counts.
      if (err && err.name === "AbortError") {
        return { ok: false, error: "aborted", httpCalls };
      }
      throw err;
    }
  }

  function rawCheckpoint() {
    return {
      ...checkpoint,
      formatVersion: CHECKPOINT_VERSION,
      chunkLayout: layout,
      source_version: job.source_version,
      blocksTotal: chunks.length,
    };
  }

  async function pendingResult() {
    return finalize({
      ok: false,
      pending: true,
      error: "pending",
      httpCalls,
      checkpoint: rawCheckpoint(),
      requestCharCounts: [...requestCharCounts],
    });
  }

  try {
    const multi = chunks.length > 1;

    // Multi-block: extract up to two blocks this turn; never synthesize unextracted source.
    if (multi) {
      while (
        checkpoint.chunkIndex < chunks.length &&
        httpCalls < MAX_HTTP_PER_JOB
      ) {
        // Reserve one call for synthesize only when this extract finishes the last block
        // and we still want to synthesize in-turn. If more than one block remains after
        // this call, we can use both slots for extract.
        const blocksLeftBefore = chunks.length - checkpoint.chunkIndex;
        const willFinishExtracts = blocksLeftBefore === 1;
        // If we still need synthesize after finishing extracts, keep a slot when possible.
        if (willFinishExtracts && httpCalls >= MAX_HTTP_PER_JOB) break;
        // When extracts not yet done and we'd need synthesize later: still allow using
        // both slots for extract (synthesize waits for a later turn).

        const block = chunks[checkpoint.chunkIndex];
        // Extract carries only the current block — accumulated facts stay in the
        // checkpoint and are applied at synthesize time (keeps each request bounded).
        const extractMsgs = buildMessages({
          ...framing,
          job,
          sourceMessages: block,
          factsFromChunks: [],
          blockedRefs: job.blocked_source_refs || [],
          extractMode: true,
        });
        if (estimateMessagesTokens(extractMsgs) > INPUT_TOKEN_BUDGET) {
          return finalize({
            ok: false,
            error: "input-budget",
            httpCalls,
            checkpoint: rawCheckpoint(),
            requestCharCounts: [...requestCharCounts],
          });
        }

        const extracted = await oneCall(extractMsgs);
        if (!extracted.ok) {
          return finalize({
            ...extracted,
            checkpoint: rawCheckpoint(),
            pending: extracted.error === "http-cap",
            requestCharCounts: [...requestCharCounts],
          });
        }
        const fr = finishReasonOf(extracted.result);
        if (fr === "length") {
          return finalize({
            ok: false,
            error: "truncated",
            httpCalls,
            finish_reason: fr,
            checkpoint: rawCheckpoint(),
            requestCharCounts: [...requestCharCounts],
          });
        }
        const call = extractSubmitCall(extracted.result);
        if (!call.ok) {
          return finalize({
            ok: false,
            error: call.error,
            httpCalls,
            checkpoint: rawCheckpoint(),
            requestCharCounts: [...requestCharCounts],
          });
        }
        for (const tc of extracted.result.tool_calls || []) {
          const n = normalizeToolName(tc.function?.name || tc.name);
          if (!allowed.has(n)) {
            return finalize({
              ok: false,
              error: "forbidden-tool",
              name: n,
              httpCalls,
              checkpoint: rawCheckpoint(),
              requestCharCounts: [...requestCharCounts],
            });
          }
        }
        const validated = validateCandidate(cleanCandidateText(call.args), job, validRefs, { deferFallback: true });
        if (!validated.ok) {
          return finalize({
            ok: false,
            error: validated.error,
            httpCalls,
            ref: validated.ref,
            checkpoint: rawCheckpoint(),
            requestCharCounts: [...requestCharCounts],
          });
        }
        for (const paragraph of validated.candidate.paragraphs || []) {
          const fact = factWithSources(paragraph);
          checkpoint.hasMissingFactSources ||= !fact.source_refs;
          checkpoint.facts.push(fact);
        }
        checkpoint.chunkIndex += 1;
      }

      // Still have unextracted blocks → pending; do not synthesize or save a half diary.
      if (checkpoint.chunkIndex < chunks.length) {
        return pendingResult();
      }
      // Extracts complete. If no HTTP slot left, pending for synthesize next turn.
      if (httpCalls >= MAX_HTTP_PER_JOB) {
        return pendingResult();
      }
    }

    // Synthesize: single-block uses that block's sources; multi-block uses facts only.
    const synthesizeSources = multi ? [] : chunks[0] || [];
    // Fit facts into remaining budget (provenance kept via compress, not drop).
    const sourceEst = estimateTokens(JSON.stringify(synthesizeSources.map(serializeSourceMessage)));
    const factsBudgetFor = clientSources => Math.max(32, INPUT_TOKEN_BUDGET - sourceEst - BUDGET_SAFETY_TOKENS -
      estimateFixedOverhead({ ...framing, job, blockedRefs: job.blocked_source_refs || [], clientSources }));
    const factsBudget = factsBudgetFor(false);
    // Per-fact refs only matter when every fact has one and they all fit. Otherwise the
    // entry is archived with all of the day's sources, so refs must not use up the budget.
    let factsForSynth = compressFactsToBudget(checkpoint.facts, factsBudget);
    const useAllSources = checkpoint.hasMissingFactSources || estimateFactsTokens(factsForSynth) > factsBudget;
    if (useAllSources) {
      factsForSynth = compressFactsToBudget(checkpoint.facts.map(({ text }) => ({ text })), factsBudgetFor(true));
    }
    factsForSynth = factsForSynth.map(factWithSources);

    const synthMsgs = buildMessages({
      ...framing,
      job,
      sourceMessages: synthesizeSources,
      factsFromChunks: factsForSynth,
      blockedRefs: job.blocked_source_refs || [],
      extractMode: false,
      clientSources: useAllSources,
    });
    if (estimateMessagesTokens(synthMsgs) > INPUT_TOKEN_BUDGET) {
      return finalize({
        ok: false,
        error: "input-budget",
        httpCalls,
        checkpoint: multi ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }

    const synthesized = await oneCall(synthMsgs, diaryComposeTools({ clientSources: useAllSources }));
    if (!synthesized.ok) {
      return finalize({
        ...synthesized,
        checkpoint: multi ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }
    const fr = finishReasonOf(synthesized.result);
    if (fr === "length") {
      return finalize({
        ok: false,
        error: "truncated",
        httpCalls,
        finish_reason: fr,
        checkpoint: multi ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }
    for (const tc of synthesized.result.tool_calls || []) {
      const n = normalizeToolName(tc.function?.name || tc.name);
      if (!allowed.has(n)) {
        return { ok: false, error: "forbidden-tool", name: n, httpCalls, requestCharCounts: [...requestCharCounts] };
      }
    }
    const call = extractSubmitCall(synthesized.result);
    if (!call.ok) {
      return finalize({
        ok: false,
        error: call.error,
        httpCalls,
        checkpoint: multi ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }
    const validated = validateCandidate(cleanCandidateText(call.args), job, validRefs, {
      useAllSources,
    });
    if (!validated.ok) {
      return finalize({
        ok: false,
        error: validated.error,
        httpCalls,
        ref: validated.ref,
        checkpoint: multi ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }

    const writeGate = await gateCanCommit("before-write");
    if (!writeGate.ok) {
      return finalize({
        ok: false,
        error: writeGate.error,
        httpCalls,
        checkpoint: multi ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }

    return {
      ok: true,
      candidate: validated.candidate,
      httpCalls,
      checkpoint: null,
      requestCharCounts: [...requestCharCounts],
    };
  } catch (err) {
    if (err && err.name === "AbortError") {
      return finalize({
        ok: false,
        error: "aborted",
        httpCalls,
        checkpoint: chunks.length > 1 ? rawCheckpoint() : null,
        requestCharCounts: [...requestCharCounts],
      });
    }
    return finalize({
      ok: false,
      error: "transport",
      detail: String(err && err.message ? err.message : err).slice(0, 200),
      httpCalls,
      checkpoint: chunks.length > 1 ? rawCheckpoint() : null,
      requestCharCounts: [...requestCharCounts],
    });
  }
}

module.exports = {
  runDiaryJob,
  validateCandidate,
  projectWriterCard,
  chunkSourceMessages: (messages, tokenBudget) =>
    chunkSegments(expandMessagesToSegments(messages, DEFAULT_SEGMENT_CHAR_BUDGET), tokenBudget),
  chunkSegments,
  expandMessagesToSegments,
  compressFactsToBudget,
  estimateTokens,
  estimateMessagesTokens,
  permissionsOk,
  INPUT_TOKEN_BUDGET,
  OUTPUT_MAX_TOKENS,
  MAX_HTTP_PER_JOB,
  loadSkillText,
};
