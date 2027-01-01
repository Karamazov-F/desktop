const RECENT_MESSAGES = 16;

/* Idle chatter must not capture the screen, even when the user has
   allowed screenshots for explicit requests. */
function chatterTurnExtras() {
  return {
    captureScreen: null,
    allowVision: false,
  };
}

// Runs in the source worker. Keep only the tail and leave recovery to the
// archive owner. Check the privacy state again before returning any text.
function readArchivedChatterHistory(userData, roleId) {
  const fs = require("node:fs");
  const { pathsFor, mergeBlockedSourceRefs } = require("./diary-store");
  const { archiveEvidence, dialogueRow, modelRowText } = require("./chat-context");
  const { chatLogPath, streamChatRows } = require("./diary-source");
  const { readStatusMap, withStatus } = require("./chat-presentation");
  const stateFile = pathsFor(userData, roleId).state;
  const readState = () => {
    try { return fs.readFileSync(stateFile, "utf8"); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  const before = readState();
  let meta;
  try { meta = before === null ? {} : JSON.parse(before); }
  catch { throw Error("Chat context source recovery required"); }
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.readBlocked) return [];
  const sourceFor = archiveEvidence({ ...meta, blocked_source_refs: mergeBlockedSourceRefs(meta.blocked_source_refs, []) }, roleId);
  const statuses = readStatusMap(userData, roleId, { readOnly: true }), recent = [];
  streamChatRows(chatLogPath(userData, roleId), (row, index) => {
    const source = sourceFor(withStatus(row, statuses), index);
    if (!source) return;
    row = dialogueRow(source);
    if (!row) return;
    recent.push(row);
    if (recent.length > RECENT_MESSAGES) recent.shift();
  }, { strict: true });
  if (readState() !== before) return [];
  return recent.map(row => {
    const at = row.at ?? row.ts ?? row.time;
    const date = row.event_date ?? at;
    return { role: row.role === "user" ? "user" : "assistant", content: modelRowText(row),
      at, timezone: row.timezone, event_date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined };
  });
}

function loadRecentChatterHistory(userData, roleId, signal) {
  return require("./diary-source-async").readChatterHistoryAsync(userData, roleId, { signal });
}

module.exports = { chatterTurnExtras, RECENT_MESSAGES, readArchivedChatterHistory, loadRecentChatterHistory };
