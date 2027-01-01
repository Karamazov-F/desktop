"use strict";
const { t } = require("./i18n");
const fs = require("node:fs"), path = require("node:path");
const { ensureDir } = require("./paths");
const durable = require("./durable-json");
const receiptIndexes = new Map(); // Status metadata, capped by recently used roles.
function receiptPath(userData, roleId) { return path.join(userData, "chats", roleId + ".presentation.jsonl"); }
function readStatuses(file, writing = false, readOnly = false) {
  if (writing && durable.isWriteHeld(file)) throw new Error(t("chat.receipt.write_held"));
  const stamp = durable.fileStamp(file), cached = receiptIndexes.get(file);
  if (cached?.stamp === stamp) return cached.statuses;
  const statuses = new Map();
  const result = durable.scanJsonl(file, row => statuses.set(row.messageId, row.status), {
    validate: row => row && typeof row.messageId === "string" && ["DISPLAYED", "NOT_SHOWN"].includes(row.status),
  });
  if (durable.fileStamp(file) !== stamp) throw new Error(t("chat.receipt.changed"));
  if (result.badTail) {
    if (readOnly) return statuses;
    try {
      const backup = durable.recoverPrefix(file, result.validBytes);
      require("./settings").reportDataRecovery(t("chat.receipt.recovered_tail", { backup }));
    } catch (error) {
      require("./settings").reportDataRecovery(t("chat.receipt.recovery_failed"));
      if (writing) throw error;
    }
  }
  if (writing && durable.isWriteHeld(file)) throw new Error(t("chat.receipt.write_held"));
  let newline = true;
  if (result.validBytes) {
    const fd = fs.openSync(file, "r"), last = Buffer.alloc(1);
    try { fs.readSync(fd, last, 0, 1, result.validBytes - 1); newline = last[0] === 10; } finally { fs.closeSync(fd); }
  }
  receiptIndexes.delete(file); receiptIndexes.set(file, { statuses, newline, stamp: durable.fileStamp(file) });
  if (receiptIndexes.size > 16) receiptIndexes.delete(receiptIndexes.keys().next().value);
  return statuses;
}
function record(userData, roleId, messageId, status) {
  if (!["DISPLAYED", "NOT_SHOWN"].includes(status)) throw new Error("Invalid presentation status");
  const file = receiptPath(userData, roleId); ensureDir(path.dirname(file));
  const statuses = readStatuses(file, true), index = receiptIndexes.get(file);
  // A complete last receipt without a newline is valid, but cannot be joined to the next JSON object.
  const separator = index.newline ? "" : "\n";
  fs.appendFileSync(file, separator + JSON.stringify({ messageId, status, at: new Date().toISOString() }) + "\n");
  statuses.set(messageId, status); index.newline = true; index.stamp = durable.fileStamp(file);
}
function apply(userData, roleId, rows) {
  const file = receiptPath(userData, roleId);
  if (!fs.existsSync(file)) return rows;
  const statuses = readStatuses(file);
  return rows.map(row => withStatus(row, statuses));
}
function readStatusMap(userData, roleId, { readOnly = false } = {}) {
  return new Map(readStatuses(receiptPath(userData, roleId), false, readOnly));
}
function withStatus(row, statuses) {
  return ["chat", "chatter", "autonomy"].includes(row?.source) && statuses.has(row.message_id)
    ? { ...row, display_status: statuses.get(row.message_id) } : row;
}
module.exports = { record, apply, receiptPath, readStatusMap, withStatus };
