const { t } = require("./i18n");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ensureDir } = require("./paths");
const durable = require("./durable-json");
const { chatLogPath, isConversationEvidence } = require("./chat-sources");

const CHAT_CORRUPT_NOTE = "chat.log.recovered_empty";
const CHAT_UNSAVED_NOTE = "chat.log.recovery_unsaved";
const CHAT_CLEARED_BACKUP_NOTE = "chat.log.cleared_backup";
const CHAT_PAGE_SIZE = 100;
const CHAT_PAGE_BEFORE_MAX = 1000000000;
const CHAT_PAGE_BAD = "chat.log.page_bad";
const CHAT_PAGE_RANGE = "chat.log.page_range";

let onCorrupt = () => {};
const pageIndexes = new Map(); // Bounded metadata only; never retain historical bodies.

function setCorruptNotice(fn) {
  onCorrupt = typeof fn === "function" ? fn : () => {};
}

function isWs(ch) {
  return ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === "\ufeff";
}

function splitLeadingJson(text) {
  let i = 0;
  while (i < text.length && isWs(text[i])) i += 1;
  if (text[i] !== "{") return null;
  const start = i;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { head: text.slice(start, i + 1), end: i + 1 };
      if (depth < 0) return null;
    }
  }
  return null;
}

function isChatRow(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    typeof value.role === "string" && typeof value.text === "string";
}

function skipSpace(bytes, at) { while ([9, 10, 13, 32].includes(bytes[at])) at++; return at; }
function jsonEnd(bytes, start) {
  let depth = 0, quoted = false, escaped = false;
  for (let at = start; at < bytes.length; at++) {
    const b = bytes[at];
    if (quoted) { if (escaped) escaped = false; else if (b === 92) escaped = true; else if (b === 34) { quoted = false; if (!depth) return at + 1; } }
    else if (b === 34) quoted = true;
    else if (b === 123 || b === 91) depth++;
    else if (b === 125 || b === 93) { if (--depth === 0) return at + 1; }
    else if (!depth && [9, 10, 13, 32, 44].includes(b)) return at;
  }
  return bytes.length;
}

// The envelope has already passed JSON.parse. Locate its messages without
// reserializing any user text; duplicate keys follow JSON.parse's last-key rule.
function envelopeRanges(bytes, end) {
  let at = bytes.indexOf(123) + 1, ranges = [];
  while ((at = skipSpace(bytes, at)) < end && bytes[at] !== 125) {
    const keyEnd = jsonEnd(bytes, at), key = JSON.parse(bytes.subarray(at, keyEnd).toString("utf8"));
    at = skipSpace(bytes, skipSpace(bytes, keyEnd) + 1);
    const valueEnd = jsonEnd(bytes, at);
    if (key === "messages" && bytes[at] === 91) {
      ranges = []; let item = skipSpace(bytes, at + 1);
      while (item < valueEnd && bytes[item] !== 93) {
        const itemEnd = jsonEnd(bytes, item); ranges.push([item, itemEnd]);
        item = skipSpace(bytes, itemEnd); if (bytes[item] === 44) item = skipSpace(bytes, item + 1);
      }
    }
    at = skipSpace(bytes, valueEnd); if (bytes[at] === 44) at++;
  }
  return ranges;
}

// Whole-history reads need no byte ranges. A healthy file goes through the
// native decoder and JSON parser only. A byte order mark at the start of the
// file, CRLF and blank lines are handled here; anything else unusual (bad
// UTF-8, a mark at the start of a later row, a bad row) returns null so
// parseChat's exact scan decides, including the valid prefix that corruption
// recovery keeps.
function parseHealthyChat(bytes) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
  const start = text.search(/[^ \t\n\r]/);
  if (start < 0 || text[start] !== "{") return null;
  let end = text.indexOf("\n", start);
  if (end < 0) end = text.length;
  let head;
  try { head = JSON.parse(text.slice(start, end)); } catch {
    // A legacy envelope written with indentation closes on the first line
    // that holds only "}".
    const close = /\n\}[ \t\r]*(?=\n|$)/g;
    close.lastIndex = start;
    const match = close.exec(text);
    if (!match) return null;
    end = match.index + match[0].length;
    try { head = JSON.parse(text.slice(start, end)); } catch { return null; }
  }
  let messages;
  if (head && typeof head === "object" && !Array.isArray(head) && Array.isArray(head.messages)) {
    if (!head.messages.every(isChatRow)) return null;
    messages = head.messages;
  } else if (isChatRow(head)) messages = [head];
  else return null;
  for (const line of text.slice(end).split("\n")) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { return null; }
    if (!isChatRow(row)) return null;
    messages.push(row);
  }
  return { messages, validBytes: bytes.length };
}

// 旧文件是一个 { messages: [...] }。新记录接在它后面，一行一条。
// 也可以整份都是一行一条。两种都能读，追加都不重写已有字节。
// `ranges: false` lets a healthy file skip the byte offsets only the page index uses.
function parseChat(bytes, { ranges: wantRanges = true } = {}) {
  if (!bytes.length) return { messages: [], ranges: [], validBytes: 0 };
  if (!wantRanges) {
    const healthy = parseHealthyChat(bytes);
    if (healthy) return healthy;
  }
  const text = bytes.toString("utf8");
  const split = splitLeadingJson(text);
  const failed = { messages: [], ranges: [], validBytes: 0, corrupt: true };
  if (!split) return failed;
  let validBytes = Buffer.byteLength(text.slice(0, split.end), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, validBytes)));
  } catch {
    return failed;
  }
  let messages;
  let ranges;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.messages)) {
    if (!parsed.messages.every(isChatRow)) return failed;
    messages = parsed.messages.slice();
    ranges = envelopeRanges(bytes, validBytes);
  } else if (isChatRow(parsed)) {
    messages = [parsed];
    ranges = [[0, validBytes]];
  } else {
    return failed;
  }
  while (validBytes < bytes.length) {
    const nl = bytes.indexOf(0x0a, validBytes);
    const end = nl === -1 ? bytes.length : nl + 1;
    try {
      const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(validBytes, end));
      if (line.trim()) {
        const row = JSON.parse(line);
        if (!isChatRow(row)) return { messages, ranges, validBytes, corrupt: true };
        messages.push(row);
        ranges.push([validBytes, end]);
      }
    } catch {
      return { messages, ranges, validBytes, corrupt: true };
    }
    validBytes = end;
  }
  return { messages, ranges, validBytes };
}

function notify(text, key) {
  try {
    onCorrupt(text, key);
  } catch {
    console.warn("corrupt file notice failed");
  }
}

function unconfirmedClear() {
  const err = new Error(t("chat.log.clear_uncertain"));
  err.code = "CHAT_UNCONFIRMED";
  return err;
}

function pageError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function readChatFile(file, options) {
  if (!fs.existsSync(file)) return { missing: true };
  return parseChat(fs.readFileSync(file), options);
}

function settleCorrupt(file, read) {
  try {
    const backup = durable.recoverPrefix(file, read.validBytes);
    notify(read.messages.length ? t("chat.log.recovered_tail", { backup }) : t(CHAT_CORRUPT_NOTE), backup);
    return true;
  } catch (err) {
    if (!durable.isWriteHeld(file)) throw err;
    notify(t(CHAT_UNSAVED_NOTE), `chat-unsaved:${file}`);
    return false;
  }
}

function pageIndex(file) {
  const stamp = durable.fileStamp(file), cached = pageIndexes.get(file);
  if (cached?.stamp === stamp) return cached;
  const read = readChatFile(file);
  if (durable.fileStamp(file) !== stamp) throw new Error(t("chat.log.changed"));
  if (read.corrupt && !durable.isWriteHeld(file)) settleCorrupt(file, read);
  const index = { stamp: durable.fileStamp(file), ranges: read.ranges || [], bytes: read.validBytes || 0, newline: true };
  if (index.bytes) {
    const fd = fs.openSync(file, "r"), last = Buffer.alloc(1);
    try { fs.readSync(fd, last, 0, 1, index.bytes - 1); index.newline = last[0] === 10; } finally { fs.closeSync(fd); }
  }
  pageIndexes.delete(file); pageIndexes.set(file, index);
  if (pageIndexes.size > 16) pageIndexes.delete(pageIndexes.keys().next().value);
  return index;
}

function indexedRows(file, index, start, end) {
  if (start === end) return [];
  const first = index.ranges[start][0], last = index.ranges[end - 1][1], bytes = Buffer.alloc(last - first);
  const fd = fs.openSync(file, "r");
  try {
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, first + offset);
      if (!n) throw new Error(t("chat.log.read_incomplete"));
      offset += n;
    }
  } finally { fs.closeSync(fd); }
  return index.ranges.slice(start, end).map(([a, b]) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(a - first, b - first))));
}

function loadChat(userData, packId) {
  const file = chatLogPath(userData, packId);
  const read = readChatFile(file, { ranges: false });
  if (read.missing) return [];
  if (read.corrupt && !durable.isWriteHeld(file)) {
    settleCorrupt(file, read);
  }
  return applyPresentation(userData, packId, read.messages);
}

function applyPresentation(userData, packId, rows) {
  try { return require("./chat-presentation").apply(userData, packId, rows); }
  catch (error) {
    console.warn("presentation receipts unavailable", error.code || error.name);
    require("./settings").reportDataRecovery(t("chat.receipt.read_failed"));
    return rows; // New unacknowledged rows remain UNCERTAIN, never evidence.
  }
}

function loadChatPage(userData, packId, before) {
  let endBefore = null;
  if (before != null) {
    if (typeof before !== "number" || !Number.isInteger(before) || before < 0 || before > CHAT_PAGE_BEFORE_MAX) {
      throw pageError(t(CHAT_PAGE_BAD), "CHAT_PAGE_BAD");
    }
    endBefore = before;
  }
  const file = chatLogPath(userData, packId), index = pageIndex(file);
  const end = endBefore == null ? index.ranges.length : endBefore;
  if (endBefore != null && endBefore > index.ranges.length) throw pageError(t(CHAT_PAGE_RANGE), "CHAT_PAGE_RANGE");
  const start = Math.max(0, end - CHAT_PAGE_SIZE);
  const slice = applyPresentation(userData, packId, indexedRows(file, index, start, end));
  return {
    messages: slice,
    cursor: slice.length ? start : null,
    hasMore: start > 0,
  };
}

function toText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    if (typeof v.text === "string") return v.text;
    if (typeof v.message === "string") return v.message;
  }
  return String(v);
}

function appendRecord(file, message, index, onAppendStart) {
  const line = `${JSON.stringify(message)}\n`;
  const separator = index.bytes && !index.newline ? "\n" : "";
  if (onAppendStart) {
    // Report the boundary only after opening succeeds. A write error can leave
    // anything from a torn line to a complete row on disk.
    const fd = fs.openSync(file, "a");
    try {
      onAppendStart();
      fs.appendFileSync(fd, separator + line, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } else {
    fs.appendFileSync(file, separator + line, "utf8");
  }
  index.ranges.push([index.bytes + separator.length, index.bytes + separator.length + Buffer.byteLength(line)]);
  index.bytes += separator.length + Buffer.byteLength(line);
  index.newline = true; index.stamp = durable.fileStamp(file);
}

function newMessageId(packId, role, text, at) {
  return "msg_" + crypto.createHash("sha256")
    .update([String(packId || ""), String(role || ""), String(at || ""), String(text || "")].join("\0"), "utf8")
    .digest("hex").slice(0, 24);
}

function localYmd(iso, timeZone) {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      year: "numeric", month: "2-digit", day: "2-digit",
    });
    const bag = {};
    for (const part of fmt.formatToParts(d)) {
      if (part.type !== "literal") bag[part.type] = part.value;
    }
    return bag.year + "-" + bag.month + "-" + bag.day;
  } catch {
    return null;
  }
}

/**
 * Append one chat row. Optional meta (does not rewrite history):
 *   { timezone, turnId, messageId, event_date, at, source_ref }
 * New rows gain stable message_id / turn_id / event_date / timezone / source_ref.
 * onAppendStart, if provided, runs just before bytes are written.
 */
function appendChatRow(userData, packId, role, text, meta = {}, onAppendStart) {
  const file = chatLogPath(userData, packId);
  const at = meta.at || new Date().toISOString();
  const roleText = typeof role === "string" ? role : toText(role);
  const body = toText(text);
  const timeZone = meta.timezone || meta.timeZone || null;
  const messageId = meta.messageId || meta.message_id || newMessageId(packId, roleText, body, at);
  const turnId = meta.turnId || meta.turn_id || ("turn_" + messageId.slice(4));
  const eventDate = meta.event_date || meta.eventDate || (timeZone ? localYmd(at, timeZone) : localYmd(at, undefined));
  const message = {
    role: roleText,
    text: body,
    at,
    message_id: messageId,
    turn_id: turnId,
    source_ref: meta.source_ref || messageId,
  };
  if (roleText === "expression" && require("./model-expressions").accepts(meta.expressionId)) {
    message.expressionId = meta.expressionId;
  }
  const card = roleText === "bot" && (meta.dailyFormat === 1 || meta.dailyFormat === 2) ? meta.tarotCard : null;
  const original = card && require("./tarot-deck").getCard(card.id);
  if (original && typeof card.reversed === "boolean") {
    // The host selected a canonical name in the reading's language before any model await.
    const name = typeof card.name === "string" && card.name.trim() && card.name.length <= 200 ? card.name : original.name;
    message.tarotCard = { id: card.id, name, reversed: card.reversed };
    message.dailyFormat = meta.dailyFormat;
    if (meta.dailyFormat === 2 && typeof meta.dailyRemark === "string" &&
        typeof meta.dailyReading === "string" && meta.dailyReading.trim()) {
      message.dailyRemark = meta.dailyRemark;
      message.dailyReading = meta.dailyReading;
    }
  }
  if (["autonomy", "chat", "chatter", "local-fallback"].includes(meta.source)) {
    message.source = meta.source;
    message.display_status = ["DISPLAYED", "NOT_SHOWN", "UNCERTAIN"].includes(meta.display_status) ? meta.display_status : "UNCERTAIN";
    if (["pet", "wallpaper"].includes(meta.endpoint)) message.endpoint = meta.endpoint;
  }
  if (eventDate) message.event_date = eventDate;
  if (timeZone) message.timezone = timeZone;
  if (durable.isWriteHeld(file)) return null;
  const index = pageIndex(file);
  if (durable.isWriteHeld(file)) return null;
  ensureDir(path.dirname(file));
  appendRecord(file, message, index, onAppendStart);
  return message;
}

// Legacy callers explicitly request the complete history. Production append
// callers use appendChatRow so appending never materializes old conversations.
function appendChat(userData, packId, role, text, meta = {}) {
  const row = appendChatRow(userData, packId, role, text, meta);
  return row ? loadChat(userData, packId) : [];
}

function clearChat(userData, packId) {
  const file = chatLogPath(userData, packId);
  pageIndexes.delete(file);
  if (durable.isWriteHeld(file)) throw unconfirmedClear();
  const read = readChatFile(file, { ranges: false });
  if (read.missing) return;
  if (read.corrupt) {
    try {
      durable.quarantine(file);
    } catch (err) {
      if (!durable.isWriteHeld(file)) throw err;
      throw unconfirmedClear();
    }
    // 备份成功后聊天已经清空。提示交给设置页，这里不飘字。
    return { backedUp: true };
  }
  fs.rmSync(file, { force: true });
  fs.rmSync(require("./chat-presentation").receiptPath(userData, packId), { force: true });
}

module.exports = {
  chatLogPath,
  isConversationEvidence,
  loadChat,
  loadChatPage,
  appendChat,
  appendChatRow,
  clearChat,
  setCorruptNotice,
  CHAT_PAGE_SIZE,
  get CHAT_PAGE_BAD() { return t(CHAT_PAGE_BAD); },
  get CHAT_PAGE_RANGE() { return t(CHAT_PAGE_RANGE); },
  get CHAT_CORRUPT_NOTE() { return t(CHAT_CORRUPT_NOTE); },
  get CHAT_UNSAVED_NOTE() { return t(CHAT_UNSAVED_NOTE); },
  get CHAT_CLEARED_BACKUP_NOTE() { return t(CHAT_CLEARED_BACKUP_NOTE); },
};
