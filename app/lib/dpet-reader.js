const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { t } = require("./i18n");
const { resolveInside, assertPackLimits, PACK_MAX_FILES, PACK_MAX_COMPRESSION_RATIO } = require("./safe-path");

const { MAGIC, PAYLOAD_MAGIC, VERSION, deriveKey } = require("./dpet-format");
const MAX_ENTRIES = PACK_MAX_FILES;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = MAX_OUTPUT_BYTES;
const COMPLETE_MARKER = ".dpet-complete";

function need(buf, off, len) {
  if (!Number.isInteger(len) || len < 0 || off < 0 || off + len > buf.length) {
    throw new Error(t("pack.import.unusable"));
  }
}

function decodePayload(buf) {
  if (buf.length < 8 || buf.subarray(0, 4).toString("binary") !== PAYLOAD_MAGIC.toString("binary")) {
    throw new Error(t("pack.import.unusable"));
  }
  const count = buf.readUInt32LE(4);
  if (count > MAX_ENTRIES) throw Object.assign(new Error(t("pack.archive.too_many_files")), { code: "DPET_IMPORT_LIMIT" });
  let off = 8;
  let total = 0;
  const files = [];
  const names = new Set();
  const directories = new Set();
  for (let i = 0; i < count; i++) {
    need(buf, off, 2);
    const nameLen = buf.readUInt16LE(off);
    off += 2;
    if (nameLen > 512) throw new Error(t("pack.import.unusable"));
    need(buf, off, nameLen);
    const rel = buf.subarray(off, off + nameLen).toString("utf8");
    // Validate the complete namespace before touching disk. Windows treats
    // case variants as the same path, including when tests run elsewhere.
    resolveInside(path.resolve("dpet-validation"), rel);
    const canonical = rel.replace(/\\/g, "/").toLowerCase();
    const parents = canonical.split("/");
    parents.pop();
    const ancestors = parents.map((_, index) => parents.slice(0, index + 1).join("/"));
    if (canonical.split("/")[0] === COMPLETE_MARKER || names.has(canonical) || directories.has(canonical) || ancestors.some(name => names.has(name))) {
      throw new Error(t("pack.archive.path_conflict"));
    }
    names.add(canonical);
    for (const name of ancestors) directories.add(name);
    off += nameLen;
    need(buf, off, 4);
    const dataLen = buf.readUInt32LE(off);
    off += 4;
    if (dataLen > MAX_FILE_BYTES) throw new Error(t("pack.import.unusable"));
    total += dataLen;
    if (total > MAX_OUTPUT_BYTES) throw new Error(t("pack.import.unusable"));
    need(buf, off, dataLen);
    // Each entry owns a disjoint view of the authenticated payload. Avoid
    // allocating a second full set of decoded frames during extraction.
    const data = buf.subarray(off, off + dataLen);
    off += dataLen;
    files.push({ rel, data });
  }
  if (off !== buf.length) throw new Error(t("pack.import.unusable"));
  assertPackLimits({ uncompressedBytes: total, fileCount: files.length });
  return files;
}

function gunzipLimited(gz, maxOutputLength = MAX_OUTPUT_BYTES) {
  try {
    return zlib.gunzipSync(gz, { maxOutputLength });
  } catch (err) {
    console.warn("gunzip", err && err.message ? err.message : err);
    throw new Error(t("pack.import.unusable"));
  }
}

function parseArchive(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  assertArchiveBytes(buf.length);
  if (buf.length < 9 || buf.subarray(0, 4).toString("binary") !== MAGIC.toString("binary")) {
    throw new Error(t("pack.import.unusable"));
  }
  const version = buf[4];
  if (version !== VERSION) throw Object.assign(new Error(t("pack.archive.version_unsupported")), { code: "DPET_IMPORT_VERSION" });
  const headerLen = buf.readUInt32LE(5);
  // Header, IV, GCM tag and at least one ciphertext byte must all fit.
  need(buf, 9, headerLen + 12 + 16 + 1);
  let off = 9;
  let header;
  try {
    header = JSON.parse(buf.subarray(off, off + headerLen).toString("utf8"));
  } catch {
    throw new Error(t("pack.import.unusable"));
  }
  off += headerLen;
  const iv = buf.subarray(off, off + 12);
  off += 12;
  const tag = buf.subarray(buf.length - 16);
  const ciphertext = buf.subarray(off, buf.length - 16);
  let gz;
  try {
    const salt = Buffer.from(header.salt, "base64");
    const key = deriveKey(salt);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const body = decipher.update(ciphertext);
    const tail = decipher.final(); // Authenticate before using any plaintext.
    gz = tail.length ? Buffer.concat([body, tail]) : body;
  } catch {
    throw new Error(t("pack.import.unusable"));
  }
  const payload = gunzipLimited(gz, Math.min(MAX_OUTPUT_BYTES, gz.length * PACK_MAX_COMPRESSION_RATIO));
  const files = decodePayload(payload);
  return { header, files };
}

function assertArchiveBytes(size) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ARCHIVE_BYTES) {
    throw Object.assign(new Error(t("pack.archive.size_invalid", { mib: MAX_ARCHIVE_BYTES / (1024 * 1024) })), { code: "DPET_IMPORT_LIMIT" });
  }
}

function readArchive(srcPath) {
  const stat = fs.statSync(srcPath);
  if (!stat.isFile()) throw new Error(t("pack.archive.file_required"));
  assertArchiveBytes(stat.size);
  return parseArchive(fs.readFileSync(srcPath));
}

function decryptToDir(srcPath, destDir) {
  const parsed = readArchive(srcPath);
  const parent = path.dirname(path.resolve(destDir));
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, ".unpack-"));
  try {
    const writes = [];
    for (const f of parsed.files) {
      writes.push({ abs: resolveInside(tmp, f.rel), data: f.data });
    }
    for (const file of writes) {
      fs.mkdirSync(path.dirname(file.abs), { recursive: true });
      fs.writeFileSync(file.abs, file.data);
    }
    if (!fs.existsSync(path.join(tmp, "pack.json"))) {
      throw new Error(t("pack.import.unusable"));
    }
    fs.writeFileSync(path.join(tmp, COMPLETE_MARKER), "1");
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(tmp, destDir);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return { dir: destDir, header: parsed.header };
}

function isDpetFile(filePath) {
  return String(filePath || "").toLowerCase().endsWith(".dpet");
}

module.exports = {
  decryptToDir,
  parseArchive,
  readArchive,
  assertArchiveBytes,
  decodePayload,
  gunzipLimited,
  isDpetFile,
  MAX_ENTRIES,
  MAX_FILE_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_ARCHIVE_BYTES,
  COMPLETE_MARKER,
};
