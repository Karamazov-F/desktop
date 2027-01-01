"use strict";

const { createHash } = require("node:crypto");
const { createChatDiaryTools } = require("../lib/chat-diary-tools");

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function createChatDiaryHost({ token, senderId, pack, currentPack, loadSettings, runtime,
  clock, nowMono, isTurnCurrent, userToolCap, openReader } = {}) {
  const roleId = pack.id;
  const store = runtime.storeFor(roleId);
  if (store.getIssuedId() == null) runtime.upgradeLegacyIdentity(roleId);
  function liveSnapshot() {
    if (isTurnCurrent() !== true || token.signal.aborted) return null;
    const livePack = currentPack();
    if (livePack?.id !== roleId) return null;
    const state = store.getState();
    if (state.readBlocked || !state.issuedId || !state.roleGeneration || !state.memoryRev) return null;
    const settings = loadSettings();
    return {
      roleId, sessionId: token.turnId,
      roleGeneration: digest([state.roleGeneration, livePack.persona, livePack.card]),
      memoryEpoch: state.memoryRev,
      sourceVersion: digest([state.issuedId, state.revokeRevision]),
      permissionEpoch: digest([settings.memoryEnabled, settings.deepseekEnabled,
        settings.deepseekApiKey, settings.deepseekBaseUrl, settings.deepseekModel]),
      windowEpoch: senderId, memoryEnabled: settings.memoryEnabled === true,
    };
  }
  return createChatDiaryTools({
    mode: "user_chat", turn: { turnId: token.turnId },
    snapshot: liveSnapshot(), liveSnapshot, clock, nowMono, signal: token.signal,
    openReader: ({ ticket, ...request }) => userToolCap?.claim("open_diary", ticket)
      ? openReader(request) : { ok: false, reason: "canOpen-false" },
    search: (id, query, options) => runtime.searchDiary(id, query, options).map(row => {
      let snippet = "";
      for (const char of String(row.snippet || "")) {
        if (Buffer.byteLength(snippet + char, "utf8") > 180) break;
        snippet += char;
      }
      return { ...row, snippet };
    }),
    readExcerpt: (id, entryId) => {
      const row = runtime.readExcerpt(id, entryId);
      if (!row?.ok) throw new Error("Diary excerpt unavailable");
      // Keep the shared tool response budget useful even for a long diary entry.
      let excerpt = "";
      for (const char of (row.paragraphs || []).join("\n\n")) {
        if (Buffer.byteLength(excerpt + char, "utf8") > 2400) break;
        excerpt += char;
      }
      return { entry_id: row.entry_id, event_date: row.event_date, title: row.title,
        excerpt, includes_role_feeling: row.includes_role_feeling === true };
    },
  });
}

module.exports = { createChatDiaryHost };
