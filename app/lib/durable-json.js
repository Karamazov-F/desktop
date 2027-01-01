/**
 * 聊天记录和记忆共用：损坏文件改名备份、整文件原子替换。
 * 设置文件也走这里：坏文件用 quarantine 改名备份，写入用 writeAtomic。
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { t } = require("./i18n");

const BACKUP_LIMIT = 10000;
const LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_WAITS_MS = [20, 40, 80];
const heldWrites = new Set();
let currentTime = () => new Date();

function defaultRetryWait(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

let retryWait = defaultRetryWait;
let renameFile = (from, to) => fs.renameSync(from, to);

function setRename(fn) {
  renameFile = typeof fn === "function" ? fn : (from, to) => fs.renameSync(from, to);
}

function setRetryWait(fn) {
  retryWait = typeof fn === "function" ? fn : defaultRetryWait;
}

function holdKey(file) {
  return path.resolve(file);
}

function isWriteHeld(file) {
  return heldWrites.has(holdKey(file));
}

function holdWrites(file) {
  heldWrites.add(holdKey(file));
}

function releaseWriteHold(file) {
  heldWrites.delete(holdKey(file));
}

function resetWriteHolds() {
  heldWrites.clear();
}

function isLockError(err) {
  return Boolean(err && LOCK_CODES.has(err.code));
}

function setClock(fn) {
  currentTime = typeof fn === "function" ? fn : () => new Date();
}

function corruptStamp(date) {
  const d = date instanceof Date ? date : new Date();
  const pad = (n, width = 2) => String(n).padStart(width, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}`
  );
}

function backupPath(file, dir = path.dirname(file)) {
  const base = path.basename(file);
  const stamp = corruptStamp(currentTime());
  let dest = path.join(dir, `${base}.corrupt-${stamp}`);
  let n = 2;
  while (fs.existsSync(dest)) {
    dest = path.join(dir, `${base}.corrupt-${stamp}-${n}`);
    n += 1;
    if (n > BACKUP_LIMIT) {
      const err = new Error(t("errors.data.too_many_backups"));
      err.code = "CORRUPT_BACKUP_LIMIT";
      throw err;
    }
  }
  return dest;
}

function quarantine(file, backupDir) {
  // 只把原文件改名备份，不读内容，也不写新文件。
  // EPERM / EBUSY / EACCES 时同步重试：间隔 20、40、80ms，连同第一次最多改名 4 次。
  // 成功则去掉本次不可写标记，并返回备份路径。
  // 不是占用类的错误（例如 CORRUPT_BACKUP_LIMIT）不重试，标成本次不可写后立刻抛出。
  // 占用类错误在重试仍失败时标成本次不可写，并抛出最后一次占用错误（没有返回值）。
  // 已标记的文件若再次调用，仍会整段重试。不能再阻塞的调用方必须先用 isWriteHeld 跳过。
  // 抛出的错误由调用方处理。标记只在本进程，重启后消失。
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt += 1) {
    try {
      const dest = backupPath(file, backupDir);
      renameFile(file, dest);
      heldWrites.delete(holdKey(file));
      return dest;
    } catch (err) {
      if (!isLockError(err)) {
        holdWrites(file);
        throw err;
      }
      lastErr = err;
      if (attempt < RETRY_WAITS_MS.length) retryWait(RETRY_WAITS_MS[attempt]);
    }
  }
  holdWrites(file);
  throw lastErr;
}

function readDecoded(file, maxBytes) {
  let bytes;
  if (maxBytes === undefined) bytes = fs.readFileSync(file);
  else {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      if (size > maxBytes) throw Object.assign(new Error("Data file exceeds the read limit"), { code: "FILE_TOO_LARGE" });
      bytes = fs.readFileSync(fd);
      if (bytes.length > maxBytes) throw Object.assign(new Error("Data file exceeds the read limit"), { code: "FILE_TOO_LARGE" });
    } finally { fs.closeSync(fd); }
  }
  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false };
  }
}

function statStamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function fileStamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return statStamp(stat);
  } catch (error) { if (error.code === "ENOENT") return "missing"; throw error; }
}

// Keep offsets in bytes: a torn UTF-8 character must not replace valid text.
function scanJsonl(file, onRow, { validate = () => true, requireNewline = false, onInvalid } = {}) {
  if (!fs.existsSync(file)) return { bytes: 0, validBytes: 0 };
  const fd = fs.openSync(file, "r");
  let offset = 0, pending = Buffer.alloc(0), start = 0, validBytes = 0, badTail = false;
  try {
    const bytes = fs.fstatSync(fd).size;
    const consume = (line, end) => {
      let row;
      let invalid = false;
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(line);
        if (text.trim()) { row = JSON.parse(text); invalid = !validate(row); }
      } catch { invalid = true; }
      if (invalid) {
        badTail = true;
        if (!onInvalid) return false;
        onInvalid(line, row);
      } else {
        if (row !== undefined) onRow(row, { start, end }, line);
        if (!badTail) validBytes = end;
      }
      start = end;
      return true;
    };
    while (offset < bytes) {
      const chunk = Buffer.alloc(Math.min(65536, bytes - offset));
      const n = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (!n) throw new Error(t("errors.data.read_incomplete"));
      offset += n; pending = Buffer.concat([pending, chunk.subarray(0, n)]);
      let nl;
      while ((nl = pending.indexOf(0x0a)) !== -1) {
        const end = offset - pending.length + nl + 1;
        if (!consume(pending.subarray(0, nl + 1), end)) return { bytes, validBytes, badTail: true };
        pending = pending.subarray(nl + 1);
      }
    }
    if (pending.length && (requireNewline || !consume(pending, bytes))) return { bytes, validBytes, badTail: true };
    return { bytes, validBytes, ...(badTail && { badTail }), ...(pending.length && { unterminated: true }) };
  } finally { fs.closeSync(fd); }
}

// The only file truncated is a new temporary file. The complete damaged source
// stays in quarantine even when restoring the valid prefix fails.
function recoverPrefix(file, validBytes) {
  if (isWriteHeld(file)) throw Object.assign(new Error(t("errors.data.restore_pending")), { code: "WRITE_HELD" });
  if (!Number.isSafeInteger(validBytes) || validBytes < 0 || validBytes > fs.statSync(file).size) throw new Error(t("errors.data.restore_range"));
  const backup = quarantine(file);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    const source = fs.openSync(backup, "r");
    try {
      const dest = fs.openSync(tmp, "wx");
      try {
        const chunk = Buffer.alloc(65536);
        for (let offset = 0; offset < validBytes;) {
          const n = fs.readSync(source, chunk, 0, Math.min(chunk.length, validBytes - offset), offset);
          if (!n) throw new Error(t("errors.data.restore_read_incomplete"));
          for (let written = 0; written < n;) written += fs.writeSync(dest, chunk, written, n - written);
          offset += n;
        }
        fs.fsyncSync(dest);
      } finally { fs.closeSync(dest); }
    } finally { fs.closeSync(source); }
    fs.renameSync(tmp, file);
    return backup;
  } catch (error) {
    holdWrites(file);
    // Preserve a readable original as well as the backup if the replacement failed.
    try { fs.copyFileSync(backup, file, fs.constants.COPYFILE_EXCL); } catch { /* backup remains intact */ }
    error.backup = backup;
    throw error;
  } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* original error wins */ } }
}

let trackTemporary;

function withAtomicTemporaryTracking(track, run) {
  const previous = trackTemporary;
  trackTemporary = track;
  try { return run(); }
  finally { trackTemporary = previous; }
}

function writeAtomicWith(file, write) {
  if (isWriteHeld(file)) {
    const err = new Error(t("errors.data.backup_pending"));
    err.code = "WRITE_HELD";
    throw err;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const descriptor = fs.openSync(tmp, "wx");
  let renamed = false;
  let releaseTemporary;
  try {
    try {
      releaseTemporary = trackTemporary?.(tmp);
      write(descriptor);
    } finally { fs.closeSync(descriptor); }
    fs.renameSync(tmp, file);
    renamed = true;
    releaseTemporary?.();
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
        releaseTemporary?.();
      } catch {
        /* 保留原先的写入错误 */
      }
    }
  }
}

function writeAtomic(file, text, { sync = false } = {}) {
  writeAtomicWith(file, descriptor => {
    fs.writeFileSync(descriptor, text, "utf8");
    if (sync) fs.fsyncSync(descriptor);
  });
}

function withAtomicTemporaryDirectory(prefix, run) {
  const directory = fs.mkdtempSync(prefix);
  const clean = () => fs.rmSync(directory, { recursive: true, force: true });
  const releaseTemporary = trackTemporary?.(directory, clean);
  let completed = false;
  try {
    const result = run(directory);
    completed = true;
    return result;
  } finally {
    try {
      clean();
      releaseTemporary?.();
    } catch (error) {
      if (completed) throw error;
    }
  }
}

module.exports = {
  BACKUP_LIMIT,
  RETRY_WAITS_MS,
  setClock,
  setRetryWait,
  setRename,
  isWriteHeld,
  releaseWriteHold,
  resetWriteHolds,
  corruptStamp,
  backupPath,
  quarantine,
  readDecoded,
  fileStamp,
  scanJsonl,
  recoverPrefix,
  writeAtomic,
  writeAtomicWith,
  withAtomicTemporaryDirectory,
  withAtomicTemporaryTracking,
};
