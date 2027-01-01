"use strict";

const path = require("node:path");
const { createHash } = require("node:crypto");
const presentation = require("./chat-presentation");
const { fileStamp } = require("./durable-json");

function stableHash(parts) {
  return createHash("sha256").update(parts.join("\0"), "utf8").digest("hex").slice(0, 24);
}

function chatLogPath(userData, packId) {
  return path.join(userData, "chats", `${packId}.json`);
}

function messageIdOf(row, index, packId) {
  if (typeof row?.message_id === "string" && row.message_id.trim()) return row.message_id.trim();
  if (typeof row?.id === "string" && row.id.trim()) return row.id.trim();
  const at = row?.at || row?.ts || "";
  const role = row?.role || "";
  const text = row?.text || row?.content || "";
  return `msg_${stableHash([String(packId || ""), String(index), String(at), String(role), String(text)])}`;
}

function explicitTurnId(row) {
  return String(row?.turn_id || row?.turnId || "").trim();
}

function turnIdOf(row, index, packId) {
  return explicitTurnId(row) || `turn_${stableHash([String(packId || ""), String(index), messageIdOf(row, index, packId)])}`;
}

function isConversationEvidence(row) {
  if (row?.role === "script" || row?.role === "script-action" || row?.source === "local-fallback") return false;
  return !["autonomy", "chat", "chatter"].includes(row?.source) || row.display_status === "DISPLAYED";
}

function isReply(row) {
  return row.role === "assistant" || row.role === "bot";
}

function pendingTurnReply(row) {
  return isReply(row) && row.source === "chat" && row.display_status === "UNCERTAIN" && Boolean(explicitTurnId(row));
}

function conversationSource(row, index, packId, statuses, includePending = false) {
  if (statuses) row = presentation.withStatus(row, statuses);
  if (!isConversationEvidence(row) && !(includePending && pendingTurnReply(row))) return null;
  const id = messageIdOf(row, index, packId);
  return { ...row, message_id: id, source_ref: row.source_ref || id };
}

function isBlockedSource(row, blocked) {
  return blocked.has(row.message_id) || blocked.has(row.source_ref);
}

// Explicit turn IDs can link late replies across intervening rows. An old
// reply with no turn ID can only consume the most recent legacy user's turn.
function createTurnResolver(packId) {
  let openUser = null;
  return (row, index, date = null) => {
    const explicit = explicitTurnId(row);
    if (row.role === "user") {
      const id = explicit || `turn_${stableHash([String(packId || ""), row.message_id])}`;
      openUser = { id, explicit, date };
      return { id };
    }
    if (isReply(row) && openUser && openUser.explicit === explicit) {
      const { id, date: userDate } = openUser;
      openUser = null;
      return { id, userDate };
    }
    return { id: explicit || turnIdOf(row, index, packId) };
  };
}

function chatSourceStamp(userData, roleId) {
  return JSON.stringify([fileStamp(chatLogPath(userData, roleId)), fileStamp(presentation.receiptPath(userData, roleId))]);
}

module.exports = { stableHash, chatLogPath, messageIdOf, turnIdOf, conversationSource, isBlockedSource,
  isConversationEvidence, isReply, createTurnResolver, chatSourceStamp };
