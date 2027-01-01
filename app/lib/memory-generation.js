const fs = require("node:fs");
const path = require("node:path");
const { writeAtomic } = require("./durable-json");
const { isSafePackId } = require("./safe-path");
const { atomicTemps, atomicTempNameTarget } = require("./memory-transaction");
const { isFormalMemoryData, CORRUPT_NAME, HISTORY_SEQUENCE_FILES } = require("./memory-data-files");

const POINTER = ".current.json";
const LINK_ORIGIN = ".link-origin";
const NAME = /^\.generation-[A-Za-z0-9]{6}$/;
const DERIVED_FILES = { display: ".display.json", context: ".context.json" };
const staged = new Map();

function stat(file) {
  try { return fs.lstatSync(file); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function roleRoot(memoryDir, roleId) {
  if (!isSafePackId(roleId) || !stat(memoryDir)) return null;
  const root = path.join(fs.realpathSync.native(memoryDir), roleId);
  const info = stat(root);
  if (!info) return null;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid memory role directory");
  return root;
}

function published(root) {
  const pointer = path.join(root, POINTER);
  for (let attempt = 0; attempt < 3; attempt++) {
    const info = stat(pointer);
    if (!info) return null;
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256) throw new Error("Invalid memory generation pointer");
    const snapshot = fs.readFileSync(pointer, "utf8");
    const data = JSON.parse(snapshot);
    if (data?.version !== 1 || typeof data.generation !== "string" || !NAME.test(data.generation)) {
      throw new Error("Invalid memory generation pointer");
    }
    const target = path.join(root, data.generation);
    const targetInfo = stat(target);
    if (targetInfo?.isDirectory() && !targetInfo.isSymbolicLink()) return target;
    if (targetInfo || snapshot === fs.readFileSync(pointer, "utf8")) break;
  }
  throw new Error("Missing memory generation");
}

function generationRoot(memoryDir, roleId) {
  const root = roleRoot(memoryDir, roleId);
  return root && (staged.get(root) || published(root));
}

function isStaging(root) {
  return staged.has(root);
}

function derivedMemoryPath(memoryDir, roleId, kind, legacyFile) {
  const root = generationRoot(memoryDir, roleId);
  return root ? path.join(root, DERIVED_FILES[kind]) : legacyFile;
}

function copy(source, target, links, metadata = [], preserve = false) {
  const info = stat(source);
  if (!info) return;
  if (info.isDirectory() && !info.isSymbolicLink()) {
    fs.mkdirSync(target);
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const { name } = entry;
      const preserveEntry = preserve || (!entry.isFile() && Boolean(atomicTempNameTarget(name)));
      if (preserveEntry || isFormalMemoryData(entry) || metadata.includes(name)) {
        copy(path.join(source, name), path.join(target, name), links, [], preserveEntry);
      }
    }
  } else if (info.isFile() && !info.isSymbolicLink()) {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(target, info.atime, info.mtime);
  } else if (links && preserve && info.isSymbolicLink()) {
    links.push({ source, target });
  } else {
    throw new Error("Invalid memory generation member");
  }
}

function restoreMovedLinks(active, candidate) {
  if (!active || !stat(candidate)?.isDirectory()) return;
  const marker = path.join(candidate, LINK_ORIGIN);
  const info = stat(marker);
  if (!info?.isFile() || info.size !== path.basename(active).length ||
      fs.readFileSync(marker, "utf8") !== path.basename(active)) return;

  // A candidate marked with the still-published generation may contain its only links.
  function restore(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const moved = path.join(directory, entry.name);
      if (entry.isDirectory()) restore(moved);
      else if (entry.isSymbolicLink()) {
        const original = path.join(active, path.relative(candidate, moved));
        const parent = path.dirname(original);
        if (fs.realpathSync.native(parent) !== parent || stat(original)) {
          throw new Error("Cannot restore memory generation link: " + original);
        }
        fs.renameSync(moved, original);
      }
    }
  }
  restore(candidate);
}

function flushTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) flushTree(file);
    else if (entry.isFile()) {
      const fd = fs.openSync(file, "r+");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } else if (!entry.isSymbolicLink()) throw new Error("Invalid memory generation member");
  }
}

function corruptBackupDirectory(root) {
  const dir = root + ".corrupt-backups";
  try { fs.mkdirSync(dir); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!stat(dir)?.isDirectory()) throw new Error("Invalid memory backup directory");
  return dir;
}

function preserveCorruptFiles(root, directory, report = () => {}) {
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (CORRUPT_NAME.test(entry.name)) {
        const backup = path.join(fs.mkdtempSync(path.join(corruptBackupDirectory(root), "recovered-")), entry.name);
        fs.renameSync(file, backup);
        report(backup);
      } else if (entry.isDirectory()) visit(file);
    }
  }
  if (stat(directory)?.isDirectory()) visit(directory);
}

function generationBackupDirectory(file) {
  const generation = path.dirname(file);
  if (NAME.test(path.basename(generation))) return corruptBackupDirectory(path.dirname(generation));
}

function removeInactive(root, active, report) {
  for (const name of fs.readdirSync(root)) {
    const candidate = path.join(root, name);
    if (NAME.test(name) && candidate !== active) {
      preserveCorruptFiles(root, candidate, report);
      fs.rmSync(candidate, { recursive: true, force: true });
    }
  }
  for (const temp of atomicTemps(path.join(root, POINTER))) fs.rmSync(temp, { force: true });
}

function withGeneration({ memoryDir, roleId, source, liveName, activate, prepare, validate, requireCleanup, report, legacyDerived }, operation) {
  const root = roleRoot(memoryDir, roleId);
  if (!root || staged.has(root)) return operation(() => {});
  const current = published(root);
  if (!current && !activate) return operation(() => {});
  for (const name of fs.readdirSync(root)) {
    const candidate = path.join(root, name);
    if (NAME.test(name) && candidate !== current) restoreMovedLinks(current, candidate);
  }
  try { removeInactive(root, current, report); } catch (error) { if (requireCleanup) throw error; }
  const next = fs.mkdtempSync(path.join(root, ".generation-"));
  const links = current ? [] : null;
  let committed = false;
  try {
    const origin = current || root;
    for (const name of ["files", "history", "manifest.json"]) {
      copy(path.join(origin, name), path.join(next, name), links, name === "history" ? HISTORY_SEQUENCE_FILES : []);
    }
    if (!current) copy(path.join(root, ".manifest.json.tmp"), path.join(next, ".manifest.json.tmp"));
    copy(current ? path.join(current, liveName) : source, path.join(next, liveName), links);
    for (const [kind, name] of Object.entries(DERIVED_FILES)) {
      const file = current ? path.join(current, name) : legacyDerived?.[kind];
      if (file) copy(file, path.join(next, name), links);
    }
    prepare?.(origin, next);
    staged.set(root, next);
    return operation(() => {
      validate();
      flushTree(next);
      const pointer = path.join(root, POINTER);
      const previous = current && fs.readFileSync(pointer);
      if (links?.length) {
        writeAtomic(path.join(next, LINK_ORIGIN), path.basename(current), { sync: true });
        for (const { source, target } of links) fs.renameSync(source, target);
      }
      writeAtomic(pointer, JSON.stringify({ version: 1, generation: path.basename(next) }) + "\n", { sync: true });
      committed = true;
      return () => {
        // The previous generation still exists until the operation finishes.
        if (previous) writeAtomic(pointer, previous, { sync: true });
        else fs.unlinkSync(pointer);
        committed = false;
      };
    }, true);
  } finally {
    staged.delete(root);
    if (!committed) restoreMovedLinks(current, next);
    try {
      if (committed) removeInactive(root, next, report);
      else {
        preserveCorruptFiles(root, next, report);
        fs.rmSync(next, { recursive: true, force: true });
      }
    } catch (error) { if (committed && requireCleanup) throw error; }
  }
}

module.exports = { generationRoot, isStaging, withGeneration, preserveCorruptFiles, generationBackupDirectory,
  derivedMemoryPath };
