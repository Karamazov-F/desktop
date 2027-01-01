/**
 * Diary source: stable ids + streaming day extraction from chats/<role>.json.
 * Does NOT call loadChat() / read the whole book into memory for day scans.
 * Does NOT rewrite historical chat files.
 *
 * Old {messages:[...]} prefix is parsed item-by-item with a small state machine:
 * each complete array element is JSON.parsed and delivered via onRow as soon as
 * that object closes — never concatenates / parses the entire messages array.
 */
"use strict";

const fs = require("fs");
const crypto = require("crypto");
const { parseYmd } = require("./clock-service");
const { readStatusMap } = require("./chat-presentation");
const { chatLogPath, stableHash, messageIdOf, turnIdOf, conversationSource, createTurnResolver,
  isConversationEvidence, isBlockedSource } = require("./chat-sources");

const READ_CHUNK = 64 * 1024;

/**
 * Resolve event_date. Missing/invalid timestamps return null — never guess today/yesterday.
 * Old UTC `at` without historical timezone: convert with enableTimeZone and mark basis.
 */
function eventDateOf(row, timeZone) {
  if (row && typeof row.event_date === "string" && parseYmd(row.event_date)) {
    return { event_date: row.event_date, event_date_basis: row.event_date_basis || "row" };
  }
  const at = row?.at || row?.ts || row?.time;
  if (!at) return { event_date: null, event_date_basis: "missing" };
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return { event_date: null, event_date_basis: "invalid-timestamp" };
  try {
    const tz = row.timezone || timeZone || "UTC";
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const bag = {};
    for (const part of fmt.formatToParts(d)) {
      if (part.type !== "literal") bag[part.type] = part.value;
    }
    const ymd = `${bag.year}-${bag.month}-${bag.day}`;
    if (!parseYmd(ymd)) return { event_date: null, event_date_basis: "invalid-timestamp" };
    const basis = row.timezone ? "row-timezone" : "utc-at-enable-timezone";
    return { event_date: ymd, event_date_basis: basis };
  } catch {
    return { event_date: null, event_date_basis: "invalid-timestamp" };
  }
}

function createAnnotator(packId, timeZone, statuses, blocked = new Set()) {
  const resolveTurn = createTurnResolver(packId);
  return (raw, index) => {
    const row = conversationSource(raw, index, packId, statuses);
    if (!row) return null;
    const dated = eventDateOf(row, timeZone);
    const turn = resolveTurn(row, index, dated.event_date);
    if (isBlockedSource(row, blocked)) return null;
    return {
      ...row,
      turn_id: turn.id,
      event_date: turn.userDate || dated.event_date,
      event_date_basis: turn.userDate ? "follow-user-turn" : dated.event_date_basis,
      timezone: row.timezone || timeZone || null,
      source_ref: row.message_id,
    };
  };
}

function annotateMessages(messages, { packId, timeZone } = {}) {
  const annotate = createAnnotator(packId, timeZone);
  const out = [];
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i += 1) {
    const row = annotate(list[i] || {}, i);
    if (row) out.push(row);
  }
  return out;
}

/** Content digest of body text — not a second full-body copy in the version string. */
function contentDigestOf(text) {
  return stableHash([String(text == null ? "" : text)]);
}

/**
 * Stable source version. Includes message id, event_date, normalized role/turn,
 * and a content digest so same-id/same-date/same-length text corrections diverge.
 * Deterministic: identical messages → identical version on every read.
 */
function sourceVersionPart(message) {
  return [
    String(message.message_id || ""),
    String(message.event_date || ""),
    String(message.role || ""),
    String(message.turn_id || message.turnId || ""),
    contentDigestOf(message.text ?? message.content ?? ""),
  ].join(":");
}

function sourceVersionOf(messages) {
  return `src_${stableHash((messages || []).map(sourceVersionPart))}`;
}

function normalizeBlockedRef(ref) {
  if (ref == null) return null;
  if (typeof ref === "string") {
    const id = ref.trim();
    return id ? { id, version: null } : null;
  }
  if (typeof ref === "object" && !Array.isArray(ref)) {
    const id = String(ref.id || ref.source_ref || ref.message_id || "").trim();
    if (!id) return null;
    let version = null;
    if (ref.version != null && String(ref.version).trim()) version = String(ref.version).trim();
    else if (ref.source_version != null && String(ref.source_version).trim()) {
      version = String(ref.source_version).trim();
    }
    return { id, version };
  }
  return null;
}

/** Normalize a list into unique {id, version|null} without any forgotten body text. */
function normalizeBlockedRefs(refs) {
  const out = [];
  const seen = new Set();
  for (const raw of refs || []) {
    const n = normalizeBlockedRef(raw);
    if (!n) continue;
    const key = n.version ? `${n.id}\0${n.version}` : `${n.id}\0*`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(n.version ? { id: n.id, version: n.version } : { id: n.id });
  }
  return out;
}

function buildBlockedIdSet(blockedRefs) {
  const set = new Set();
  for (const n of normalizeBlockedRefs(blockedRefs)) set.add(n.id);
  return set;
}

function isSourceRefBlocked(refId, blockedRefs) {
  if (!refId) return false;
  return buildBlockedIdSet(blockedRefs).has(String(refId));
}

function filterMessagesExcludingBlocked(messages, blockedRefs) {
  const blocked = buildBlockedIdSet(blockedRefs);
  return (messages || []).filter(row => row && isConversationEvidence(row) && !isBlockedSource(row, blocked));
}

function groupByEventDate(annotated) {
  const map = new Map();
  for (const row of annotated || []) {
    const d = row.event_date;
    if (!d) continue;
    if (!map.has(d)) map.set(d, []);
    map.get(d).push(row);
  }
  return map;
}

/** Closed days strictly before today that have real USER participation. */
function pendingArchiveDates(annotated, todayYmd) {
  const by = groupByEventDate(annotated);
  const dates = [...by.keys()].filter((d) => d < todayYmd).sort();
  return dates.filter((d) => (by.get(d) || []).some((r) => r.role === "user"));
}

function isChatRow(value) {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.role === "string" &&
    typeof value.text === "string"
  );
}

/** Bytes of an incomplete UTF-8 sequence at the end of buf (0 if complete). */
function incompleteUtf8Tail(buf) {
  if (!buf || buf.length === 0) return 0;
  let i = buf.length - 1;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) i -= 1;
  if (i < 0) return buf.length;
  const lead = buf[i];
  if (lead < 0x80) return 0;
  let need = 0;
  if ((lead & 0xe0) === 0xc0) need = 2;
  else if ((lead & 0xf0) === 0xe0) need = 3;
  else if ((lead & 0xf8) === 0xf0) need = 4;
  else return 0;
  const have = buf.length - i;
  return have < need ? have : 0;
}

function decodeUtf8Streaming(carryBuf, chunk) {
  const merged = carryBuf.length ? Buffer.concat([carryBuf, chunk]) : chunk;
  const tail = incompleteUtf8Tail(merged);
  const complete = tail > 0 ? merged.subarray(0, merged.length - tail) : merged;
  const rest = tail > 0 ? Buffer.from(merged.subarray(merged.length - tail)) : Buffer.alloc(0);
  return { text: complete.toString("utf8"), rest };
}

function isCancelled(options) {
  if (!options) return false;
  if (typeof options.shouldCancel === "function" && options.shouldCancel()) return true;
  if (options.signal && options.signal.aborted) return true;
  return false;
}

function chatFormatError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function throwIfStrictIncomplete(options, state) {
  if (!options.strict) return;
  const { cancelled, utf8Carry, mode, lineBuf } = state;
  if (cancelled) {
    throw chatFormatError("CHAT_SCAN_INCOMPLETE", "Chat log scan did not finish reading the file");
  }
  if (utf8Carry && utf8Carry.length > 0) {
    throw chatFormatError("CHAT_FORMAT_INCOMPLETE", "Incomplete UTF-8 sequence at end of chat log");
  }
  if (mode === "array") {
    throw chatFormatError("CHAT_FORMAT_INCOMPLETE", "Incomplete messages array element at end of chat log");
  }
  if (mode === "prefix" || mode === "skip_tail") {
    throw chatFormatError("CHAT_FORMAT_INCOMPLETE", "Incomplete chat log wrapper at end of file");
  }
  if (mode === "boot") throw chatFormatError("CHAT_FORMAT_JSON", "Chat file has no JSON message");
  if (mode === "jsonl" && lineBuf && lineBuf.trim()) {
    throw chatFormatError("CHAT_FORMAT_INCOMPLETE", "Incomplete JSONL line at end of chat log");
  }
}

/**
 * Stream chat rows from mixed {messages:[...]} prefix + JSONL tail.
 * Inside messages[], each complete object is delivered via onRow as soon as it
 * closes — never waits for the whole array / wrapper.
 * onRow(row, index, meta) — meta.bytesRead is disk bytes read so far.
 */
function streamChatRows(filePath, onRow, options = {}) {
  if (!fs.existsSync(filePath)) return { count: 0, bytesRead: 0, cancelled: false };
  const stat = fs.statSync(filePath);
  if (stat.size === 0) return { count: 0, bytesRead: 0, cancelled: false };

  const maxBytes = options.maxBytes != null ? Number(options.maxBytes) : Infinity;
  const strict = Boolean(options.strict);
  const contentSha = options.computeContentSha256 ? crypto.createHash("sha256") : null;
  const utf8Validator = strict ? new TextDecoder("utf-8", { fatal: true }) : null;
  const fd = fs.openSync(filePath, "r");
  let index = 0;
  let filePos = 0;
  let bytesRead = 0;
  let utf8Carry = Buffer.alloc(0);
  let cancelled = false;
  let sawLeadingObject = false;

  /*
   * Modes:
   *  boot          — skip ws; '{' → prefix, else JSONL
   *  prefix        — scan leading object for "messages":[ ; keep headBuf until found or close
   *  array         — parse messages[] elements one at a time
   *  skip_tail     — after ], skip until wrapper depth 0
   *  jsonl         — line-delimited rows
   */
  let mode = "boot";
  let inString = false;
  let escaped = false;
  let depth = 0; // brace depth for prefix/skip_tail
  let headBuf = ""; // leading object text until messages[ or close (small in practice)
  let keyBuf = null; // null | accumulating key string
  let afterMessagesKey = false; // saw "messages" key, waiting for : then [
  let bracketDepth = 0; // for skipping non-messages arrays in prefix
  let skipArrInString = false;
  let skipArrEscaped = false;

  // array element collector
  let el = "";
  let elDepth = 0; // 0 = between; >0 object/array; -1 string prim; -2 other prim
  let elInString = false;
  let elEscaped = false;

  let lineBuf = "";
  let arrayNeedsSeparator = false;
  let arrayAfterComma = false;
  let strictEnvelope = "";

  function emitRow(row) {
    if (strict && mode === "array") arrayNeedsSeparator = true;
    if (!isChatRow(row)) {
      if (strict) {
        throw chatFormatError("CHAT_FORMAT_JSON", "Chat log element is not a valid message row");
      }
      return;
    }
    try {
      onRow(row, index, { bytesRead });
    } catch (err) {
      if (strict) {
        if (err && err.code) throw err;
        throw chatFormatError("CHAT_ROW_CALLBACK_ERROR", err && err.message ? err.message : "onRow failed");
      }
      return;
    }
    index += 1;
  }

  function tryEmitParsed(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (strict) {
        throw chatFormatError("CHAT_FORMAT_JSON", "Invalid JSON in chat log");
      }
      return;
    }
    emitRow(parsed);
  }

  function enterArray() {
    // Validate wrapper syntax with an empty array placeholder, never retaining
    // the actual messages array. Bound ancillary wrapper metadata as well.
    if (strict) strictEnvelope = headBuf + "[]";
    arrayNeedsSeparator = false;
    arrayAfterComma = false;
    mode = "array";
    headBuf = "";
    inString = false;
    escaped = false;
    afterMessagesKey = false;
    keyBuf = null;
    el = "";
    elDepth = 0;
    elInString = false;
    elEscaped = false;
  }

  function process(text) {
    let i = 0;
    while (i < text.length) {
      if (mode === "boot") {
        const ch = text[i];
        if (/\s/.test(ch)) {
          i += 1;
          continue;
        }
        if (ch === "{") {
          sawLeadingObject = true;
          mode = "prefix";
          depth = 1;
          headBuf = "{";
          inString = false;
          escaped = false;
          keyBuf = null;
          afterMessagesKey = false;
          i += 1;
          continue;
        }
        mode = "jsonl";
        lineBuf = text.slice(i);
        return;
      }

      if (mode === "prefix") {
        // May be mid-skip of a nested non-messages array
        if (bracketDepth > 0) {
          const ch = text[i];
          headBuf += ch;
          if (skipArrInString) {
            if (skipArrEscaped) skipArrEscaped = false;
            else if (ch === "\\") skipArrEscaped = true;
            else if (ch === '"') skipArrInString = false;
            i += 1;
            continue;
          }
          if (ch === '"') {
            skipArrInString = true;
            i += 1;
            continue;
          }
          if (ch === "[") bracketDepth += 1;
          else if (ch === "]") bracketDepth -= 1;
          else if (ch === "{") depth += 1;
          else if (ch === "}") depth -= 1;
          i += 1;
          continue;
        }

        const ch = text[i];

        if (afterMessagesKey) {
          if (/\s/.test(ch)) {
            headBuf += ch;
            i += 1;
            continue;
          }
          if (ch === ":") {
            headBuf += ch;
            i += 1;
            continue;
          }
          if (ch === "[") {
            // Found messages array — drop headBuf, stream elements
            enterArray();
            i += 1;
            continue;
          }
          // "messages" was not an array — keep scanning as normal
          afterMessagesKey = false;
        }

        if (inString) {
          headBuf += ch;
          if (escaped) {
            if (keyBuf !== null) keyBuf += ch;
            escaped = false;
            i += 1;
            continue;
          }
          if (ch === "\\") {
            if (keyBuf !== null) keyBuf += ch;
            escaped = true;
            i += 1;
            continue;
          }
          if (ch === '"') {
            inString = false;
            i += 1;
            continue;
          }
          if (keyBuf !== null) keyBuf += ch;
          i += 1;
          continue;
        }

        if (ch === '"') {
          headBuf += ch;
          inString = true;
          escaped = false;
          // Start potential key accumulation only when at depth where keys appear.
          // After a key closes, we check on ':' 
          keyBuf = "";
          i += 1;
          continue;
        }

        if (ch === "{") {
          headBuf += ch;
          depth += 1;
          keyBuf = null;
          i += 1;
          continue;
        }
        if (ch === "}") {
          headBuf += ch;
          depth -= 1;
          keyBuf = null;
          i += 1;
          if (depth === 0) {
            // Whole leading object, no messages[] — try as single chat row
            try {
              const parsed = JSON.parse(headBuf);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.messages)) {
                for (const row of parsed.messages) emitRow(row);
              } else {
                emitRow(parsed);
              }
            } catch (err) {
              if (strict) {
                if (err && err.code) throw err;
                throw chatFormatError("CHAT_FORMAT_JSON", "Invalid JSON in chat log wrapper");
              }
            }
            headBuf = "";
            mode = "jsonl";
            lineBuf = text.slice(i);
            return;
          }
          continue;
        }
        if (ch === "[") {
          headBuf += ch;
          keyBuf = null;
          bracketDepth = 1;
          skipArrInString = false;
          skipArrEscaped = false;
          i += 1;
          continue;
        }
        if (ch === ":") {
          headBuf += ch;
          if (keyBuf === "messages" && depth === 1) {
            afterMessagesKey = true;
          }
          keyBuf = null;
          i += 1;
          continue;
        }
        if (ch === "," || /\s/.test(ch)) {
          headBuf += ch;
          if (ch === ",") keyBuf = null;
          i += 1;
          continue;
        }
        // value token start
        headBuf += ch;
        keyBuf = null;
        i += 1;
        continue;
      }

      if (mode === "array") {
        if (elDepth === 0 && el.length === 0) {
          const ch = text[i];
          if (/\s/.test(ch)) {
            i += 1;
            continue;
          }
          if (ch === ",") {
            if (strict && !arrayNeedsSeparator) throw chatFormatError("CHAT_FORMAT_JSON", "Unexpected array comma");
            arrayNeedsSeparator = false;
            arrayAfterComma = true;
            i += 1;
            continue;
          }
          if (ch === "]") {
            if (strict && arrayAfterComma) throw chatFormatError("CHAT_FORMAT_JSON", "Trailing array comma");
            mode = "skip_tail";
            // still inside wrapper object (depth was 1 when we entered messages)
            depth = 1;
            inString = false;
            escaped = false;
            i += 1;
            continue;
          }
          if (strict && arrayNeedsSeparator) throw chatFormatError("CHAT_FORMAT_JSON", "Missing array comma");
          arrayAfterComma = false;
          if (ch === "{" || ch === "[") {
            el = ch;
            elDepth = 1;
            elInString = false;
            elEscaped = false;
            i += 1;
            continue;
          }
          if (ch === '"') {
            el = '"';
            elDepth = -1;
            elInString = true;
            elEscaped = false;
            i += 1;
            continue;
          }
          el = ch;
          elDepth = -2;
          i += 1;
          continue;
        }

        if (elDepth === -1) {
          const ch = text[i];
          el += ch;
          if (elEscaped) {
            elEscaped = false;
            i += 1;
            continue;
          }
          if (ch === "\\") {
            elEscaped = true;
            i += 1;
            continue;
          }
          if (ch === '"') {
            tryEmitParsed(el);
            el = "";
            elDepth = 0;
            i += 1;
            continue;
          }
          i += 1;
          continue;
        }

        if (elDepth === -2) {
          const ch = text[i];
          if (ch === "," || ch === "]" || /\s/.test(ch)) {
            tryEmitParsed(el.trim());
            el = "";
            elDepth = 0;
            continue; // reprocess delimiter
          }
          el += ch;
          i += 1;
          continue;
        }

        // nested object/array
        {
          const ch = text[i];
          el += ch;
          if (elInString) {
            if (elEscaped) elEscaped = false;
            else if (ch === "\\") elEscaped = true;
            else if (ch === '"') elInString = false;
            i += 1;
            continue;
          }
          if (ch === '"') {
            elInString = true;
            i += 1;
            continue;
          }
          if (ch === "{" || ch === "[") {
            elDepth += 1;
            i += 1;
            continue;
          }
          if (ch === "}" || ch === "]") {
            elDepth -= 1;
            i += 1;
            if (elDepth === 0) {
              tryEmitParsed(el);
              el = "";
            }
            continue;
          }
          i += 1;
        }
        continue;
      }

      if (mode === "skip_tail") {
        const ch = text[i];
        if (strict) {
          strictEnvelope += ch;
          if (strictEnvelope.length > 1_048_576) throw chatFormatError("CHAT_FORMAT_JSON", "Wrapper metadata exceeds limit");
        }
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          i += 1;
          continue;
        }
        if (ch === '"') {
          inString = true;
          i += 1;
          continue;
        }
        if (ch === "{") {
          depth += 1;
          i += 1;
          continue;
        }
        if (ch === "}") {
          depth -= 1;
          i += 1;
          if (depth === 0) {
            if (strict) {
              try { JSON.parse(strictEnvelope); }
              catch { throw chatFormatError("CHAT_FORMAT_JSON", "Invalid chat wrapper syntax"); }
              strictEnvelope = "";
            }
            mode = "jsonl";
            lineBuf = text.slice(i);
            return;
          }
          continue;
        }
        i += 1;
        continue;
      }

      if (mode === "jsonl") {
        lineBuf += text.slice(i);
        return;
      }

      i += 1;
    }
  }

  function flushJsonlLines(final) {
    let rest = lineBuf;
    let nl;
    while ((nl = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (!line.trim()) continue;
      tryEmitParsed(line);
    }
    lineBuf = rest;
    if (final && lineBuf.trim()) {
      tryEmitParsed(lineBuf);
      lineBuf = "";
    }
  }

  try {
    while (filePos < stat.size) {
      if (isCancelled(options)) {
        cancelled = true;
        break;
      }
      if (bytesRead >= maxBytes) {
        cancelled = true;
        break;
      }
      const remainCap = Number.isFinite(maxBytes) ? Math.max(0, maxBytes - bytesRead) : READ_CHUNK;
      const chunkSize = Math.min(READ_CHUNK, stat.size - filePos, remainCap || READ_CHUNK);
      if (chunkSize <= 0) {
        cancelled = true;
        break;
      }
      const chunk = Buffer.alloc(chunkSize);
      const n = fs.readSync(fd, chunk, 0, chunkSize, filePos);
      if (n <= 0) break;
      filePos += n;
      bytesRead += n;
      if (contentSha) contentSha.update(chunk.subarray(0, n));
      if (utf8Validator) {
        try { utf8Validator.decode(chunk.subarray(0, n), { stream: true }); }
        catch { throw chatFormatError("CHAT_FORMAT_JSON", "Invalid chat UTF-8"); }
      }

      const decoded = decodeUtf8Streaming(utf8Carry, chunk.subarray(0, n));
      utf8Carry = decoded.rest;
      if (decoded.text) process(decoded.text);
      if (mode === "jsonl") flushJsonlLines(false);
      if (strict && headBuf.length > 1_048_576) throw chatFormatError("CHAT_FORMAT_JSON", "Wrapper metadata exceeds limit");
    }
    if (!cancelled && mode === "jsonl") flushJsonlLines(true);
    if (utf8Validator && !cancelled) {
      try { utf8Validator.decode(); }
      catch { throw chatFormatError("CHAT_FORMAT_INCOMPLETE", "Incomplete chat UTF-8"); }
    }
    throwIfStrictIncomplete(options, {
      cancelled,
      utf8Carry,
      mode,
      lineBuf,
      elDepth,
      el,
    });
    if (strict) {
      const after = fs.statSync(filePath);
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
        throw chatFormatError("FORGET_SOURCE_FILE_CHANGED", "Chat file changed while scanning");
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const out = { count: index, sawLeadingObject, bytesRead, cancelled };
  if (contentSha) out.contentSha256 = contentSha.digest("hex");
  out.fileSize = stat.size;
  out.fileMtimeMs = stat.mtimeMs;
  out.fileDev = stat.dev;
  out.fileIno = stat.ino;
  return out;
}

/**
 * Collect annotated messages for one event_date, streaming the chat file.
 * Autonomy-only assistant chatter without a user turn does not create a day.
 */
function collectDayMessages(userData, roleId, targetDate, { timeZone, shouldCancel, signal, maxBytes, blockedRefs, strict } = {}) {
  const file = chatLogPath(userData, roleId);
  const annotate = createAnnotator(roleId, timeZone, readStatusMap(userData, roleId), buildBlockedIdSet(blockedRefs));
  const day = [];
  let bytesTouched = 0;
  if (fs.existsSync(file)) bytesTouched = fs.statSync(file).size;

  const result = streamChatRows(
    file,
    (row, index) => {
      const ann = annotate(row, index);
      if (ann?.event_date === targetDate) day.push(ann);
    },
    { shouldCancel, signal, maxBytes, strict }
  );

  const hasUser = day.some((r) => r.role === "user");
  return {
    messages: hasUser ? day : [],
    source_version: hasUser ? sourceVersionOf(day) : null,
    bytesTouched: result.bytesRead || bytesTouched,
    skipped: !hasUser,
    cancelled: Boolean(result.cancelled),
    blockedFiltered: Boolean(blockedRefs && blockedRefs.length),
  };
}

/**
 * List closed dates (< today) with user participation.
 * Pass 1 keeps only date / hasUser metadata (not full dialogues).
 * dayOf(d) re-streams and collects only that target day.
 */
function listPendingUserDays(
  userData,
  roleId,
  { todayYmd, timeZone, firstEnableFrom, shouldCancel, signal, maxBytes, blockedRefs, archiveVersions, strict } = {}
) {
  const file = chatLogPath(userData, roleId);
  const annotate = createAnnotator(roleId, timeZone, readStatusMap(userData, roleId), buildBlockedIdSet(blockedRefs));
  const meta = new Map();
  let bytesTouched = 0;
  if (fs.existsSync(file)) bytesTouched = fs.statSync(file).size;

  const result = streamChatRows(
    file,
    (row, index) => {
      const ann = annotate(row, index);
      if (!ann?.event_date || !(ann.event_date < todayYmd)) return;
      if (firstEnableFrom && ann.event_date < firstEnableFrom) return;
      const date = ann.event_date;
      let day = meta.get(date);
      if (!day) {
        day = { hasUser: false, digest: archiveVersions?.[date] ? crypto.createHash("sha256") : null, started: false };
        meta.set(date, day);
      }
      if (ann.role === "user") day.hasUser = true;
      // Check archived versions in this same stream without retaining whole days.
      if (day.digest) {
        if (day.started) day.digest.update("\0");
        day.digest.update(sourceVersionPart(ann));
        day.started = true;
      }
    },
    { shouldCancel, signal, maxBytes, strict }
  );

  const dates = [...meta.keys()]
    .filter(date => {
      const day = meta.get(date);
      return day.hasUser && (!day.digest || `src_${day.digest.digest("hex").slice(0, 24)}` !== archiveVersions[date]);
    })
    .sort();

  return {
    dates,
    dayOf(d) {
      const m = meta.get(d);
      if (!m || !m.hasUser) return { messages: [], source_version: null };
      return collectDayMessages(userData, roleId, d, {
        timeZone,
        shouldCancel,
        signal,
        maxBytes,
        blockedRefs,
        strict,
      });
    },
    bytesTouched: result.bytesRead || bytesTouched,
    cancelled: Boolean(result.cancelled),
  };
}

module.exports = {
  messageIdOf,
  turnIdOf,
  eventDateOf,
  annotateMessages,
  sourceVersionOf,
  contentDigestOf,
  normalizeBlockedRef,
  normalizeBlockedRefs,
  buildBlockedIdSet,
  isSourceRefBlocked,
  filterMessagesExcludingBlocked,
  groupByEventDate,
  pendingArchiveDates,
  stableHash,
  chatLogPath,
  streamChatRows,
  collectDayMessages,
  listPendingUserDays,
  READ_CHUNK,
  incompleteUtf8Tail,
};
