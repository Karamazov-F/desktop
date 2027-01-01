const path = require("path");
const { t } = require("./i18n");

const PACK_ID_RE = /^[a-z0-9_-]{1,64}$/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CARD_MAX_BYTES = 20 * 1024 * 1024;
const PACK_MAX_UNPACKED_BYTES = 1 * 1024 * 1024 * 1024;
const PACK_MAX_FILES = 5000;
const PACK_MAX_COMPRESSION_RATIO = 100;
const MIB = 1024 * 1024;

const badPath = () => new Error(t("pack.import.bad_path"));
// importLimit lets operation-error name the cause without reading the (translated) message.
function limitError(key, importLimit, params) {
  const error = new Error(t(key, params));
  error.importLimit = importLimit;
  return error;
}

function assertCardBytes(n) {
  if (!Number.isSafeInteger(n) || n < 0 || n > CARD_MAX_BYTES) {
    throw limitError("pack.import.card_too_large", "size", { mib: CARD_MAX_BYTES / MIB });
  }
}

// Omit compressedBytes for folder imports, which have no compressed payload.
function assertPackLimits({ uncompressedBytes, fileCount, compressedBytes }) {
  if (!Number.isSafeInteger(uncompressedBytes) || uncompressedBytes < 0 ||
      !Number.isSafeInteger(fileCount) || fileCount < 0 ||
      uncompressedBytes > PACK_MAX_UNPACKED_BYTES || fileCount > PACK_MAX_FILES) {
    throw limitError("pack.import.too_large", "size", { gib: PACK_MAX_UNPACKED_BYTES / (1024 * MIB), files: PACK_MAX_FILES });
  }
  if (compressedBytes !== undefined &&
      (!Number.isSafeInteger(compressedBytes) || compressedBytes < 0 ||
       uncompressedBytes > compressedBytes * PACK_MAX_COMPRESSION_RATIO)) {
    throw limitError("pack.import.ratio", "ratio", { ratio: PACK_MAX_COMPRESSION_RATIO });
  }
}

function isSafePackId(id) {
  return typeof id === "string" && PACK_ID_RE.test(id);
}

function isSafeRoleId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id);
}

// The role ID alphabet excludes ~, so the escaped spelling survives case folding.
function escapeRoleIdCase(id) {
  return id.replace(/[A-Z]/g, letter => "~" + letter.toLowerCase());
}

function badSegment(part) {
  if (!part || part === "." || part === "..") return true;
  if (part.includes(":") || part.endsWith(".") || part.endsWith(" ")) return true;
  if (RESERVED_NAME.test(part)) return true;
  return false;
}

/**
 * Resolve `rel` inside `destDir`. Rejects `..`, absolute paths, drive
 * letters, UNC paths, NTFS alternate streams, reserved device names, and
 * trailing dots or spaces. A name like `..foo.png` is a normal file name.
 */
function resolveInside(destDir, rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 512 || rel.includes("\0")) {
    throw badPath();
  }
  const norm = rel.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[a-zA-Z]:/.test(norm) || norm.startsWith("//")) {
    throw badPath();
  }
  const parts = norm.split("/");
  if (parts.some(badSegment)) throw badPath();
  const root = path.resolve(destDir);
  const abs = path.resolve(root, ...parts);
  if (relativeEscapes(path.relative(root, abs))) throw badPath();
  return abs;
}

/**
 * True when a path.relative() result leaves (or equals) its base. A name like
 * "..foo.png" is an ordinary file name; only ".." as a whole segment leaves.
 */
function relativeEscapes(relOut) {
  return !relOut || relOut === ".." || relOut.startsWith(`..${path.sep}`) || relOut.startsWith("../") || path.isAbsolute(relOut);
}

module.exports = {
  relativeEscapes,
  CARD_MAX_BYTES,
  PACK_MAX_UNPACKED_BYTES,
  PACK_MAX_FILES,
  PACK_MAX_COMPRESSION_RATIO,
  assertCardBytes,
  assertPackLimits,
  PACK_ID_RE,
  isSafePackId,
  isSafeRoleId,
  escapeRoleIdCase,
  resolveInside,
};
