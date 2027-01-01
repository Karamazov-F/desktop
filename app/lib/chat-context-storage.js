"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { writeAtomic } = require("./durable-json");
const { escapeRoleIdCase } = require("./safe-path");
const { atomicTemps, runMemoryTransaction } = require("./memory-transaction");
const { memoryDir } = require("./paths");
const { derivedMemoryPath } = require("./memory-generation");

const SCHEMA = 2;
const MEMORY_FIELDS = ["facts", "rounds", "summary"];
const CHECKPOINT_FIELDS = ["schema", "owner", "notes", "covered"];
const ROLE_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const LEGACY_CONTEXT_NAME = process.platform === "win32" ? /^context-(.+)\.json$/i : /^context-(.+)\.json$/;
const OWNED_BACKUP_NAME = /^v1\.[0-9a-f]{64}\.json(?:\.\d+\.[0-9a-f]{8}\.tmp)?$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function roleFileKey(roleId) {
  if (typeof roleId !== "string" || !ROLE_ID.test(roleId)) throw Error("Invalid context owner");
  // Windows folds case and reserves device names even with a .json suffix.
  return "role-" + escapeRoleIdCase(roleId);
}

function standaloneContextFile(userData, roleId) {
  return path.join(userData, "chat-context", roleFileKey(roleId) + ".json");
}

function contextFile(userData, roleId) {
  return derivedMemoryPath(memoryDir(userData), roleId, "context", standaloneContextFile(userData, roleId));
}

function legacyContextFile(userData, roleId) {
  return path.join(userData, "memory", `context-${roleId}.json`);
}

function isLegacyContextFilename(name) {
  const roleId = name.match(LEGACY_CONTEXT_NAME)?.[1];
  return roleId !== undefined && ROLE_ID.test(roleId);
}

function contextBackupDirectory(destination, roleId) {
  return path.join(path.dirname(destination), "backups", roleFileKey(roleId));
}

function parseCheckpoint(bytes) {
  try { return JSON.parse(utf8.decode(bytes)); }
  catch { return null; }
}

function hasCheckpointShape(value) {
  return typeof value?.owner === "string" && Array.isArray(value.notes) &&
    Array.isArray(value.covered) && value.covered.every(id => typeof id === "string");
}

function isOwnedLegacyCheckpoint(value, roleId) {
  return value?.schema === 1 && hasCheckpointShape(value) && value.owner.startsWith(roleId + ":") &&
    (!Object.hasOwn(value, "roleId") || value.roleId === roleId) &&
    !MEMORY_FIELDS.some(key => Object.hasOwn(value, key)) &&
    value.notes.every(note => typeof note?.kind === "string" && typeof note.text === "string" &&
      Array.isArray(note.evidence) && note.evidence.length > 0 &&
      note.evidence.every(item => typeof item?.ref === "string" && typeof item.quote === "string"));
}

function isOwnedCurrentCheckpoint(value, roleId) {
  return value?.schema === SCHEMA && value.roleId === roleId && hasCheckpointShape(value) &&
    value.owner.startsWith(roleId + ":") && !MEMORY_FIELDS.some(key => Object.hasOwn(value, key));
}

function hasLegacyMemoryFields(value) {
  return Array.isArray(value?.facts) || Array.isArray(value?.rounds) || typeof value?.summary === "string";
}

function isLegacyMemory(value) {
  return hasLegacyMemoryFields(value) && !CHECKPOINT_FIELDS.some(key => Object.hasOwn(value, key));
}

function isAmbiguousLegacyCheckpoint(file, value) {
  if (!LEGACY_CONTEXT_NAME.test(path.basename(file))) return false;
  const markers = CHECKPOINT_FIELDS.filter(key => Object.hasOwn(value, key));
  // A complete checkpoint signature can survive a previous mixed-format write.
  // A lone metadata field on a valid memory file is not enough to quarantine it.
  return markers.length > 0 && (!hasLegacyMemoryFields(value) || markers.length === CHECKPOINT_FIELDS.length);
}

function legacyContextRole(file, value) {
  const candidate = path.basename(file).match(LEGACY_CONTEXT_NAME)?.[1];
  if (!candidate || typeof value?.owner !== "string") return undefined;
  const roleId = value.owner.split(":", 1)[0];
  if (roleId !== candidate &&
      (process.platform !== "win32" || roleId.toLowerCase() !== candidate.toLowerCase())) return undefined;
  return ROLE_ID.test(roleId) ? roleId : undefined;
}

function readRegular(file) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isFile()) throw Error("Context path is not a regular file");
  return fs.readFileSync(file);
}

function checkContextDirectory(file) {
  const info = stat(path.dirname(file));
  if (info && !info.isDirectory()) throw Error("Context path is not a regular directory");
}

function ensurePlainDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (!stat(dir)?.isDirectory()) throw Error("Context path is not a regular directory");
}

// Copy the verified checkpoint to the new namespace, leaving the original in place.
function migrateLegacyContext(userData, roleId, destination = standaloneContextFile(userData, roleId)) {
  if (destination !== standaloneContextFile(userData, roleId) || contextFile(userData, roleId) !== destination) return null;
  const source = legacyContextFile(userData, roleId);
  const bytes = readRegular(source);
  if (!bytes) return null;
  const value = parseCheckpoint(bytes);
  const actualRole = legacyContextRole(source, value);
  // A case-insensitive lookup can open another role's legacy checkpoint.
  if (actualRole && actualRole !== roleId) return null;
  if (isLegacyMemory(value)) return null;
  const canMigrate = actualRole && isOwnedLegacyCheckpoint(value, actualRole);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const dir = contextBackupDirectory(destination, roleId);
  ensurePlainDir(path.dirname(destination));
  ensurePlainDir(path.dirname(dir));
  ensurePlainDir(dir);
  const backup = path.join(dir, `${canMigrate ? "v1" : "unassigned"}.${hash}.json`);
  if (!stat(backup)) writeAtomic(backup, bytes);
  if (!readRegular(backup)?.equals(bytes)) throw Error("Context backup verification failed");
  if (!canMigrate) return null;
  const current = readRegular(destination);
  if (current) {
    const checkpoint = parseCheckpoint(current);
    if (!isOwnedCurrentCheckpoint(checkpoint, roleId)) {
      throw Error("Context destination could not be verified");
    }
    return null;
  }
  const next = { ...value, schema: SCHEMA, roleId };
  writeAtomic(destination, JSON.stringify(next, null, 2));
  return next;
}

function clearActiveContexts(userData, roleId) {
  runMemoryTransaction(tx => stageContextClears(tx, activeContextCopies(userData, roleId), () => true));
}

function contextBackupFiles(userData, roleId) {
  const destination = standaloneContextFile(userData, roleId);
  const dir = contextBackupDirectory(destination, roleId);
  checkContextDirectory(destination);
  checkContextDirectory(dir);
  const info = stat(dir);
  if (!info) return [];
  if (!info.isDirectory()) throw Error("Context backup path is not a regular directory");
  return fs.readdirSync(dir).filter(name => OWNED_BACKUP_NAME.test(name))
    .map(name => path.join(dir, name)).filter(file => stat(file)?.isFile());
}

function contextCopy(file, roleId, current = false, backup = false) {
  return {
    file, current, backup, temporary: file.endsWith(".tmp"),
    ownedNotes(bytes) {
      const value = parseCheckpoint(bytes);
      const owned = (current && isOwnedCurrentCheckpoint(value, roleId)) || isOwnedLegacyCheckpoint(value, roleId);
      return owned ? value.notes : null;
    },
  };
}

function activeContextCopies(userData, roleId) {
  const current = [...new Set([contextFile(userData, roleId), standaloneContextFile(userData, roleId)])];
  const legacy = legacyContextFile(userData, roleId);
  for (const file of current) checkContextDirectory(file);
  checkContextDirectory(legacy);
  return [...current.map(file => contextCopy(file, roleId, true)), contextCopy(legacy, roleId)];
}

function contextCopies(userData, roleId) {
  const active = activeContextCopies(userData, roleId);
  return [...active,
    ...contextBackupFiles(userData, roleId).map(file => contextCopy(file, roleId, false, true)),
    ...active.flatMap(copy => atomicTemps(copy.file).map(file => contextCopy(file, roleId, copy.current, true))),
  ];
}

function stageContextClears(tx, copies, shouldClear, { afterPublish } = {}) {
  for (const copy of copies) {
    const bytes = tx.read(copy.file);
    if (!bytes) continue;
    const notes = copy.ownedNotes(bytes);
    if (notes !== null && shouldClear(notes, copy)) tx.write(copy.file, null, { temp: copy.temporary, afterPublish: afterPublish?.(copy.file) });
  }
}

function isOwnedContextBackup(copy) {
  if (!copy.backup) return false;
  try { return copy.ownedNotes(readRegular(copy.file)) !== null; }
  catch { return false; }
}

module.exports = { SCHEMA, contextFile, standaloneContextFile, legacyContextRole, isLegacyContextFilename,
  isOwnedCurrentCheckpoint, isOwnedLegacyCheckpoint, isAmbiguousLegacyCheckpoint,
  migrateLegacyContext, clearActiveContexts, stageContextClears, checkContextDirectory, contextCopies,
  isOwnedContextBackup, contextBackupFiles };
