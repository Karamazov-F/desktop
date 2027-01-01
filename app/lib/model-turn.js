"use strict";

const { t } = require("./i18n");

const CHAT = Object.freeze({ rounds: 5, deadline: 60000, retryThinking: true });
const PROFILES = Object.freeze({ chat: CHAT, poke: CHAT, chatter: CHAT,
  daily_event: CHAT, schedule_event: CHAT, autonomy: Object.freeze({ rounds: 1, deadline: null, retryThinking: false }) });

function abortError() {
  return Object.assign(new Error("Model turn cancelled"), { name: "AbortError" });
}

// The host supplies live ownership checks and its own tool/execution policy.
// The core owns request sequencing and never has access to a mutable budget.
function createModelTurn({ source, owner, signal, isCurrent, beforeRequest, request, requestWithRetry }) {
  const profile = PROFILES[source];
  if (!profile) throw new Error("Unknown model turn source");
  const controller = new AbortController();
  let started = Date.now();
  let deadline = null, round = 0;
  const cancel = () => controller.abort(signal.reason);
  if (signal?.aborted) cancel();

  function ensureActive() {
    if (signal?.aborted || controller.signal.aborted || (isCurrent && !isCurrent())) throw abortError();
  }

  function arm() {
    if (signal && !signal.aborted) signal.addEventListener("abort", cancel, { once: true });
    armDeadline();
  }

  function armDeadline() {
    if (profile.deadline !== null && !controller.signal.aborted) {
      deadline = setTimeout(() => controller.abort(), Math.max(0, profile.deadline - (Date.now() - started)));
    }
  }

  async function duringUserWait(wait) {
    ensureActive();
    if (deadline !== null) clearTimeout(deadline);
    const waitingSince = Date.now();
    try {
      return await wait();
    } finally {
      started += Date.now() - waitingSince;
      armDeadline();
    }
  }

  function close() {
    if (deadline !== null) clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
  }

  async function send(options, { purpose = "turn", attempt = 1 } = {}) {
    ensureActive();
    if (purpose === "turn" && attempt === 1 && ++round > profile.rounds) throw Object.assign(new Error(t('errors.model.tool_limit')), { code: "REPLY_UNAVAILABLE" });
    if (profile.deadline !== null && Date.now() - started > profile.deadline) throw new Error(t('errors.model.thinking_timeout'));
    const turnRound = round, transport = profile.retryThinking ? requestWithRetry : request;
    const beforeAttempt = attempt => {
      ensureActive();
      beforeRequest?.({ source, owner, round: turnRound, attempt, purpose,
        model: options.model, messageCount: options.messages.length }, options);
    };
    beforeAttempt(attempt);
    const result = await transport({ ...options, signal: controller.signal,
      ...(profile.retryThinking ? { beforeRetry: () => beforeAttempt(attempt + 1) } : {}) });
    ensureActive();
    return result;
  }

  async function* replies(makeRequest, retryRequest) {
    for (let i = 0; i < profile.rounds; i++) {
      ensureActive();
      const request = makeRequest(i);
      let result;
      try {
        result = await send(request);
      } catch (error) {
        ensureActive();
        const retry = retryRequest?.(error, request, i);
        if (!retry) throw error;
        result = await send(retry, { attempt: 2 });
      }
      yield result;
    }
  }

  return { arm, close, ensureActive, send, replies, duringUserWait, signal: controller.signal };
}

const REFUSAL_LIMIT = 2;

/**
 * Per-turn memory of refused tool calls. A tool refused `limit` times in one turn is no longer
 * offered, so a looping model cannot keep retrying it. `keepAll` (wires that need every called tool
 * to stay declared while the history holds its calls) turns the removal off.
 */
function createToolRefusals({ limit = REFUSAL_LIMIT, keepAll = false } = {}) {
  const counts = new Map();
  const nameOf = def => def?.function?.name || def?.name;
  return {
    note(name, ok) { if (!ok && name) counts.set(name, (counts.get(name) || 0) + 1); },
    refused: name => (counts.get(name) || 0) >= limit,
    offer(tools) {
      if (keepAll || !Array.isArray(tools)) return tools;
      return tools.filter(def => (counts.get(nameOf(def)) || 0) < limit);
    },
  };
}

module.exports = { createModelTurn, createToolRefusals, REFUSAL_LIMIT, MAX_CHAT_ROUNDS: CHAT.rounds, MAX_CHAT_TURN_MS: CHAT.deadline };
