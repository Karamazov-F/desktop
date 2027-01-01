"use strict";
const { createHash } = require("node:crypto");
const memory = require("../lib/memory");
const { locateForgetSources, validateQuery } = require("../lib/diary-forget-sources");
const { createForgetIntentClassifier } = require("../lib/forget-intent");
const { chatSourceStamp } = require("../lib/chat-sources");

const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const abortError = () => Object.assign(new Error("Chat forget cancelled"), { name: "AbortError" });

function turnMessageIds(token) {
  return { user: "msg_" + token.turnId + "_user", bot: "msg_" + token.turnId + "_bot" };
}

function createChatForgetHost({ token, pack, userText, userData, currentPack,
  loadSettings, runtime, clock, isTurnCurrent, loggedUserRow, revokeSources,
  classifyIntent, locate = locateForgetSources, commit = memory.commitForgetFacts } = {}) {
  const roleId = pack.id;
  let consumed = false;
  const classifier = classifyIntent || createForgetIntentClassifier({ getSettings: loadSettings }).classify;
  function identity() {
    const livePack = currentPack();
    const settings = loadSettings();
    const state = runtime.storeFor(roleId).getState();
    if (livePack?.id !== roleId || settings.memoryEnabled !== true || state.readBlocked || !state.issuedId) throw abortError();
    return fingerprint([livePack.persona, livePack.card, state.issuedId,
      state.roleGeneration, state.memoryRev, state.revokeRevision,
      settings.memoryEnabled, settings.deepseekEnabled, settings.deepseekApiKey,
      settings.deepseekBaseUrl, settings.deepseekModel]);
  }
  function check(signal, expected) {
    if (signal.aborted || isTurnCurrent() !== true || (expected && identity() !== expected)) throw abortError();
  }
  return async function forget(query, { signal: innerSignal } = {}) {
    if (consumed) return { ok: false, status: "denied", error: "already-consumed", privacyReset: false };
    consumed = true;
    const signal = innerSignal ? AbortSignal.any([token.signal, innerSignal]) : token.signal;
    let attempted = false, diaryRevoked = false, factsForgotten = false;
    try {
      const normalized = validateQuery(query);
      check(signal);
      const initial = identity();
      const intent = await classifier({ rawUserText: userText, query: normalized, signal });
      check(signal, initial);
      if (!intent?.ok || intent.approved !== true) {
        return { ok: false, status: "denied", error: "intent-denied", privacyReset: false };
      }
      attempted = true;
      const plan = memory.planForgetFacts(userData, roleId, normalized);
      const ids = turnMessageIds(token);
      const currentRef = loggedUserRow?.source_ref === ids.user && loggedUserRow.turn_id === token.turnId
        && loggedUserRow.role === "user" ? ids.user : null;
      const knownRefs = [...new Set([...plan.sourceRefs, ...(currentRef ? [currentRef] : [])])];
      const located = await locate(userData, roleId, { query: normalized, knownRefs,
        timeZone: clock.now().timezone, signal, timeoutMs: 10_000 });
      check(signal, initial);
      if (chatSourceStamp(userData, roleId) !== located.sourceStamp) {
        throw Object.assign(new Error("Chat sources changed before revoke"), { code: "FORGET_SOURCE_FILE_CHANGED" });
      }
      // The future bot ref is minted by this host, not supplied by a model. Blocking
      // it prevents this turn's confirmation from becoming a new diary source.
      const refs = [...new Set([...located.sourceRefs, ids.bot])];
      const historicalRefs = located.sourceRefs.filter(ref => ref !== currentRef);
      const revoked = revokeSources(roleId, refs);
      if (revoked?.ok !== true) throw Object.assign(new Error("Diary revoke unconfirmed"), { code: "DIARY_REVOKE_UNCONFIRMED" });
      diaryRevoked = true;
      check(signal);
      const committed = commit(userData, roleId, normalized, { expectedPlan: plan });
      factsForgotten = true;
      const complete = plan.unresolvedFactIds.length === 0 && located.missingKnownRefs.length === 0 &&
        (plan.matchedFactIds.length > 0 || historicalRefs.length > 0);
      return { ok: complete, status: complete ? "forgotten" : "partial", privacyReset: true,
        diaryRevoked, factsForgotten, removedFactCount: committed.removedFactCount,
        removedDiaryEntries: revoked.removed || 0,
        unresolvedSourceCount: plan.unresolvedFactIds.length + located.missingKnownRefs.length,
        reason: complete ? undefined : "historical-source-unconfirmed" };
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      return { ok: false, status: diaryRevoked ? "partial" : "failed", privacyReset: attempted,
        diaryRevoked, factsForgotten, error: error?.code || "FORGET_UNCONFIRMED" };
    }
  };
}

module.exports = { createChatForgetHost, turnMessageIds };
