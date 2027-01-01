"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { quarantine, writeAtomic } = require("./durable-json");
const { atomicTempTarget, runMemoryTransaction } = require("./memory-transaction");
const { isFormalMemoryData, HISTORY_SEQUENCE_FILES } = require("./memory-data-files");

const MEMORY_PREFIX = "/memories";
// Segment, path, profile and viewChars limits count Unicode code points.
const LIMITS = Object.freeze({
  segmentChars: 64,
  pathChars: 160,
  pathDepth: 3,
  fileBytes: 16 * 1024,
  fileCount: 200,
  totalBytes: 2 * 1024 * 1024,
  profileChars: 1500,
  lineChars: 240, // UTF-16 code units, matching rememberFact.
  viewChars: 16000,
  historyCount: 200,
});
const HISTORY_VERSION = 1;
const MAX_HISTORY_BYTES = LIMITS.totalBytes * 6 + 2048;
const SEARCH_QUERY_CHARS = 40;
const SEARCH_RESULT_LINES = 50;
const NEWLINE = /\r\n|\r|\n/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i;
const HISTORY_NAME = /^(\d{6,})\.json$/;
const QUARANTINED_HISTORY_NAME = /^(\d{6,})\.json\.corrupt-\d{8}T\d{9}(?:-\d+)?$/;
const TEXT_READ_ERRORS = new Set(["FILE_TOO_LARGE", "INVALID_TEXT", "LINE_TOO_LONG", "PROFILE_TOO_LONG"]);
const COMMANDS = new Set(["view", "create", "str_replace", "insert", "delete", "rename", "search"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class StoreError extends Error {
  constructor(code, details) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

function fail(code, details) {
  throw new StoreError(code, details);
}

function validSegment(segment) {
  return segment.length > 0 && [...segment].length <= LIMITS.segmentChars &&
    !segment.startsWith(".") && !/[. ]$/.test(segment) &&
    !/[\\%:<>"|?*\p{Cc}\p{Surrogate}]/u.test(segment) &&
    !DEVICE_NAME.test(segment.split(".", 1)[0].trimEnd());
}

function parsePath(value) {
  if (value === MEMORY_PREFIX) return [];
  if (typeof value !== "string" || !value.startsWith(`${MEMORY_PREFIX}/`) ||
      value.length > LIMITS.pathChars * 2 ||
      [...value].length > LIMITS.pathChars) fail("INVALID_PATH");
  const segments = value.slice(MEMORY_PREFIX.length + 1).split("/");
  if (segments.length > LIMITS.pathDepth || !segments.every(validSegment)) fail("INVALID_PATH");
  if (segments.slice(0, -1).some((segment) => segment.includes("."))) fail("INVALID_PATH");
  const last = segments.at(-1);
  if ((last.includes(".") || segments.length === LIMITS.pathDepth) && !isTextName(last)) {
    fail("INVALID_EXTENSION");
  }
  return segments;
}

function isTextName(name) {
  return /\.(?:md|txt)$/i.test(name);
}

function virtualPath(segments) {
  return [MEMORY_PREFIX, ...segments].join("/");
}

function lstat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function pathKey(file) {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

// Check existing components before traversing them. Reject aliases and keep the
// disk spelling of existing components and the requested spelling of the missing suffix.
function locate(root, area, segments = [], { inspectLeafLink = false } = {}) {
  const base = path.join(root, area);
  const requested = [area, ...segments];
  let existing = root;
  let stat = lstat(root);
  if (!stat?.isDirectory()) fail("INVALID_ROOT");
  let matched = 0;
  for (; matched < requested.length; matched++) {
    if (!stat.isDirectory()) fail("NOT_DIRECTORY");
    const next = path.join(existing, requested[matched]);
    stat = lstat(next);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      if (inspectLeafLink && matched === requested.length - 1) break;
      fail("UNSAFE_PATH");
    }
    existing = next;
  }
  const real = fs.realpathSync.native(existing);
  const realKey = pathKey(real);
  const boundary = pathKey(existing === root ? root : base);
  if (realKey !== boundary && (existing === root || !realKey.startsWith(boundary + path.sep))) {
    fail("UNSAFE_PATH");
  }
  if (segments.length === 0 && stat && !stat.isDirectory()) fail("NOT_DIRECTORY");
  const file = path.join(real, ...requested.slice(matched));
  if (pathKey(file) !== pathKey(path.join(root, ...requested))) fail("UNSAFE_PATH");
  return { file, stat, segments: path.relative(root, file).split(path.sep).slice(1) };
}

function* entries(root, parent, levels) {
  const dir = locate(root, "files", parent);
  if (!dir.stat || levels === 0) return;
  for (const name of fs.readdirSync(dir.file, { withFileTypes: true }).filter(isFormalMemoryData).map(entry => entry.name).sort()) {
    const segments = [...parent, name];
    const relative = virtualPath(segments);
    if (!validSegment(name) || [...relative].length > LIMITS.pathChars) continue;
    let info;
    try {
      info = locate(root, "files", segments);
    } catch (error) {
      if (error instanceof StoreError && error.code === "UNSAFE_PATH") continue;
      throw error;
    }
    const isFile = isTextName(name) && info.stat?.isFile();
    const isDirectory = !name.includes(".") && segments.length < LIMITS.pathDepth && info.stat?.isDirectory();
    if (isFile || isDirectory) {
      yield { path: relative, type: isFile ? "file" : "directory", size: info.stat.size };
    }
    if (isDirectory) yield* entries(root, segments, levels - 1);
  }
}

function splitLines(text) {
  if (text === "") return [];
  const lines = text.split(NEWLINE);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function checkText(text, segments) {
  if (typeof text !== "string") fail("INVALID_TEXT");
  const bytes = Buffer.byteLength(text);
  if (bytes > LIMITS.fileBytes) fail("FILE_TOO_LARGE");
  if (/[\0\p{Surrogate}]/u.test(text)) fail("INVALID_TEXT");
  if (segments.length === 1 && segments[0].toLowerCase() === "profile.md" &&
      [...text].length > LIMITS.profileChars) fail("PROFILE_TOO_LONG");
  if (splitLines(text).some((line) => line.length > LIMITS.lineChars)) fail("LINE_TOO_LONG");
  return bytes;
}

function readText({ file, stat, segments }) {
  if (!stat) fail("NOT_FOUND");
  if (!stat.isFile()) fail("NOT_FILE");
  if (stat.size > LIMITS.fileBytes) fail("FILE_TOO_LARGE");
  const raw = fs.readFileSync(file);
  let text;
  try {
    text = utf8.decode(raw);
  } catch {
    fail("INVALID_TEXT");
  }
  checkText(text, segments);
  return text;
}

function readTextOrSkip(info) {
  try {
    return readText(info);
  } catch (error) {
    if (error instanceof StoreError && TEXT_READ_ERRORS.has(error.code)) return null;
    throw error;
  }
}

function numberedLines(lines, start, end) {
  return lines.slice(start - 1, end).map((line, index) =>
    `${String(start + index).padStart(6)}\t${line}`).join("\n");
}

function view(root, info, range) {
  const { segments } = info;
  if (!info.stat && segments.length > 0) fail("NOT_FOUND");
  if (!info.stat || info.stat.isDirectory()) {
    if (segments.length && segments.at(-1).includes(".")) fail("NOT_FILE");
    if (range !== undefined) fail("INVALID_RANGE");
    const listing = [];
    let chars = 0;
    for (const entry of entries(root, segments, 2)) {
      chars += String(entry.size).length + [...entry.path].length + 2;
      if (chars > LIMITS.viewChars) return { type: "directory", entries: listing, truncated: true };
      listing.push(entry);
    }
    return { type: "directory", entries: listing, truncated: false };
  }
  if (!isTextName(segments.at(-1))) fail("INVALID_EXTENSION");
  const lines = splitLines(readText(info));
  let start = 1;
  let end = lines.length;
  if (range !== undefined) {
    if (!Array.isArray(range) || range.length !== 2 || !Number.isInteger(range[0]) ||
        !Number.isInteger(range[1])) fail("INVALID_RANGE");
    start = range[0];
    end = range[1] === -1 ? lines.length : range[1];
    if (start < 1 || end < start || end > lines.length) fail("INVALID_RANGE");
  }
  const chars = [...numberedLines(lines, start, end)];
  return { type: "file", text: chars.slice(0, LIMITS.viewChars).join(""), truncated: chars.length > LIMITS.viewChars };
}

function search(root, info, query, maxChars = SEARCH_QUERY_CHARS, lineText = line => line) {
  if (typeof query !== "string" || query.length > maxChars * 2 ||
      [...query].length > maxChars || !query.trim()) fail("INVALID_QUERY");
  const needle = query.trim().toLowerCase();
  const { segments, stat } = info;
  if (!stat && segments.length) fail("NOT_FOUND");
  if (stat?.isDirectory() && isTextName(segments.at(-1))) fail("NOT_FILE");
  if (stat && !stat.isDirectory() && !isTextName(segments.at(-1))) fail("INVALID_EXTENSION");
  const matches = [];
  let total = 0;
  let skippedFiles = 0;
  function collect(filePath, text) {
    splitLines(text).forEach((line, index) => {
      if (!lineText(line).toLowerCase().includes(needle)) return;
      total++;
      if (matches.length < SEARCH_RESULT_LINES) matches.push(`${filePath}:${index + 1}: ${line}`);
    });
  }
  if (stat && !stat.isDirectory()) {
    collect(virtualPath(segments), readText(info));
  } else {
    for (const entry of entries(root, segments, LIMITS.pathDepth - segments.length)) {
      if (entry.type !== "file") continue;
      const text = readTextOrSkip(locate(root, "files", parsePath(entry.path)));
      if (text === null) skippedFiles++;
      else collect(entry.path, text);
    }
  }
  return {
    type: "search", text: matches.join("\n"), total, truncated: total > matches.length,
    ...(skippedFiles ? { skippedFiles } : {}),
  };
}

function findMatch(text, oldText) {
  const first = text.indexOf(oldText);
  if (first === -1) fail("NO_MATCH");
  // Advance by one code unit so overlapping occurrences count as multiple matches.
  let next = text.indexOf(oldText, first + 1);
  if (next === -1) return first;

  const starts = [0, ...Array.from(text.matchAll(/\r\n|\r|\n/g), (match) => match.index + match[0].length)];
  const lines = [];
  let line = 1;
  for (let offset = first; offset !== -1; offset = next) {
    while (starts[line] <= offset) line++;
    lines.push(line);
    next = text.indexOf(oldText, offset + 1);
  }
  fail("MULTIPLE_MATCHES", { lines });
}

function checkCapacity(root, bytes, previous, addedFiles) {
  let count = 0;
  let total = bytes - previous;
  for (const entry of entries(root, [], LIMITS.pathDepth)) {
    if (entry.type !== "file") continue;
    count++;
    total += entry.size;
  }
  if (addedFiles && count + addedFiles > LIMITS.fileCount) fail("TOO_MANY_FILES");
  if (total > LIMITS.totalBytes) fail("STORE_TOO_LARGE");
}

function isHistoryRecord(record, seq) {
  return record?.version === HISTORY_VERSION && record.seq === seq &&
    typeof record.at === "string" && Number.isFinite(Date.parse(record.at)) &&
    typeof record.command === "string" && typeof record.path === "string" &&
    (record.before === null || typeof record.before === "string") &&
    (record.afterSha256 === null ||
      (typeof record.afterSha256 === "string" && /^[a-f0-9]{64}$/.test(record.afterSha256))) &&
    (record.renamedFrom === null || typeof record.renamedFrom === "string");
}

function readHistoryRecord({ file, stat }) {
  if (!stat?.isFile() || stat.size > MAX_HISTORY_BYTES) return undefined;
  const raw = fs.readFileSync(file);
  try {
    return JSON.parse(utf8.decode(raw));
  } catch {
    return undefined;
  }
}

function historyState(root, quarantined, historyId) {
  const dir = locate(root, "history");
  if (!dir.stat) return { seq: 1, records: [] };
  const records = [];
  let maxSeq = 0;
  let selected;
  for (const name of HISTORY_SEQUENCE_FILES) {
    const marker = locate(root, "history", [name]);
    if (!marker.stat) continue;
    const value = marker.stat.isFile() && marker.stat.size <= 16 ? fs.readFileSync(marker.file, "utf8") : "";
    const seq = Number(value);
    if (/^\d+$/.test(value) && Number.isSafeInteger(seq) && seq < Number.MAX_SAFE_INTEGER) {
      maxSeq = Math.max(maxSeq, seq);
    } else {
      if (quarantined) quarantined.push(path.basename(quarantine(marker.file)));
      else fail("HISTORY_SEQUENCE");
    }
  }
  for (const name of fs.readdirSync(dir.file)) {
    const match = HISTORY_NAME.exec(name);
    const reserved = match ?? QUARANTINED_HISTORY_NAME.exec(name);
    if (!reserved) continue;
    const seq = Number(reserved[1]);
    if (!Number.isSafeInteger(seq) || seq >= Number.MAX_SAFE_INTEGER) fail("HISTORY_SEQUENCE");
    maxSeq = Math.max(maxSeq, seq);
    if (!match) continue;
    // Inspect links at the leaf to quarantine the entry without following it.
    const info = locate(root, "history", [name], { inspectLeafLink: true });
    if (!info.stat) continue;
    const record = readHistoryRecord(info);
    if (record?.version > HISTORY_VERSION) fail("HISTORY_VERSION");
    if (isHistoryRecord(record, seq)) {
      records.push({ seq, name });
      if (seq === historyId) selected = record;
    } else {
      if (quarantined) quarantined.push(path.basename(quarantine(info.file)));
    }
  }
  records.sort((left, right) => left.seq - right.seq);
  return { seq: maxSeq + 1, records, selected };
}

function reserveQuarantinedHistory(origin, destination) {
  const dir = locate(origin, "history");
  if (!dir.stat || !fs.readdirSync(dir.file).some(name => QUARANTINED_HISTORY_NAME.test(name))) return;
  const { seq } = historyState(origin);
  for (const name of HISTORY_SEQUENCE_FILES) {
    writeAtomic(locate(destination, "history", [name]).file, String(seq - 1));
  }
}

function currentLines(root) {
  const lines = new Set();
  for (const entry of entries(root, [], LIMITS.pathDepth)) {
    if (entry.type !== "file") continue;
    const text = readTextOrSkip(locate(root, "files", parsePath(entry.path)));
    if (text !== null) for (const line of splitLines(text)) lines.add(line);
  }
  return lines;
}

function trimHistory(root, records, highestAssigned, tx) {
  let remaining = records.length - LIMITS.historyCount;
  if (remaining <= 0) return undefined;
  let lines;
  try {
    for (const { name, seq } of records) {
      const info = locate(root, "history", [name]);
      const record = readHistoryRecord(info);
      if (!isHistoryRecord(record, seq)) continue;
      if (record.legacyUndo?.length) continue;
      if (record.before !== null || record.related?.length) {
        lines ??= currentLines(root);
        if ([record, ...(record.related || [])].some(item => item.before !== null &&
            splitLines(item.before).some(line => line !== "" && !lines.has(line)))) continue;
      }
      // Keep the last assigned ID reserved even if this is the only discardable record.
      if (seq === records.at(-1).seq) {
        for (const name of HISTORY_SEQUENCE_FILES) {
          const file = locate(root, "history", [name]).file;
          if (tx) tx.write(file, String(highestAssigned));
          else writeAtomic(file, String(highestAssigned));
        }
      }
      if (tx) tx.write(info.file, null);
      else fs.unlinkSync(info.file);
      if (--remaining === 0) break;
    }
  } catch {
    return "HISTORY_TRIM_FAILED";
  }
}

function commit(root, prepare, historyId, resumeCreates = false) {
  const quarantined = [];
  const historyIds = [];
  try {
    const { seq: nextSeq, records, selected } = historyState(root, quarantined, historyId);
    // Only the last record can be an interrupted create. The import owns the role
    // until its pending manifest is cleared.
    const last = resumeCreates ? records.at(-1) : undefined;
    const pending = last && readHistoryRecord(locate(root, "history", [last.name]));
    let seq = nextSeq;
    const prepared = prepare(selected);
    const batchId = prepared.length > 1 ? seq : undefined;
    for (const { apply, ...fields } of prepared) {
      if (pending?.command === "create" && pending.path === fields.path &&
          pending.afterSha256 === fields.afterSha256 && pending.before === null && pending.renamedFrom === null) {
        apply();
        historyIds.push(last.seq);
        continue;
      }
      if (seq >= Number.MAX_SAFE_INTEGER) fail("HISTORY_SEQUENCE");
      const name = String(seq).padStart(6, "0") + ".json";
      const history = locate(root, "history", [name]);
      if (history.stat) fail("WRITE_CONFLICT");
      const record = { version: HISTORY_VERSION, seq, at: new Date().toISOString(), ...fields,
        ...(batchId !== undefined ? { batchId } : {}) };
      writeAtomic(history.file, JSON.stringify(record));
      try {
        apply();
      } catch (error) {
        try {
          fs.unlinkSync(locate(root, "history", [name]).file);
        } catch {
          // Preserve the write error. The backup still identifies the planned version.
        }
        throw error;
      }
      records.push({ seq, name });
      historyIds.push(seq++);
    }
    const historyWarning = trimHistory(root, records, seq - 1);
    return {
      historyIds,
      ...(quarantined.length ? { quarantined } : {}),
      ...(historyWarning ? { historyWarning } : {}),
    };
  } catch (error) {
    if (quarantined.length) error.quarantined = quarantined;
    if (historyIds.length) error.historyIds = historyIds;
    throw error;
  }
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// For directories, an empty string represents an empty directory and null means absent.
function edit(root, info, command, before, after, writeFile) {
  const directory = !isTextName(info.segments.at(-1));
  return {
    command,
    path: virtualPath(info.segments),
    before,
    afterSha256: after === null ? null : sha256(after),
    renamedFrom: null,
    stage(tx) {
      if (directory) {
        if (after !== null) tx.trackDirectory(info.file);
        tx.effect(() => this.apply(), () => {
          if (before !== null && !fs.existsSync(info.file)) fs.mkdirSync(info.file);
        });
        return;
      }
      const bytes = tx.read(info.file);
      if ((bytes === null ? null : utf8.decode(bytes)) !== before) fail("WRITE_CONFLICT");
      tx.write(info.file, after);
    },
    apply() {
      const target = locate(root, "files", info.segments);
      if (target.file !== info.file) fail("WRITE_CONFLICT");
      if (before === null) {
        if (target.stat) fail("WRITE_CONFLICT");
      } else if (directory) {
        if (!target.stat?.isDirectory() || fs.readdirSync(target.file, { withFileTypes: true }).some(isFormalMemoryData)) fail("WRITE_CONFLICT");
      } else if (!target.stat?.isFile() || readText(target) !== before) {
        fail("WRITE_CONFLICT");
      }
      if (directory) {
        if (after === null) fs.rmdirSync(target.file);
        else fs.mkdirSync(target.file, { recursive: true });
      } else {
        const apply = () => {
          if (after === null) fs.unlinkSync(target.file);
          else writeAtomic(target.file, after);
        };
        if (writeFile) writeFile({ before, after }, apply);
        else apply();
      }
    },
  };
}

function create(root, info, text, writeFile) {
  if (info.stat) fail("ALREADY_EXISTS");
  const bytes = checkText(text, info.segments);
  checkCapacity(root, bytes, 0, 1);
  return commit(root, () => [edit(root, info, "create", null, text, writeFile)]);
}

function replace(root, info, oldText, newText = "", writeFile) {
  if (typeof oldText !== "string" || oldText === "" || typeof newText !== "string") fail("INVALID_TEXT");
  const before = readText(info);
  const index = findMatch(before, oldText);
  const after = before.slice(0, index) + newText + before.slice(index + oldText.length);
  const bytes = checkText(after, info.segments);
  checkCapacity(root, bytes, info.stat.size, 0);
  const line = before.slice(0, index).split(NEWLINE).length;
  const end = line + newText.split(NEWLINE).length - 1;
  const snippet = numberedLines(splitLines(after), Math.max(1, line - 4), end + 4);
  return { snippet, ...commit(root, () => [edit(root, info, "str_replace", before, after, writeFile)]) };
}

function notFound(requestedPath) {
  fail("NOT_FOUND", { message: `Error: The path ${requestedPath} does not exist` });
}

function insert(root, info, args, writeFile) {
  if (!info.stat?.isFile()) notFound(args.path);
  if (!isTextName(info.segments.at(-1))) fail("INVALID_EXTENSION");
  if (typeof args.insert_text !== "string") fail("INVALID_TEXT");
  const before = readText(info);
  const { insert_line: line, insert_text: text } = args;
  const count = splitLines(before).length;
  if (!Number.isInteger(line) || line < 0 || line > count) {
    fail("INVALID_INSERT_LINE", {
      lines: count,
      message: `Error: Invalid \`insert_line\` parameter: ${line}. ` +
        `It should be within the range of lines of the file: [0, ${count}]`,
    });
  }
  const breaks = Array.from(before.matchAll(/\r\n|\r|\n/g));
  const newline = breaks[0]?.[0] ?? "\n";
  const precedingBreak = breaks[line - 1];
  const offset = line === 0 ? 0 : precedingBreak ? precedingBreak.index + precedingBreak[0].length : before.length;
  const separator = line > 0 && !precedingBreak ? newline : "";
  let end = text.length;
  while (text[end - 1] === "\r" || text[end - 1] === "\n") end--;
  const after = before.slice(0, offset) + separator + text.slice(0, end) + newline + before.slice(offset);
  const bytes = checkText(after, info.segments);
  checkCapacity(root, bytes, info.stat.size, 0);
  return {
    message: `The file ${args.path} has been edited.`,
    ...commit(root, () => [edit(root, info, "insert", before, after, writeFile)]),
  };
}

function protectLocation(segments, command) {
  const target = segments.length === 0 ? "the /memories directory itself" :
    segments.length === 1 && segments[0].toLowerCase() === "profile.md" ? "profile.md" : null;
  if (target) fail("PROTECTED_PATH", { message: `Error: Cannot ${command} ${target}` });
}

// Validate every formal child, including unsupported files omitted by listings.
function* mutationTree(root, info, destination = info.segments, relative = []) {
  parsePath(virtualPath(destination));
  const directory = !isTextName(info.segments.at(-1));
  if (directory !== !isTextName(destination.at(-1))) fail("INVALID_EXTENSION");
  if (!directory) {
    yield { info, relative, text: readText(info) };
    return;
  }
  if (!info.stat?.isDirectory()) fail("NOT_DIRECTORY");
  for (const name of fs.readdirSync(info.file, { withFileTypes: true }).filter(isFormalMemoryData).map(entry => entry.name).sort()) {
    const childPath = virtualPath([...info.segments, name]);
    let segments;
    try {
      segments = parsePath(childPath);
    } catch (error) {
      if (error instanceof StoreError && !error.details?.blockingPath) {
        fail(error.code, { ...(error.details || {}), blockingPath: childPath,
          message: `Error: Directory contains unsupported item ${childPath}` });
      }
      throw error;
    }
    yield* mutationTree(root, locate(root, "files", segments), [...destination, name], [...relative, name]);
  }
  yield { info, relative, text: "" };
}

function remove(root, info, requestedPath, writeFile) {
  protectLocation(info.segments, "delete");
  if (!info.stat) notFound(requestedPath);
  const tree = Array.from(mutationTree(root, info));
  const temps = tree.filter(entry => entry.info.stat.isDirectory()).flatMap(({ info: directory }) =>
    fs.readdirSync(directory.file, { withFileTypes: true }).filter(entry => !isFormalMemoryData(entry)).map(entry => {
      const target = atomicTempTarget(entry);
      if (!target || !validSegment(target) || !isTextName(target)) {
        const blockingPath = virtualPath([...directory.segments, entry.name]);
        fail("WRITE_CONFLICT", { blockingPath, message: `Error: Directory contains unsupported item ${blockingPath}` });
      }
      return path.join(directory.file, entry.name);
    }));
  // Complete residue cleanup before the first history record or fact changes.
  for (const file of temps) fs.unlinkSync(file);
  const changes = tree.map(entry => edit(root, entry.info, "delete", entry.text, null, writeFile));
  return { message: `Successfully deleted ${requestedPath}`, ...commit(root, () => changes) };
}

function moveHash(root, source, destination) {
  const hash = createHash("sha256");
  for (const { relative, text } of mutationTree(root, source, destination.segments)) {
    if (source.stat.isFile()) return sha256(text);
    hash.update(JSON.stringify([relative, text]) + "\n", "utf8");
  }
  return hash.digest("hex");
}

function move(root, source, destination, command, hash) {
  return {
    command,
    path: virtualPath(destination.segments),
    before: null,
    afterSha256: hash,
    renamedFrom: virtualPath(source.segments),
    stage(tx) {
      tx.trackDirectory(path.dirname(destination.file));
      tx.effect(() => {
        this.apply();
        if (moveHash(root, locate(root, "files", destination.segments), source) !== hash) fail("WRITE_CONFLICT");
      }, () => {
        if (!lstat(source.file) && lstat(destination.file)) fs.renameSync(destination.file, source.file);
      });
    },
    apply() {
      const from = locate(root, "files", source.segments);
      if (from.file !== source.file || !from.stat || moveHash(root, from, destination) !== hash) {
        fail("WRITE_CONFLICT");
      }
      const to = locate(root, "files", destination.segments);
      if (to.file !== destination.file || to.stat) fail("WRITE_CONFLICT");
      fs.mkdirSync(path.dirname(to.file), { recursive: true });
      const checked = locate(root, "files", destination.segments);
      if (checked.file !== to.file || checked.stat) fail("WRITE_CONFLICT");
      fs.renameSync(from.file, checked.file);
    },
  };
}

function rename(root, source, destination, args) {
  protectLocation(source.segments, "rename");
  protectLocation(destination.segments, "rename");
  if (!source.stat) notFound(args.old_path);
  if (destination.stat) {
    fail("ALREADY_EXISTS", { message: `Error: The destination ${args.new_path} already exists` });
  }
  if (pathKey(destination.file).startsWith(pathKey(source.file) + path.sep)) fail("INVALID_PATH");
  checkCapacity(root, 0, 0, 0);
  const hash = moveHash(root, source, destination);
  return {
    path: virtualPath(destination.segments),
    message: `Successfully renamed ${args.old_path} to ${args.new_path}`,
    ...commit(root, () => [move(root, source, destination, "rename", hash)]),
  };
}

function undoConflict() {
  fail("UNDO_CONFLICT", { message: "Error: Undo the more recent changes first." });
}

function undoChange(root, record, writeFile) {
  if (!record) fail("HISTORY_NOT_FOUND");
  const { command, before, afterSha256, renamedFrom } = record;
  const segments = parsePath(record.path);
  if (!segments.length) fail("INVALID_PATH");
  const info = locate(root, "files", segments);
  switch (command) {
    case "create":
    case "str_replace":
    case "insert":
    case "delete":
    case "rename":
    case "undo":
      break;
    default:
      fail("INVALID_HISTORY_COMMAND");
  }

  if (command === "rename" || (command === "undo" && renamedFrom !== null)) {
    protectLocation(segments, "rename");
    const oldSegments = parsePath(renamedFrom);
    protectLocation(oldSegments, "rename");
    const old = locate(root, "files", oldSegments);
    if (!info.stat || old.stat || moveHash(root, info, old) !== afterSha256) undoConflict();
    checkCapacity(root, 0, 0, 0);
    const change = move(root, info, old, "undo", afterSha256);
    return writeFile ? { ...change, apply: () => writeFile({ path: null, before: null, after: null }, change.apply) } : change;
  }

  const directory = !isTextName(segments.at(-1));
  let current = null;
  if (command === "delete" || (command === "undo" && afterSha256 === null)) {
    if (info.stat || before === null) {
      if (directory && info.stat?.isDirectory()) {
        fail("UNDO_CONFLICT", { message: "Error: The directory already exists and cannot be restored again." });
      }
      undoConflict();
    }
  } else {
    if (directory) {
      if (!info.stat?.isDirectory() || fs.readdirSync(info.file).length) undoConflict();
      current = "";
    } else {
      if (!info.stat?.isFile()) undoConflict();
      current = readText(info);
    }
    if (sha256(current) !== afterSha256) undoConflict();
  }
  if (before !== null || directory) {
    const bytes = checkText(before ?? "", segments);
    checkCapacity(root, bytes, directory ? 0 : info.stat?.size ?? 0, !directory && !info.stat ? 1 : 0);
  }
  const change = edit(root, info, "undo", current, before);
  return writeFile ? { ...change, apply: () => writeFile({ path: directory ? null : change.path, before: current, after: before }, change.apply) } : change;
}

function errorResult(error) {
  const result = error instanceof StoreError ?
    { ok: false, code: error.code, ...error.details } :
    { ok: false, code: "IO_ERROR", cause: error.code };
  if (error.quarantined) result.quarantined = error.quarantined;
  if (error.historyIds) result.historyIds = error.historyIds;
  return result;
}

// roleRoot is the existing, caller-owned memory/<roleId> directory. One store may
// be reused within a turn. The agent adapter owns protocol errors and write quotas.
function createMemoryStore(roleRoot) {
  let root;
  function getRoot() {
    if (root === undefined) {
      if (typeof roleRoot !== "string" || roleRoot === "" || !lstat(roleRoot)?.isDirectory()) fail("INVALID_ROOT");
      root = fs.realpathSync.native(roleRoot);
    }
    return root;
  }

  function execute(args, { writeFile } = {}) {
    try {
      const command = args?.command;
      if (!COMMANDS.has(command)) fail("INVALID_COMMAND");
      const inputPath = command === "rename" ? args.old_path : args.path;
      const segments = command === "search" && inputPath === undefined ? [] : parsePath(inputPath);
      if ((command === "create" || command === "str_replace") &&
          (segments.length === 0 || !isTextName(segments.at(-1)))) fail("INVALID_EXTENSION");
      const destination = command === "rename" ? parsePath(args.new_path) : null;
      const root = getRoot();
      const info = locate(root, "files", segments);
      let data;
      switch (command) {
        case "view": data = view(root, info, args.view_range); break;
        case "create": data = create(root, info, args.file_text, writeFile); break;
        case "str_replace": data = replace(root, info, args.old_str, args.new_str, writeFile); break;
        case "insert": data = insert(root, info, args, writeFile); break;
        case "delete": data = remove(root, info, args.path, writeFile); break;
        case "rename": data = rename(root, info, locate(root, "files", destination), args); break;
        case "search": data = search(root, info, args.query); break;
      }
      return { ok: true, path: virtualPath(info.segments), ...data };
    } catch (error) {
      return errorResult(error);
    }
  }

  function undo(historyId, { writeFile } = {}) {
    try {
      if (!Number.isSafeInteger(historyId) || historyId < 1) fail("INVALID_HISTORY_ID");
      const root = getRoot();
      let change;
      const result = commit(root, (record) => {
        if (record?.related || record?.legacyUndo) fail("INVALID_HISTORY_COMMAND");
        try {
          change = undoChange(root, record, writeFile);
        } catch (error) {
          if (error instanceof StoreError &&
              (TEXT_READ_ERRORS.has(error.code) || error.code === "NOT_FILE" || error.code === "NOT_DIRECTORY")) {
            undoConflict();
          }
          throw error;
        }
        return [change];
      }, historyId);
      return { ok: true, path: change.path, ...result };
    } catch (error) {
      return errorResult(error);
    }
  }

  function stageHistory(tx, seq, changes, legacyUndo) {
    if (!changes.length) return;
    const root = getRoot();
    const file = locate(root, "history", [String(seq).padStart(6, "0") + ".json"]).file;
    if (tx.read(file) !== null) fail("WRITE_CONFLICT");
    const fields = changes.map(({ stage, apply, ...entry }) => entry);
    const [primary, ...related] = fields;
    const record = JSON.stringify({ version: HISTORY_VERSION, seq, at: new Date().toISOString(), ...primary,
      ...(related.length && { related }), ...(legacyUndo?.length && { legacyUndo }) });
    if (Buffer.byteLength(record) > MAX_HISTORY_BYTES) fail("HISTORY_TOO_LARGE");
    tx.write(file, record);
    for (const change of changes) change.stage(tx);
  }

  function stageCorrections(tx, entries, legacyUndo) {
    const root = getRoot();
    const changes = entries.map(({ path: filePath, before, after }) => {
      const info = locate(root, "files", parsePath(filePath));
      checkCapacity(root, checkText(after, info.segments), info.stat.size, 0);
      return edit(root, info, "str_replace", before, after);
    });
    stageHistory(tx, historyState(root, null).seq, changes, legacyUndo);
  }

  function stageUndo(tx, historyId, prepare) {
    const root = getRoot();
    const { selected, seq } = historyState(root, null, historyId);
    if (!selected) fail("HISTORY_NOT_FOUND");
    const items = [selected, ...(selected.related || [])].map(record => {
      let change;
      try {
        change = undoChange(root, record);
      } catch (error) {
        if (TEXT_READ_ERRORS.has(error.code) || error.code === "NOT_FILE" || error.code === "NOT_DIRECTORY") undoConflict();
        throw error;
      }
      const data = change.renamedFrom === null && isTextName(parsePath(change.path).at(-1))
        ? { path: change.path, before: change.before, after: record.before } : null;
      return { change, data };
    });
    const legacyUndo = prepare(items.flatMap(({ data }) => data ? [data] : []), selected.legacyUndo);
    stageHistory(tx, seq, items.map(({ change }) => change), legacyUndo);
  }

  function trimCommittedHistory() {
    try {
      const root = getRoot();
      const { records, seq } = historyState(root, null);
      runMemoryTransaction(tx => {
        if (trimHistory(root, records, seq - 1, tx)) fail("HISTORY_TRIM_FAILED");
      });
    } catch { }
  }

  // Internal helpers for the migration module. These are outside the tool command set.
  function* fileEntries({ strict = false, physical = false } = {}) {
    const root = getRoot();
    for (const entry of entries(root, [], LIMITS.pathDepth)) {
      if (entry.type !== "file") continue;
      const info = locate(root, "files", parsePath(entry.path));
      const text = strict ? readText(info) : readTextOrSkip(info);
      if (text !== null) yield { path: entry.path, text, mtime: info.stat.mtimeMs, ...(physical && { file: info.file }) };
    }
  }

  function* readFiles() {
    for (const entry of fileEntries()) yield entry.text;
  }

  function rewriteFile(filePath, before, after, { keepHistory = false } = {}) {
    const root = getRoot();
    const info = locate(root, "files", parsePath(filePath));
    const bytes = checkText(after, info.segments);
    const change = edit(root, info, "str_replace", before, after);
    if (keepHistory) {
      checkCapacity(root, bytes, info.stat.size, 0);
      return commit(root, () => [change]);
    }
    change.apply();
  }

  function* historyEntries({ strict = true } = {}) {
    const root = getRoot();
    const dir = locate(root, "history");
    if (!dir.stat) return;
    for (const name of fs.readdirSync(dir.file)) {
      const match = HISTORY_NAME.exec(name);
      if (!match) continue;
      const info = locate(root, "history", [name], { inspectLeafLink: !strict });
      const record = readHistoryRecord(info);
      if (!isHistoryRecord(record, Number(match[1]))) {
        if (strict) fail("INVALID_HISTORY");
        continue;
      }
      yield { file: info.file, record };
    }
  }

  function* temporaryEntries() {
    const root = getRoot();
    function* scan(area, parent) {
      const dir = locate(root, area, parent);
      if (!dir.stat) return;
      for (const entry of fs.readdirSync(dir.file, { withFileTypes: true })) {
        const { name } = entry;
        const target = atomicTempTarget(entry);
        const segments = [...parent, name];
        if (target && (area === "history" ? HISTORY_NAME.test(target) :
          validSegment(target) && isTextName(target) && [...virtualPath([...parent, target])].length <= LIMITS.pathChars)) {
          const info = locate(root, area, segments);
          if (info.stat?.isFile()) yield { file: info.file, area };
        } else if (area === "files" && segments.length < LIMITS.pathDepth && validSegment(name) && !name.includes(".")) {
          if (entry.isDirectory()) yield* scan(area, segments);
        }
      }
    }
    yield* scan("files", []);
    yield* scan("history", []);
  }

  function purgeHistory(reject, { verify = false } = {}) {
    for (const { file, record } of historyEntries()) {
      if (!reject(record)) continue;
      if (verify) fail("HISTORY_NOT_PURGED");
      fs.unlinkSync(file);
    }
  }

  function searchForForget(query) {
    const root = getRoot();
    return search(root, locate(root, "files"), query, 200, line => line.replace(/^(?:- | {2}\|(?:rn|n|r)? )/, ""));
  }

  function importFiles(files, beforeCommit) {
    let root;
    const changes = [];
    const resume = beforeCommit === undefined;
    try {
      root = getRoot();
      let totalBytes = 0;
      for (const [name, text] of files) {
        const segments = parsePath(virtualPath([name]));
        const info = locate(root, "files", segments);
        if (info.stat) {
          if (!resume || readText(info) !== text) fail("WRITE_CONFLICT");
          continue;
        }
        totalBytes += checkText(text, segments);
        changes.push(edit(root, info, "create", null, text));
      }
      if (changes.length === 0) return { ok: true, historyIds: [] };
      checkCapacity(root, totalBytes, 0, changes.length);
    } catch (error) {
      return errorResult(error);
    }
    beforeCommit?.();
    try {
      return { ok: true, ...commit(root, () => changes, undefined, resume) };
    } catch (error) {
      return errorResult(error);
    }
  }

  return { execute, undo, readFiles, fileEntries, rewriteFile, historyEntries, temporaryEntries, purgeHistory, searchForForget, importFiles,
    stageCorrections, stageUndo, trimCommittedHistory };
}

module.exports = { createMemoryStore, reserveQuarantinedHistory, HISTORY_VERSION, LIMITS };
