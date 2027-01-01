"use strict";
const chatLog = require("../lib/chat-log");
const { createDiaryStore, chineseTokens } = require("../lib/diary-store");
const { prepareContext, warmContext, modelRowText, archiveEvidence } = require("../lib/chat-context");
const promptConfig = require("../lib/prompt-config");
const { formatMinute, historyMinute, withCurrentTime } = require("../lib/time-context");
function clip(text, bytes) {
  let out = "", size = 0;
  for (const ch of text) { const n = Buffer.byteLength(ch); if (size + n > bytes) break; out += ch; size += n; }
  return out;
}

function createChatContextHost({ userData, roleId, version, settings, time, userRow, messageIds, isTurnCurrent, isOwnerCurrent = isTurnCurrent, invitation }) {
  const persistent = settings.memoryEnabled === true;
  let store;
  let sessionRows = [];
  const snapshot = (check = isTurnCurrent) => {
    if (!check()) throw Object.assign(Error("Chat owner changed"), { name: "AbortError" });
    if (!persistent) return { owner: `${roleId}:${version}:transient`, rows: [] };
    store ||= createDiaryStore(userData, roleId);
    const meta = store.getState();
    const sourceFor = archiveEvidence(meta, roleId);
    return { owner: [roleId, meta.issuedId, meta.roleGeneration, meta.memoryRev, meta.revokeRevision].join(":"),
      rows: chatLog.loadChat(userData, roleId).map(sourceFor).filter(Boolean) };
  };
  let lastOptions;
  return {
    meta: { date: time.localDate, at: time.utcIso, timezone: time.timezone,
      userRef: messageIds.user, botRef: messageIds.bot },
    prepare(options) {
      // Require a host-owned turn identity. Current text stays verbatim and is
      // never part of the checkpoint until its completed turn is in the archive.
      if (persistent && !userRow) throw Error("Chat context source was not saved");
      sessionRows = options.fallbackRows;
      lastOptions = options;
      return prepareContext({ ...options, userData, roleId, persistent, snapshot,
        current: { text: options.userText, ref: messageIds.user, date: time.localDate, invitation,
          at: time.utcIso, timezone: time.timezone, now: formatMinute(time) } });
    },
    async warm() {
      if (!lastOptions || !isOwnerCurrent()) return;
      const { chatCompletionsRetry } = require("../lib/deepseek");
      return warmContext({ ...lastOptions, userData, roleId, persistent,
        fallbackRows: persistent ? [] : require("../lib/agent").sessionContextRows(roleId),
        snapshot: () => snapshot(isOwnerCurrent), ensureActive: () => {
          if (!isOwnerCurrent()) throw Object.assign(Error("Chat owner changed"), { name: "AbortError" });
        },
        current: { date: time.localDate, now: formatMinute(time) },
        generate: options => chatCompletionsRetry({ ...options, messages: withCurrentTime(options.messages, new Date()),
          audit: { roleId, version, source: "context-warm" }, connection: settings.modelConnection, apiKey: settings.deepseekApiKey,
          baseUrl: settings.deepseekBaseUrl, model: settings.deepseekModel, thinking: "disabled" }),
      });
    },
    tools: () => promptConfig.loadJson("chat-context-tools.json"),
    execute(name, args) {
      const snap = snapshot(), rows = (persistent ? snap.rows : sessionRows).filter(chatLog.isConversationEvidence);
      if (!args || typeof args !== "object" || Array.isArray(args)) throw Error("Invalid history request");
      const project = row => ({ ...row, text: modelRowText(row) });
      const view = (row, bytes) => ({ ref: row.source_ref || row.message_id || row.ref,
        role: row.role, date: row.event_date || null, at: row.at || null,
        time: historyMinute(row, time.timezone), excerpt: clip(row.text, bytes) });
      if (name === "search_chat_history") {
        if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 256) throw Error("Invalid history query");
        const terms = chineseTokens(args.query.toLowerCase());
        return { ok: true, hits: rows.map(project).map((row, i) => ({ row, i,
          score: terms.reduce((n, term) => n + (row.text.toLowerCase().includes(term) ? 1 : 0), 0) }))
          .filter(hit => hit.score > 0).sort((a, b) => b.score - a.score || b.i - a.i).slice(0, 4)
          .map(hit => view(hit.row, 600)) };
      }
      if (name === "read_chat_history_excerpt") {
        if (typeof args.ref !== "string" || args.ref.length > 128) throw Error("Invalid history ref");
        const offset = args.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw Error("Invalid history offset");
        const source = rows.find(row => (row.source_ref || row.message_id || row.ref) === args.ref);
        if (!source) return { ok: false, status: "not-found" };
        const row = project(source);
        const chars = Array.from(row.text), excerpt = clip(chars.slice(offset).join(""), 6000);
        const next = offset + Array.from(excerpt).length;
        return { ok: true, ...view(row, 0), excerpt, offset, nextOffset: next < chars.length ? next : null };
      }
      throw Error("Unknown history tool");
    },
  };
}
module.exports = { createChatContextHost };
