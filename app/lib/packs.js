const fs = require("fs");
const path = require("path");
const { t } = require("./i18n");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { crc32, inflateSync } = require("node:zlib");
const { readKind, readPetTier, missingForKind } = require("./pack-kind");
const { decryptToDir, isDpetFile, readArchive, COMPLETE_MARKER } = require("./dpet-reader");
const { ensureDir, packCacheDir } = require("./paths");
const { CARD_MAX_BYTES, isSafePackId, resolveInside, assertPackLimits, relativeEscapes } = require("./safe-path");
const AnimationTransitions = require("./animation-transitions");
const { BEHAVIOR_FILE, readFolderBehavior } = require("./pack-behavior");
const { SCRIPTS_FILE, readFolderScripts } = require("./pack-scripts");
const { packActions, validatePerformances } = require("./capability-catalog");
const { readActionTexts } = require("./pack-action-texts");
const { sessionCacheDir, existingSessionCacheDir } = require("./dpet-cache-lifecycle");

const TRANSIENT_IO = new Set([
  "ENOENT",
  "EIO",
  "ENOSPC",
  "EACCES",
  "EPERM",
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "EROFS",
  "EAGAIN",
  "EBADF",
  "EISDIR",
  "UNKNOWN",
]);

function isPermanentPackError(err) {
  const code = err && err.code;
  if (code && TRANSIENT_IO.has(code)) return false;
  return true;
}

const FOLDER_BACKUP_SUFFIX = ".bak-folder-import";
const DPET_BACKUP_SUFFIX = ".bak-import";
const IMPORT_COMMITTED_SUFFIX = ".import-committed";

function writeCommitMarker(marker, renameSync = fs.renameSync) {
  const partial = `${marker}.partial`;
  fs.writeFileSync(partial, "1");
  renameSync(partial, marker);
}

function clearCommittedBackup(backup, marker, rmSync, recursive = false) {
  try {
    rmSync(backup, { recursive, force: true });
    fs.rmSync(marker, { force: true });
    return true;
  } catch (err) {
    // The marker makes the new pack authoritative on the next startup.
    console.warn("clean committed import", backup, err && (err.code || err.message));
    return false;
  }
}

function readRecoveryPack(read) {
  try {
    return read();
  } catch (error) {
    if (isRetryableReadError(error)) throw error;
    return null;
  }
}

function readDpetManifest(file) {
  const manifest = readArchive(file).files.find(entry => entry.rel === "pack.json");
  return manifest ? JSON.parse(manifest.data.toString("utf8")) : null;
}

function recoveryBackup(dir, ent) {
  const folder = ent.isDirectory() && ent.name.endsWith(FOLDER_BACKUP_SUFFIX);
  const dpet = ent.isFile() && ent.name.endsWith(DPET_BACKUP_SUFFIX);
  if (!folder && !dpet) return null;
  const name = ent.name.slice(0, -(folder ? FOLDER_BACKUP_SUFFIX : DPET_BACKUP_SUFFIX).length);
  if (!(folder ? isSafePackId(name) : isDpetFile(name))) return null;
  try {
    const dest = resolveInside(dir, name);
    return { dest, folder, backup: path.join(dir, ent.name), marker: `${dest}${IMPORT_COMMITTED_SUFFIX}` };
  } catch {
    return null;
  }
}

function recoveryPackId(dir, { abs, kind }, dest = abs) {
  if (kind === "folder") {
    const id = path.basename(dest);
    return isSafePackId(id) ? readPackDir(abs, id)?.id : null;
  }
  // Use the same pack validation as loading, in scratch space with no .rejected cache.
  const scratch = fs.mkdtempSync(path.join(dir, ".import-recovery-"));
  try {
    const unpacked = path.join(scratch, cacheKeyForDpet(dest, fs.statSync(abs)));
    decryptToDir(abs, unpacked);
    return readPackDir(unpacked)?.id;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function restoreImportBackup(dir, { backup, dest, folder }) {
  let interrupted;
  if (folder && fs.existsSync(dest)) {
    interrupted = fs.mkdtempSync(path.join(dir, ".import-abandoned-"));
    fs.rmdirSync(interrupted);
    fs.renameSync(dest, interrupted);
  }
  try {
    fs.renameSync(backup, dest);
  } catch (err) {
    if (interrupted && !fs.existsSync(dest)) fs.renameSync(interrupted, dest);
    throw err;
  }
  return interrupted;
}

function recoverImportBackups(dir, unpublished) {
  const backups = fs.readdirSync(dir, { withFileTypes: true })
    .map(ent => recoveryBackup(dir, ent)).filter(Boolean);
  if (!backups.length) return true;
  const unreadable = new Set();
  for (const { dest, marker } of backups) {
    try {
      if (!fs.statSync(marker, { throwIfNoEntry: false })) unpublished.add(dest);
    } catch (err) {
      unpublished.add(dest);
      unreadable.add(dest);
      console.warn("recover import", marker, err && (err.code || err.message));
    }
  }
  const listed = listedPackEntries([dir], true);
  if (!listed) return false;
  const sources = listed.filter(({ abs, kind }) =>
    (kind === "folder" || kind === "dpet") && !unpublished.has(abs));
  const byPath = new Map(sources.map(source => [source.abs, source]));
  const checked = new Map();
  const probe = source => {
    if (!source) return null;
    if (checked.has(source.abs)) return checked.get(source.abs);
    let id = null;
    try {
      id = readRecoveryPack(() => recoveryPackId(dir, source));
    } catch (err) {
      unreadable.add(source.abs);
      console.warn("recover import", source.abs, err && (err.code || err.message));
    }
    checked.set(source.abs, id);
    return id;
  };

  let recovered = true;
  const restoredIds = new Set();
  for (const entry of backups) {
    const { backup, dest, marker, folder } = entry;
    try {
      // A valid local commit can also replace an archive whose old ID differed.
      if (probe(byPath.get(dest))) {
        if (!clearCommittedBackup(backup, marker, fs.rmSync, folder)) recovered = false;
        continue;
      }
      if (unreadable.has(dest)) continue;
      // DPET filenames are user-selectable. The backup's manifest identifies
      // its role even after the previously installed archive has been moved.
      const id = folder ? path.basename(dest) : readRecoveryPack(() => {
        const raw = readDpetManifest(backup);
        return raw && (raw.id || cacheKeyForDpet(dest, fs.statSync(backup)));
      });
      if (!isSafePackId(id)) continue;
      const installed = restoredIds.has(id) || sources.some(source => probe(source) === id);
      // An unreadable source might be this role's committed version. Retry
      // before making any changes to a backup whose ownership is uncertain.
      if (unreadable.size) continue;
      if (installed) {
        unpublished.add(dest);
        fs.rmSync(dest, { recursive: folder, force: true });
        if (!clearCommittedBackup(backup, marker, fs.rmSync, folder)) recovered = false;
      } else {
        const kind = folder ? "folder" : "dpet";
        if (readRecoveryPack(() => recoveryPackId(dir, { abs: backup, kind }, dest)) !== id) continue;
        const interrupted = restoreImportBackup(dir, entry);
        unpublished.delete(dest);
        restoredIds.add(id);
        if (interrupted) fs.rmSync(interrupted, { recursive: true, force: true });
        fs.rmSync(marker, { force: true });
      }
    } catch (err) {
      recovered = false;
      console.warn("recover import", backup, err && (err.code || err.message));
    }
  }
  return recovered && !unreadable.size;
}

function cleanStagingDirs(dir, unpublished = new Set()) {
  if (!dir || !fs.existsSync(dir)) return true;
  dir = path.resolve(dir);
  let recovered;
  try {
    recovered = recoverImportBackups(dir, unpublished);
  } catch (err) {
    console.warn("recover import", dir, err && (err.code || err.message));
    return false;
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    console.warn("clean staging", err.message);
    return false;
  }
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    try {
      if (ent.isFile() && ent.name.endsWith(IMPORT_COMMITTED_SUFFIX)) {
        const name = ent.name.slice(0, -IMPORT_COMMITTED_SUFFIX.length);
        const isPackName = isSafePackId(name) || isDpetFile(name);
        const suffix = isDpetFile(name) ? DPET_BACKUP_SUFFIX : FOLDER_BACKUP_SUFFIX;
        if (isPackName && !fs.statSync(path.join(dir, name + suffix), { throwIfNoEntry: false })) {
          fs.rmSync(abs, { force: true });
        }
        continue;
      }
      if (ent.isDirectory() && (ent.name.startsWith(".import-") || ent.name.startsWith(".unpack-"))) {
        fs.rmSync(abs, { recursive: true, force: true });
        continue;
      }
      if (ent.isFile() && (ent.name.endsWith(".dpet.partial") || ent.name.endsWith(".bak-import.partial") || ent.name.endsWith(".import-committed.partial"))) {
        fs.rmSync(abs, { force: true });
      }
    } catch (err) {
      if (ent.name.endsWith(IMPORT_COMMITTED_SUFFIX)) recovered = false;
      console.warn("clean staging", abs, err && (err.code || err.message));
    }
  }
  return recovered;
}

function rememberPackFailure(dest, err) {
  fs.rmSync(dest, { recursive: true, force: true });
  if (!isPermanentPackError(err)) return false;
  try {
    fs.writeFileSync(`${dest}.rejected`, String(err && err.message ? err.message : "rejected"));
  } catch (_) {}
  return true;
}

function rollbackImport({ destFile, partialFile, backupPartial, marker, staging, backup, replaced, hadPrevious }) {
  fs.rmSync(staging, { recursive: true, force: true });
  fs.rmSync(partialFile, { force: true });
  if (backupPartial) fs.rmSync(backupPartial, { force: true });
  if (marker) fs.rmSync(`${marker}.partial`, { force: true });
  if (replaced) {
    fs.rmSync(destFile, { force: true });
    if (hadPrevious && backup && fs.existsSync(backup)) fs.renameSync(backup, destFile);
  } else if (backup) {
    fs.rmSync(backup, { force: true });
  }
}

function listPacks(packsDir) {
  return listPacksFromDirs([packsDir]);
}

// `memo: true` reuses the previous scan while nothing it depends on changed.
// A hit costs one readdir per pack root plus a few stats per pack, never one
// per frame. Writers in this module invalidate explicitly (see
// mutatesPackDirs); outside edits are found by the stamps in packListWatch.
// An entry whose read failed with a retryable IO error (see
// isRetryableReadError), or a package whose extraction itself hit ENOENT, is
// read again on every hit, as an unmemoized scan would; deterministic failures
// (bad format, .rejected, files a pack or package names but lacks) stay
// remembered until their stamps change. When there are too many memos the
// least recently used goes first: a hit moves its memo to the end.
function listKey(roots, cacheDir, reuseValidated) {
  return JSON.stringify([roots.map(dir => path.resolve(dir)), cacheDir ? path.resolve(cacheDir) : null, reuseValidated]);
}

function listPacksFromDirs(dirs, { cacheDir, reuseValidated = false, memo = false } = {}) {
  if (cacheDir && reuseValidated) cacheDir = sessionCacheDir(cacheDir);
  const roots = dirs.filter(Boolean);
  if (!memo) return packsFromEntries(scanPackDirs(roots, cacheDir, reuseValidated).entries);
  const key = listKey(roots, cacheDir, reuseValidated);
  const hit = packListMemos.get(key);
  if (hit && hit.generation === packListGeneration) {
    const entries = listedPackEntries(roots, Boolean(cacheDir));
    const stamps = entries && packListStamps(entries, hit.watches);
    if (stamps && stamps.join("\n") === hit.signature) {
      if (hit.entries.some((entry) => entry.retry)) retryPackEntries(hit, entries, stamps, cacheDir, reuseValidated);
      packListMemos.delete(key);
      packListMemos.set(key, hit);
      return structuredClone(hit.packs);
    }
  }
  packListMemos.delete(key);
  const generation = packListGeneration;
  const before = listedPackEntries(roots, Boolean(cacheDir));
  const watches = new Map();
  const { entries, recovered } = scanPackDirs(roots, cacheDir, reuseValidated,
    (entry) => watches.set(entry.abs, packListWatch(entry)));
  const packs = packsFromEntries(entries);
  const after = listedPackEntries(roots, Boolean(cacheDir));
  // An entry that changed while scanning must not be remembered as seen.
  const settled = before && after && packListSignature(before, new Map()) === packListSignature(after, new Map());
  if (settled && recovered) {
    packListMemos.set(key, { generation, watches, entries, signature: packListSignature(after, watches), packs });
    if (packListMemos.size > PACK_LIST_MEMO_LIMIT) packListMemos.delete(packListMemos.keys().next().value);
  }
  return structuredClone(packs);
}

// Re-reads only the entries whose last read hit a retryable IO error, so a
// briefly locked file comes back on the next call without a full rescan.
// Entries not read again keep the stamps taken when the hit was checked, so an
// edit made to them while the retry runs still fails the next check. A
// retried entry is stamped after its own read; an edit to it during that read
// has the same window as an edit made during a full scan.
function retryPackEntries(hit, listed, stamps, cacheDir, reuseValidated) {
  const retried = new Set();
  hit.entries = hit.entries.map((entry) => {
    if (!entry.retry) return entry;
    const next = readPackEntry(entry, cacheDir, reuseValidated);
    hit.watches.set(next.abs, packListWatch(next));
    retried.add(next.abs);
    return next;
  });
  hit.packs = packsFromEntries(hit.entries);
  hit.signature = listed.map((entry, i) => (retried.has(entry.abs) ? packListStamps([entry], hit.watches)[0] : stamps[i])).join("\n");
}

function scanPackDirs(roots, cacheDir, reuseValidated, onEntry = () => {}) {
  let recovered = cleanStagingDirs(cacheDir);
  const entries = [];
  for (const dir of roots) {
    const unpublished = new Set();
    if (!cleanStagingDirs(dir, unpublished)) recovered = false;
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipPackEntry(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (unpublished.has(path.resolve(abs))) continue;
      const kind = ent.isDirectory() ? "folder" : ent.isFile() && isDpetFile(ent.name) && cacheDir ? "dpet" : null;
      if (!kind) continue;
      const entry = readPackEntry({ root: dir, name: ent.name, abs, kind }, cacheDir, reuseValidated);
      entries.push(entry);
      onEntry(entry);
    }
  }
  return { entries, recovered };
}

// Later packs with the same id replace earlier ones in the first one's slot.
function packsFromEntries(entries) {
  const byId = new Map();
  for (const entry of entries) if (entry.pack) byId.set(entry.pack.id, entry.pack);
  return [...byId.values()];
}

function readPackEntry({ root, name, abs, kind }, cacheDir, reuseValidated) {
  let pack = null;
  let retry = false, failedPackDataFile = null;
  const outer = retryableReads;
  retryableReads = 0;
  try {
    pack = (kind === "folder" ? readPack(root, name) : readDpetPack(abs, cacheDir, { reuseValidated })) || null;
  } catch (err) {
    console.warn(kind === "folder" ? "skip pack" : "skip dpet", name, err.message);
    retry = isRetryableReadError(err);
    failedPackDataFile = err.packDataFile || null;
  } finally {
    retry = retry || retryableReads > 0;
    retryableReads = outer;
  }
  return { root, name, abs, kind, pack, retry, failedPackDataFile };
}

// The same codes rememberPackFailure keeps from .rejected, except those that
// describe a stable state the directory stamps already observe: a missing
// file (ENOENT) or a directory where a file belongs (EISDIR).
function isRetryableReadError(err) {
  return Boolean(err && err.code) && !isPermanentPackError(err) && err.code !== "ENOENT" && err.code !== "EISDIR";
}
// A missing file during extraction must be retried even without stamp changes.
let retryableReads = 0;

const PACK_LIST_MEMO_LIMIT = 8;
const packListMemos = new Map();
let packListGeneration = 0;
function invalidatePackLists() {
  packListGeneration++;
}
// Changes whenever a writer in this module may have changed a pack root.
function packListRevision() {
  return packListGeneration;
}

// The worker uses the application's preallocated session. A direct scan fully
// validates the files without creating a second, worker-owned playback root.
function scanStartupPacks(roots, session) {
  listPacksFromDirs(roots, { cacheDir: session, memo: true });
  const memo = packListMemos.get(listKey(roots, session, false));
  const signatures = new Map();
  if (memo) {
    for (const { abs, kind, pack, retry } of memo.entries) {
      if (kind !== "dpet" || !pack || retry) continue;
      try { signatures.set(abs, dpetSignature(abs, pack.dir, pack)); }
      catch (_) { /* A changed or locked file must be checked again. */ }
    }
  }
  return { memo, signatures };
}

async function prepareStartupPacks(roots, cacheDir, portable) {
  const { Worker } = require("node:worker_threads");
  const session = sessionCacheDir(cacheDir, { deferCleanup: true });
  const generation = packListGeneration;
  const result = await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "pack-startup-worker.js"), {
      workerData: { roots, session, portable, language: require("./i18n").getLanguage() },
    });
    let answer, failure;
    worker.once("message", value => { answer = value; });
    worker.once("error", error => { failure = error; });
    worker.once("exit", code => {
      if (failure || code || !answer) reject(failure || new Error(t("pack.import.prepare_incomplete")));
      else resolve(answer);
    });
  });
  // listPacksFromDirs still checks every watch stamp on the first read.
  if (result.memo && generation === packListGeneration) {
    // Import confirmation also uses the per-archive index. Only reuse a
    // validation while both the scanned list and the archive still match.
    const listed = listedPackEntries(roots, true);
    if (!listed || packListSignature(listed, result.memo.watches) !== result.memo.signature) return result.seed;
    for (const { abs, pack } of result.memo.entries) {
      const signature = result.signatures.get(abs);
      if (!signature || !pack) continue;
      try {
        if (signature === dpetSignature(abs, pack.dir, pack)) {
          validatedDpet.set(dpetMemoKey(abs, session), { signature, pack });
        }
      } catch (_) { /* Fall back to a fresh validation on demand. */ }
    }
    packListMemos.set(listKey(roots, session, true), { ...result.memo, generation });
    if (packListMemos.size > PACK_LIST_MEMO_LIMIT) packListMemos.delete(packListMemos.keys().next().value);
  }
  return result.seed;
}
// Every exported writer of pack roots or extracted caches invalidates before
// and after it runs, including when it throws halfway through.
function mutatesPackDirs(fn) {
  return function (...args) {
    invalidatePackLists();
    let result;
    try {
      result = fn.apply(this, args);
    } finally {
      invalidatePackLists();
    }
    return result;
  };
}

function skipPackEntry(name) {
  return name.startsWith(".") || name === "_author" || name.endsWith(FOLDER_BACKUP_SUFFIX);
}

// Same entry filter as scanPackDirs. null means the roots cannot be read the
// usual way, so the caller rescans and reports the error exactly as before.
function listedPackEntries(roots, withDpet) {
  const entries = [];
  for (const dir of roots) {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") return null;
      entries.push({ abs: dir, kind: "missing" });
      continue;
    }
    for (const ent of ents) {
      const abs = path.join(dir, ent.name);
      if (recoveryBackup(path.resolve(dir), ent)) entries.push({ abs, kind: "recovery" });
      else if (skipPackEntry(ent.name)) continue;
      else if (ent.isDirectory()) entries.push({ abs, kind: "folder" });
      else if (withDpet && ent.isFile() && isDpetFile(ent.name)) entries.push({ abs, kind: "dpet" });
    }
  }
  return entries;
}

function packListSignature(entries, watches) {
  return packListStamps(entries, watches).join("\n");
}

// One stamp line per listed entry, in listing order.
function packListStamps(entries, watches) {
  return entries.map(({ abs, kind }) => {
    if (kind === "missing") return `missing|${abs}`;
    const watch = watches.get(abs) || (kind === "dpet" ? [abs] : [abs, path.join(abs, "pack.json")]);
    return `${kind}|${abs}|${watch.map(pathStamp).join(",")}`;
  });
}

function pathStamp(file) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "-";
  } catch (error) {
    return `!${error.code || "error"}`;
  }
}

// Directory stamps change when an entry is added, removed or renamed, so
// watching each directory that holds referenced assets finds a deleted or
// restored frame without touching the frames themselves.
function packListWatch({ abs, kind, pack, failedPackDataFile }) {
  if (kind === "dpet") {
    if (!pack?.dir) return failedPackDataFile ? [abs, failedPackDataFile] : [abs];
    const watch = [abs, path.join(pack.dir, COMPLETE_MARKER), path.join(pack.dir, "pack.json")];
    if (pack.behaviorTree) watch.push(path.join(pack.dir, BEHAVIOR_FILE));
    if (pack.scriptData) watch.push(path.join(pack.dir, SCRIPTS_FILE));
    return watch;
  }
  const watch = new Set([abs, path.join(abs, "pack.json")]);
  if (!pack || pack.behaviorTree) watch.add(path.join(abs, BEHAVIOR_FILE));
  if (!pack || pack.scriptData) watch.add(path.join(abs, SCRIPTS_FILE));
  try {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.isDirectory()) watch.add(path.join(abs, ent.name));
    }
  } catch (_) { /* The folder stamp already covers a vanished folder. */ }
  if (pack) {
    const { behaviorTree, scriptData, ...assets } = pack;
    collectAssetDirs(assets, watch);
  }
  return [...watch];
}

function collectAssetDirs(value, out) {
  if (typeof value === "string") {
    if (value.startsWith("file:")) {
      try {
        out.add(path.dirname(fileURLToPath(value)));
      } catch (_) { /* Not a local file URL. */ }
    }
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const item of Array.isArray(value) ? value : Object.values(value)) collectAssetDirs(item, out);
}

function cacheKeyForDpet(filePath, st = fs.statSync(filePath)) {
  const base = path.basename(filePath, ".dpet").replace(/[^a-zA-Z0-9_-]+/g, "_");
  return `${base}_${st.mtimeMs.toString(16)}_${st.size.toString(16)}`;
}

function reserveDpetCacheDir(session, keyForAttempt, maxAttempts = 32) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const key = keyForAttempt(attempt);
    if (typeof key !== "string" || !key || path.basename(key) !== key) throw new Error(t("pack.import.cache_key_invalid"));
    const candidate = path.join(session, key);
    if (fs.existsSync(candidate) || fs.existsSync(`${candidate}.rejected`)) continue;
    try {
      fs.mkdirSync(candidate);
      return { key, dir: candidate };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error(t("pack.import.cache_conflict"));
}

// Only installed, encrypted packages opt in. Their extracted assets are private
// cache data, not authoring folders. Direct reads/imports still fully validate.
const validatedDpet = new Map();
function statIdentity(st) {
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":");
}
function fileIdentity(file) {
  return statIdentity(fs.statSync(file));
}
function dpetMemoKey(file, cacheDir) {
  return path.resolve(file) + "\0" + path.resolve(cacheDir);
}
function readDpetPack(filePath, cacheDir, { reuseValidated = false } = {}) {
  cacheDir = reuseValidated ? sessionCacheDir(cacheDir) : existingSessionCacheDir(cacheDir);
  const memoKey = dpetMemoKey(filePath, cacheDir);
  // A full read supersedes previous validation, including when it fails.
  if (!reuseValidated) validatedDpet.delete(memoKey);
  const key = cacheKeyForDpet(filePath);
  const dest = path.join(cacheDir, key);
  const rejected = `${dest}.rejected`;
  if (fs.existsSync(rejected)) {
    validatedDpet.delete(memoKey);
    return null;
  }
  const marker = path.join(dest, COMPLETE_MARKER);
  const signature = pack => dpetSignature(filePath, dest, pack);
  if (reuseValidated && validatedDpet.has(memoKey)) {
    const previous = validatedDpet.get(memoKey);
    validatedDpet.delete(memoKey);
    if (fs.existsSync(marker) && previous.signature === signature(previous.pack)) {
      validatedDpet.set(memoKey, previous);
      return structuredClone(previous.pack);
    }
  }
  let pack;
  if (!fs.existsSync(marker)) {
    try {
      ensureDir(cacheDir);
      fs.rmSync(dest, { recursive: true, force: true });
      try {
        decryptToDir(filePath, dest);
      } catch (err) {
        // A file lost while extracting is not on the stamps a list hit checks
        // (only the package file is), so the list retries it like a lock. A
        // file the package lacks fails readPackDir below and is not retried.
        if (err?.code === "ENOENT") retryableReads++;
        throw err;
      }
      pack = readPackDir(dest);
      if (!pack) {
        fs.rmSync(dest, { recursive: true, force: true });
        fs.writeFileSync(rejected, "invalid");
        return null;
      }
    } catch (err) {
      rememberPackFailure(dest, err);
      throw err;
    }
  } else {
    pack = readPackDir(dest);
  }
  const result = pack ? { ...pack, sourceFile: filePath } : null;
  if (reuseValidated && result) validatedDpet.set(memoKey, {
    signature: signature(result), pack: structuredClone(result),
  });
  return result;
}

function importDpet(filePath, importedDir, cacheDir, io) {
  cacheDir = sessionCacheDir(cacheDir);
  const copyFileSync = (io && io.copyFileSync) || fs.copyFileSync;
  const renameSync = (io && io.renameSync) || fs.renameSync;
  const rmSync = (io && io.rmSync) || fs.rmSync;
  ensureDir(importedDir);
  ensureDir(cacheDir);
  cleanStagingDirs(cacheDir);
  cleanStagingDirs(importedDir);
  if (!isDpetFile(filePath)) throw new Error(t("pack.import.dpet_required"));
  const base = io?.managedName || path.basename(filePath);
  if (path.basename(base) !== base || !isDpetFile(base)) throw new Error(t("pack.import.filename_invalid"));
  const destFile = resolveInside(importedDir, base);
  // Replacement and rollback may reuse the same extraction directory.
  for (const key of validatedDpet.keys()) {
    if (key.startsWith(path.resolve(destFile) + "\0")) validatedDpet.delete(key);
  }
  const staging = fs.mkdtempSync(path.join(cacheDir, ".import-"));
  const partialFile = `${destFile}.partial`;
  const backup = `${destFile}.bak-import`;
  const backupPartial = `${backup}.partial`;
  const marker = `${destFile}${IMPORT_COMMITTED_SUFFIX}`;
  if (fs.existsSync(backup)) throw new Error(t("pack.import.backup_pending"));
  let replaced = false;
  let hadPrevious = false;
  let cacheDest;
  const retired = { moves: [] };
  try {
    decryptToDir(filePath, staging);
    const pack = readPackDir(staging);
    if (!pack || !isSafePackId(pack.id)) throw new Error(t("pack.import.unusable"));
    if (fs.existsSync(destFile)) {
      copyFileSync(destFile, backupPartial);
      renameSync(backupPartial, backup);
      hadPrevious = true;
    }
    copyFileSync(filePath, partialFile);
    renameSync(partialFile, destFile);
    replaced = true;
    cacheDest = path.join(cacheDir, cacheKeyForDpet(destFile));
    rmSync(cacheDest, { recursive: true, force: true });
    renameSync(staging, cacheDest);
    const result = readPackDir(cacheDest);
    if (!result) throw new Error(t("pack.import.unusable"));
    retireImportSources(destFile, result.id, io?.expectedSources, retired, renameSync);
    if (hadPrevious) {
      writeCommitMarker(marker, renameSync);
    }
    if (io && io.commitPack) io.commitPack(result);
    if (hadPrevious) {
      clearCommittedBackup(backup, marker, rmSync);
    }
    return result;
  } catch (err) {
    restoreImportSources(retired);
    fs.rmSync(marker, { force: true });
    if (cacheDest) fs.rmSync(cacheDest, { recursive: true, force: true });
    rollbackImport({
      destFile,
      partialFile,
      backupPartial,
      marker,
      staging,
      backup: hadPrevious ? backup : null,
      replaced,
      hadPrevious,
    });
    throw err;
  }
}

function previewDpetPack(filePath, cacheDir) {
  const temporary = fs.mkdtempSync(path.join(sessionCacheDir(cacheDir), ".preview-"));
  try {
    const pack = readDpetPack(filePath, temporary);
    if (!pack) return null;
    // The confirmation dialog consumes metadata only. Never expose URLs that
    // become invalid as soon as this preview's temporary extraction is freed.
    return dpetPreviewMetadata(pack);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

// The worker never registers session ownership; main owns all final paths.
function dpetPreviewMetadata(pack) {
  return { id: pack.id, name: pack.name, version: pack.version, persona: pack.persona,
      characterCard: pack.characterCard, behaviors: pack.behaviors, emotions: pack.emotions, performances: pack.performances,
      states: { idle: Boolean(pack.states?.idle) }, wallpaper: Boolean(pack.wallpaper), wallpaperPerformances: pack.wallpaper?.performances, actions: [...pack.actions],
      kind: pack.kind, missing: missingForKind(pack) };
}
function dpetFileIdentity(file, optional = false) {
  try { return fileIdentity(file); } catch (error) {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  }
}
function dpetSignature(file, dest, pack) {
  const parts = [fileIdentity(file), fileIdentity(path.join(dest, COMPLETE_MARKER)),
    fileIdentity(path.join(dest, "pack.json"))];
  if (pack.behaviorTree) parts.push(pathStamp(path.join(dest, BEHAVIOR_FILE)));
  if (pack.scriptData) parts.push(pathStamp(path.join(dest, SCRIPTS_FILE)));
  return parts.join("|");
}
function validatedInstalledDpet(file) {
  for (const [key, entry] of validatedDpet) {
    if (key.split("\0")[0] !== path.resolve(file)) continue;
    try { if (entry.signature === dpetSignature(file, entry.pack.dir, entry.pack)) return entry.pack; } catch (_) {}
  }
  return null;
}
function invalidateDpet(file) {
  for (const key of validatedDpet.keys()) if (key.startsWith(path.resolve(file) + "\0")) validatedDpet.delete(key);
}
function commitPreparedDpet(prepared, io = {}) {
  const {dest,session,archiveTask,finalCache,key,targetIdentity,snapshotIdentity} = prepared;
  const snapshot=path.join(archiveTask,"snapshot"), previous=path.join(archiveTask,"previous");
  const backup=dest+DPET_BACKUP_SUFFIX, marker=dest+IMPORT_COMMITTED_SUFFIX;
  const rename=io.renameSync||fs.renameSync, rm=io.rmSync||fs.rmSync;
  if (path.dirname(finalCache)!==session || path.basename(finalCache)!==key ||
      dpetFileIdentity(dest,true)!==targetIdentity || dpetFileIdentity(snapshot)!==snapshotIdentity ||
      fs.existsSync(backup)) throw Error(t("pack.import.target_changed_or_backup_pending"));
  const result={...prepared.pack,sourceFile:dest};
  // Clone before commit: no clone failure may reverse an already written card.
  const memoPack=structuredClone(result);
  let installed=false, backed=false;
  const retired = { moves: [] };
  invalidateDpet(dest);
  try {
    if(targetIdentity){rename(previous,backup);backed=true;}
    rename(snapshot,dest);installed=true;
    if(cacheKeyForDpet(dest)!==key)throw Error(t("pack.import.cache_identity_changed"));
    const signature=dpetSignature(dest,finalCache,result);
    retireImportSources(dest, result.id, io.expectedSources, retired, rename);
    if(targetIdentity)writeCommitMarker(marker,rename);
    if(io.commitPack)io.commitPack(result);
    // Business commit boundary: everything below is non-throwing cleanup.
    validatedDpet.set(path.resolve(dest)+"\0"+path.resolve(session),{signature,pack:memoPack});
  } catch(error) {
    invalidateDpet(dest);
    try {
      restoreImportSources(retired);
      fs.rmSync(marker,{force:true});fs.rmSync(marker+".partial",{force:true});
      if(installed)rename(dest,path.join(archiveTask,"failed"));
      if(backed)rename(backup,dest);
    }catch(restore){
      // Do not discard a backup if the filesystem refuses restoration.
      error.message += t("pack.import.restore_failed", { detail: restore.message });
    }
    throw error;
  }
  if(backed){
    let retired=false;
    try {rename(backup,path.join(archiveTask,"retired"));retired=true;}
    catch(error){try{rm(backup,{force:true});retired=true;}catch(clean){console.warn("clean committed DPET",clean.code||clean.message);}}
    if(retired){try{rm(marker,{force:true});}catch(error){console.warn("clean DPET marker",error.code||error.message);}}
  }
  return result;
}
function previewDpetPackAsync(file,cache,io={}) {
  return require("./dpet-prepare-async").prepare(file,sessionCacheDir(cache),cache,{...io,preview:true});
}
function importDpetAsync(file,imported,cache,io={}) {
  const base=io.managedName||path.basename(file);
  if(path.basename(base)!==base || !isDpetFile(base))return Promise.reject(Error(t("pack.import.filename_invalid")));
  const dest=resolveInside(imported,base);
  let expectedTargetIdentity=io.expectedTargetIdentity;
  if(expectedTargetIdentity===undefined){
    try{expectedTargetIdentity=dpetFileIdentity(dest,true);}catch(error){return Promise.reject(error);}
  }
  return require("./dpet-prepare-async").prepare(file,imported,cache,{...io,dest,expectedTargetIdentity});
}

function readFolderImportSource(srcDir) {
  const pack = readPackDir(srcDir);
  if (!pack) throw new Error(t("pack.import.unusable"));
  return pack;
}

function folderImportTargetIdentity(dest) {
  const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (!stat) return null;
  const manifest = stat.isDirectory() && fs.lstatSync(path.join(dest, "pack.json"), { throwIfNoEntry: false });
  return statIdentity(stat) + "|" + (manifest ? statIdentity(manifest) : "");
}

function previewFolderImport(srcDir, importedDir) {
  collectFolderImport(srcDir);
  const pack = readFolderImportSource(srcDir);
  const targetIdentity = folderImportTargetIdentity(resolveInside(importedDir, pack.id));
  return { pack, targetIdentity };
}

// Confirmation must be able to cancel without recovering imports or unpacking a DPET onto disk.
function findInstalledPackSources(dir, id) {
  const entries = listedPackEntries([dir], true);
  if (!entries) throw new Error(t("pack.import.target_changed"));
  const sources = [];
  for (const { abs, kind } of entries) {
    try {
      if (kind === "folder" && readPack(dir, path.basename(abs))?.id === id) {
        sources.push({ abs, kind, identity: folderImportTargetIdentity(abs) });
      }
      if (kind !== "dpet") continue;
      const identity = fileIdentity(abs);
      const manifest = validatedInstalledDpet(abs) || readDpetManifest(abs);
      if (manifest && (manifest.id || cacheKeyForDpet(abs)) === id) sources.push({ abs, kind, identity });
    } catch (error) {
      if (isRetryableReadError(error)) throw error;
    }
  }
  return sources.sort((a, b) => a.abs.localeCompare(b.abs));
}

// A file name says nothing about the role inside. Never install over an archive
// that is not this role's own: it may be another role, or one we cannot read.
function importTargetName(dir, id, preferred = `${id}.dpet`) {
  const same = abs => path.resolve(abs).toLowerCase();
  const own = new Set(findInstalledPackSources(dir, id).map(({ abs }) => same(abs)));
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? preferred : n === 2 ? `${id}.dpet` : `${id}-${n - 1}.dpet`;
    const abs = resolveInside(dir, name);
    if (own.has(same(abs)) || !fs.lstatSync(abs, { throwIfNoEntry: false })) return name;
  }
}

function retireImportSources(dest, id, expectedSources = [], retired, renameSync) {
  const sources = expectedSources.filter(({ abs }) => path.relative(dest, abs) !== "");
  if (!sources.length) return;
  for (const { abs, kind, identity } of sources) {
    const current = kind === "folder" ? folderImportTargetIdentity(abs) : dpetFileIdentity(abs, true);
    if (current !== identity) throw new Error(t("pack.import.target_changed"));
  }
  // Keep the previous installed sources available for manual restoration.
  // Their transaction backups are dealt with by recovery using the pack ID.
  retired.dir = fs.mkdtempSync(path.join(path.dirname(dest), `.replaced-${id}-`));
  for (const { abs } of sources) {
    const saved = path.join(retired.dir, path.basename(abs));
    renameSync(abs, saved);
    retired.moves.push({ abs, saved });
  }
}

function restoreImportSources(retired) {
  for (const { abs, saved } of retired.moves.reverse()) fs.renameSync(saved, abs);
  if (retired.dir) fs.rmdirSync(retired.dir);
}

function importFolder(srcDir, importedDir, io) {
  const copyFileSync = (io && io.copyFileSync) || fs.copyFileSync;
  const renameSync = (io && io.renameSync) || fs.renameSync;
  const rmSync = (io && io.rmSync) || fs.rmSync;
  const files = collectFolderImport(srcDir);
  const pack = readFolderImportSource(srcDir);
  if (io?.expectedId !== undefined && pack.id !== io.expectedId) throw new Error(t("pack.import.changed"));
  const dest = resolveInside(importedDir, pack.id);
  const assertTargetUnchanged = () => {
    if (io?.expectedTargetIdentity !== undefined && folderImportTargetIdentity(dest) !== io.expectedTargetIdentity) {
      throw new Error(t("pack.import.target_changed"));
    }
  };
  assertTargetUnchanged();
  ensureDir(importedDir);
  cleanStagingDirs(importedDir);
  const backup = `${dest}${FOLDER_BACKUP_SUFFIX}`;
  const marker = `${dest}${IMPORT_COMMITTED_SUFFIX}`;
  if (fs.existsSync(backup)) throw new Error(t("pack.import.backup_pending"));
  const staging = fs.mkdtempSync(path.join(importedDir, ".import-folder-"));
  let hadPrevious = false;
  let installed = false;
  const retired = { moves: [] };
  try {
    // Recheck every file and the cumulative budget while copying, so a source
    // edited after preflight cannot silently bypass the limit.
    let copiedBytes = 0;
    for (const file of files) {
      const stat = fs.lstatSync(file.from);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(t("pack.import.source_changed"));
      copiedBytes += stat.size;
      assertPackLimits({ uncompressedBytes: copiedBytes, fileCount: files.length });
      const to = resolveInside(staging, file.rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(file.from, to);
      copiedBytes += fs.statSync(to).size - stat.size;
      assertPackLimits({ uncompressedBytes: copiedBytes, fileCount: files.length });
    }
    const staged = readPackDir(staging);
    if (!staged || staged.id !== pack.id) throw new Error(t("pack.import.unusable"));
    assertTargetUnchanged();
    if (fs.existsSync(dest)) {
      renameSync(dest, backup);
      hadPrevious = true;
    }
    renameSync(staging, dest);
    installed = true;
    const result = readPackDir(dest);
    if (!result) throw new Error(t("pack.import.unusable"));
    retireImportSources(dest, pack.id, io?.expectedSources, retired, renameSync);
    if (hadPrevious) writeCommitMarker(marker, renameSync);
    if (hadPrevious) clearCommittedBackup(backup, marker, rmSync, true);
    return result;
  } catch (err) {
    try {
      restoreImportSources(retired);
      if (hadPrevious) fs.rmSync(marker, { force: true });
      fs.rmSync(`${marker}.partial`, { force: true });
      if (installed) fs.rmSync(dest, { recursive: true, force: true });
      if (hadPrevious && fs.existsSync(backup)) fs.renameSync(backup, dest);
      fs.rmSync(staging, { recursive: true, force: true });
    } catch (rollbackErr) {
      // Keep the backup for startup recovery if immediate rollback is blocked.
      err.message += t("pack.import.restore_failed", { detail: rollbackErr.message });
      console.warn("rollback folder import", rollbackErr && (rollbackErr.code || rollbackErr.message));
    }
    throw err;
  }
}

function collectFolderImport(src, base = src, files = [], budget = { bytes: 0 }) {
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === "_author" || ent.name === "node_modules") continue;
    const from = path.join(src, ent.name);
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) collectFolderImport(from, base, files, budget);
    else if (st.isFile()) {
      const rel = path.relative(base, from);
      resolveInside(base, rel);
      budget.bytes += st.size;
      files.push({ from, rel });
      assertPackLimits({ uncompressedBytes: budget.bytes, fileCount: files.length });
    }
  }
  return files;
}

/**
 * states 支持两种写法：
 * - "sprites/idle.png"（旧）
 * - { frames: ["a.png","b.png"], fps: 6, loop: true }
 */
function normalizeState(dir, key, value) {
  if (typeof value === "string") {
    let abs;
    try {
      abs = resolveInside(dir, value);
    } catch {
      return null;
    }
    // A failed access probe can hide a locked frame from import recovery.
    if (!fs.statSync(abs, { throwIfNoEntry: false })) return null;
    return {
      name: key,
      frames: [pathToFileUrl(abs)],
      fps: 1,
      loop: key === "idle" || key === "sleep" || key === "blink",
    };
  }
  if (!value || typeof value !== "object") return null;
  const rels = Array.isArray(value.frames)
    ? value.frames
    : value.file
      ? [value.file]
      : [];
  const frames = [];
  for (const rel of rels) {
    let abs;
    try {
      abs = resolveInside(dir, String(rel));
    } catch {
      continue;
    }
    if (fs.statSync(abs, { throwIfNoEntry: false })) frames.push(pathToFileUrl(abs));
  }
  if (!frames.length) return null;
  const loopDefault = key === "idle" || key === "sleep" || key === "blink";
  const out = {
    name: key,
    frames,
    fps: Number(value.fps) > 0 ? Number(value.fps) : 6,
    loop: value.loop != null ? Boolean(value.loop) : loopDefault,
    pingpong: Boolean(value.pingpong),
  };
  if (value.anchor !== undefined) out.anchor = value.anchor;
  if (key === "idle" && value.posture !== undefined) out.posture = packField("states.idle.posture", () => require("./idle-posture").idlePosture(value.posture));
  if (typeof value.label === "string") out.label = value.label;
  if (value.labelKey !== undefined) out.labelKey = value.labelKey;
  return out;
}

// Both clips are decoded before an ascent. Limit the resident set and leave
// time within the existing window receipt deadline for loading and walking.
function readWindowPerch(dir, value, kind, states) {
  const invalid = () => { throw new Error(t("pack.import.params_invalid")); };
  if (["@perchJump", "@perchIdle"].some(id => Object.hasOwn(states, id))) invalid();
  const { support, takeoff, contact, jump, perch } = value ?? {};
  if (kind !== "pet" || support?.x !== 0.5 || !Number.isFinite(support.y) || support.y <= 0 || support.y > 1 ||
      !Number.isInteger(takeoff) || !Number.isInteger(contact) || takeoff < 1 || contact <= takeoff) invalid();
  function clip(source, loop) {
    const { fps, frames } = source ?? {};
    if (!Number.isFinite(fps) || fps < 1 || fps > 60 || !Array.isArray(frames) ||
        frames.length < 1 || frames.length > (loop ? 120 : 60) ||
        (!loop && (frames.length / fps > 6 || contact >= frames.length - 1)) ||
        (source.loop !== undefined && source.loop !== loop)) invalid();
    const urls = frames.map(rel => {
      if (typeof rel !== "string" || !/\.(?:png|webp)$/i.test(rel)) invalid();
      try {
        const file = packPngPath(dir, rel);
        if (fs.statSync(file).isFile()) return pathToFileUrl(file);
      } catch (error) {
        if (error?.code === "EPACKLINK") throw error;
      }
      invalid();
    });
    return { frames: urls, fps, loop };
  }
  return { jump: clip(jump, false), perch: clip(perch, true), takeoff, contact,
    support: { x: support.x, y: support.y } };
}

function readPackDir(dir, fallbackId = path.basename(dir)) {
  const manifestPath = path.join(dir, "pack.json");
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || error.code === "ENOENT" || error.code === "EISDIR") return null;
    throw error;
  }
  if (!raw || typeof raw !== "object") return null;
  const texts = packField("texts", () => readActionTexts(raw), "DPET_ACTION_TEXTS");
  const states = {};
  for (const [key, value] of Object.entries(raw.states || {})) {
    const normalized = normalizeState(dir, key, value);
    if (normalized) states[key] = normalized;
  }
  if (!states.idle) return null;
  const airborne = Object.hasOwn(raw, "airborne") ? packField("airborne", () => readAirborne(dir, raw)) : undefined;
  let anchors;
  if (raw.anchors !== undefined) {
    if (!raw.anchors || typeof raw.anchors !== "object" || Array.isArray(raw.anchors)) {
      throw new Error(t("pack.animation.anchors_not_map"));
    }
    anchors = {};
    for (const [key, file] of Object.entries(raw.anchors)) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(key) || typeof file !== "string") {
        throw new Error(t("pack.animation.anchor_image_invalid"));
      }
      const image = resolveInside(dir, file);
      if (!fs.statSync(image).isFile()) throw new Error(t("pack.animation.anchor_image_missing"));
      anchors[key] = pathToFileUrl(image);
    }
  }
  const animation = AnimationTransitions.normalize({ anchors, transitions: raw.transitions, states, surface: "pet" });
  const id = raw.id || fallbackId;
  if (!isSafePackId(id)) return null;
  const persona =
    raw.persona && typeof raw.persona === "object" ? raw.persona : null;
  const characterCard = raw.characterCard === undefined ? undefined
    : require("./character-cards").validateCard(raw.characterCard);
  const dialogue =
    raw.dialogue && typeof raw.dialogue === "object" ? raw.dialogue : null;
  let footAnchor;
  if (raw.footAnchor !== undefined) {
    const point = raw.footAnchor;
    if (!point || typeof point !== "object" || Array.isArray(point) ||
        ![point.x, point.y].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) throw new Error(t("pack.animation.foot_anchor_invalid"));
    footAnchor = { x: point.x, y: point.y };
  }
  const kind = packField("kind", () => readKind(raw.kind));
  const petTier = packField("petTier", () => readPetTier(raw.petTier, kind));
  const behaviorTree = readFolderBehavior(raw, dir);
  const behaviors = readIdList(raw.behaviors);
  const emotions = readIdList(raw.emotions);
  const personalityTraitPool = raw.personalityTraitPool === undefined
    ? undefined
    : packField("personalityTraitPool", () => require("./personality-traits").validateTraitPool(raw.personalityTraitPool));
  const performances = validatePerformances(raw.performances, { states, ...animation });
  const ordinaryActions = Object.keys(states).filter((k) => !["idle", "blink", ...(animation.transitionClips || [])].includes(k));
  const actions = packActions({ states, ...animation, behaviors, emotions, performances });
  const pack = {
    id,
    kind,
    ...(petTier === undefined ? {} : { petTier }),
    ...(behaviorTree ? { behaviorTree } : {}),
    ...(texts ? { texts } : {}),
    ...(raw.props !== undefined ? { props: packField("props", () => readProps(dir, raw.props)) } : {}),
    ...(raw.habits !== undefined ? { habits: packField("habits", () => readHabits(raw.habits, ordinaryActions)) } : {}),
    ...(raw.windowPerch !== undefined ? { windowPerch: packField("windowPerch",
      () => readWindowPerch(dir, raw.windowPerch, kind, raw.states)) } : {}),
    ...(raw.grab !== undefined ? { grab: packField("grab", () => readGrab(dir, raw.grab, kind, anchors)) } : {}),
    ...(airborne ? { airborne } : {}),
    name: (persona && persona.displayName) || raw.name || id,
    version: raw.version || "0.1.0",
    author: raw.author || "",
    license: raw.license || "",
    size: raw.size || { width: 128, height: 128 },
    ...(footAnchor ? { footAnchor } : {}),
    persona,
    characterCard,
    behaviors,
    emotions,
    ...(personalityTraitPool !== undefined ? { personalityTraitPool } : {}),
    ...(performances !== undefined ? { performances } : {}),
    dialogue,
    wallpaper: normalizeWallpaper(dir, raw.wallpaper),
    ...animation,
    states,
    actions,
    dir,
  };
  const scriptData = readFolderScripts(raw, dir, pack);
  if (scriptData) pack.scriptData = scriptData;
  return pack;
}

function normalizeWallpaper(dir, raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.version !== 1) {
    throw new Error(t("pack.wallpaper.scene_invalid"));
  }
  const size = raw.size;
  if (!size || ![size.width, size.height].every(n => Number.isInteger(n) && n >= 32 && n <= 16384)) {
    throw new Error(t("pack.wallpaper.scene_size_invalid"));
  }
  const asset = rel => {
    const absolute = resolveInside(dir, rel);
    if (!fs.statSync(absolute).isFile()) throw new Error(t("pack.wallpaper.asset_missing"));
    return require("node:url").pathToFileURL(absolute).href;
  };
  const transparent = raw.mode === "transparent";
  if ((raw.mode !== undefined && !transparent) ||
      (transparent && (raw.background !== undefined || raw.environment !== undefined))) {
    throw new Error(t("pack.wallpaper.scene_invalid"));
  }
  const backdrop = transparent ? { mode: "transparent" } : { background: asset(raw.background) };
  const anchors = Object.fromEntries(Object.entries(raw.anchors || {}).map(([key, file]) => [key, asset(file)]));
  const states = {};
  function readClip(value, inherited) {
    if (!value || !Array.isArray(value.frames) || !value.frames.length ||
        !Number.isFinite(value.fps) || value.fps <= 0 || value.fps > 240) throw new Error(t("pack.wallpaper.frames_invalid"));
    const result={...inherited,frames:value.frames.map(asset),fps:value.fps,pingpong:Boolean(value.pingpong)};
    if(value.switchFrames!==undefined){
      if(!inherited.loop || !Array.isArray(value.switchFrames) || !value.switchFrames.length ||
        !value.switchFrames.every((frame,index)=>Number.isInteger(frame) && frame>0 && frame<value.frames.length &&
          (index===0 || frame>value.switchFrames[index-1])))throw new Error(t("pack.wallpaper.switch_frames_invalid"));
      result.switchFrames=[...value.switchFrames];
    }
    if(value.frameBounds!==undefined){
      if(!Array.isArray(value.frameBounds)||value.frameBounds.length!==value.frames.length||
        !value.frameBounds.every(box=>Array.isArray(box)&&box.length===4&&box.every(n=>Number.isFinite(n)&&n>=0&&n<=1)&&box[0]<=box[2]&&box[1]<=box[3]))throw new Error(t("pack.wallpaper.frame_bounds_invalid"));
      result.frameBounds=value.frameBounds.map(box=>[...box]);
    }
    return result;
  }
  for (const [key, value] of Object.entries(raw.states || {})) {
    if (!value || typeof value!=="object") throw new Error(t("pack.wallpaper.frames_invalid"));
    const placement = value.placement || [0, 0, size.width, size.height];
    if (!Array.isArray(placement) || placement.length !== 4 || !placement.every(Number.isFinite) ||
        placement[2] <= 0 || placement[3] <= 0) throw new Error(t("pack.wallpaper.placement_invalid"));
    const inherited={loop:Boolean(value.loop),anchor:value.anchor,placement:[...placement]};
    // The character's visible body as drawn in this state at its placement, in scene pixels.
    // Written by the pack's maker; read by the program only.
    if(value.body!==undefined){
      const body=value.body;
      if(!Array.isArray(body)||body.length!==4||!body.every(Number.isFinite)||body[2]<=0||body[3]<=0||
        body[0]<0||body[1]<0||body[0]+body[2]>size.width||body[1]+body[3]>size.height)throw new Error(t("pack.wallpaper.body_invalid"));
      const [x,y,w,h]=placement;
      inherited.body=[...body];
      inherited.bodyBounds=[(body[0]-x)/w,(body[1]-y)/h,(body[0]+body[2]-x)/w,(body[1]+body[3]-y)/h];
    }
    if(value.variants!==undefined){
      if(value.loop!==true||value.frames!==undefined||!Array.isArray(value.variants)||value.variants.length<2)
        throw new Error(t("pack.wallpaper.variants_invalid"));
      const variants=value.variants.map(clip=>{
        if(clip && ((clip.loop!==undefined && clip.loop!==true) ||
          (clip.anchor!==undefined && clip.anchor!==value.anchor) || clip.placement!==undefined))
          throw new Error(t("pack.wallpaper.variant_placement_mismatch"));
        return readClip(clip,inherited);
      });
      states[key]={...variants[0],variants};
    }else states[key]=readClip(value,inherited);
    if (typeof value.label === "string") states[key].label = value.label;
    if (value.labelKey !== undefined) states[key].labelKey = value.labelKey;
    if (value.floatingText !== undefined) {
      const effect = value.floatingText;
      if (!effect || typeof effect !== "object" || typeof effect.text !== "string" ||
          !effect.text.trim() || effect.text.length > 24 ||
          !Array.isArray(effect.position) || effect.position.length !== 2 ||
          !effect.position.every(Number.isFinite) || effect.position[0] < 0 || effect.position[0] > size.width ||
          effect.position[1] < 0 || effect.position[1] > size.height ||
          !Number.isFinite(effect.rise) || effect.rise < 0 || effect.rise > size.height ||
          !Number.isFinite(effect.fontSize) || effect.fontSize <= 0 || effect.fontSize > 256 ||
          typeof effect.color !== "string" || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(effect.color)) {
        throw new Error(t("pack.wallpaper.state_effect_invalid"));
      }
      states[key].floatingText = { text: effect.text, position: [...effect.position],
        rise: effect.rise, fontSize: effect.fontSize, color: effect.color };
    }
  }
  if (!states.idle) throw new Error(t("pack.wallpaper.idle_missing"));
  const environment = require("./scene-environment").normalize(raw.environment, asset);
  const ground = require("./scene-ground").normalize(raw.ground, states);
  const animation = AnimationTransitions.normalize({ anchors, transitions: raw.transitions, states });
  // The player returns to idle at the end of a walk. Both poses must be
  // persistent ground states so the actor stays at its destination.
  if (transparent && ["idle", "walk"].some(name => !ground?.states.includes(name) ||
      !states[name]?.loop || animation.transitionClips?.includes(name))) {
    throw new Error(t("pack.wallpaper.ground_invalid"));
  }
  const performances = validatePerformances(raw.performances, { states, ...animation }, "wallpaper.performances");
  const door = raw.door;
  if (door !== undefined && !["left", "right"].includes(door)) throw new Error(t("pack.wallpaper.door_invalid"));
  // Expose legacy bindings when valid. Space travel uses the smoke and edge routes.
  const travel = {};
  for (const key of ["enter", "exit"]) {
    const name = raw[key] ?? key;
    if (typeof name === "string" && Object.hasOwn(states, name) && !states[name].loop) travel[key] = name;
  }
  return { version: 1, size: { ...size }, ...backdrop, environment, ground, states,
    ...(door ? { door } : {}), ...travel, ...(performances !== undefined ? { performances } : {}), ...animation };
}

const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const MAX_PROPS = 64;

/**
 * Reads one v0.6 field. A mistake in it names the next step (rule 18): fix
 * that field in pack.json, or get the pack again from its author. File system
 * errors keep their own text and code, so a passing IO error is retried.
 */
function packField(field, read, code) {
  try {
    return read();
  } catch (error) {
    if (error && error.code) throw error;
    const invalid = new Error(t("pack.import.fix_manifest", { detail: error.message, field }));
    if (code) invalid.code = code;
    throw invalid;
  }
}

/**
 * A prop reached through a link: the fix is in the pack's folders, not in
 * pack.json, so it says so and is passed through packField unchanged.
 */
function linkError(text) {
  const error = new Error(t("pack.import.fix_link", { detail: text }));
  error.code = "EPACKLINK";
  return error;
}

/**
 * Real paths of a pack folder and a file in it. The native call also expands
 * 8.3 short names, but some virtual drives and network shares refuse it; the
 * JS walk is used then, for both paths alike so they stay comparable.
 */
function realPaths(...paths) {
  try {
    return paths.map(p => fs.realpathSync.native(p));
  } catch (_) {
    try {
      return paths.map(p => fs.realpathSync(p));
    } catch (error) {
      const failure = new Error(t("pack.props.location_unknown"));
      failure.code = (error && error.code) || "EREALPATH";
      throw failure;
    }
  }
}

const DEFAULT_GRAB_POINT = Object.freeze({ x: 0.5, y: 0.45 });

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
// x, y, column step, row step for the seven Adam7 passes.
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const MAX_PNG_SCANLINES = 64 * 1024 * 1024;
const PNG_CRC_TABLE = crc32 ? null : Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  return value;
});

function pngCrc(bytes) {
  if (crc32) return crc32(bytes);
  let sum = 0xffffffff;
  for (const byte of bytes) sum = (sum >>> 8) ^ PNG_CRC_TABLE[(sum ^ byte) & 0xff];
  return ~sum >>> 0;
}

function packPngPath(dir, rel) {
  const file = resolveInside(dir, rel);
  let part = path.resolve(dir);
  for (const name of path.relative(part, file).split(path.sep)) {
    part = path.join(part, name);
    if (fs.lstatSync(part).isSymbolicLink()) throw linkError(t("pack.props.image_is_link", { file: rel }));
  }
  return file;
}

function readAirborne(dir, raw) {
  if (typeof raw.airborne !== "string" || !raw.airborne) throw new Error(t("pack.airborne.path"));
  if (!Object.hasOwn(raw.anchors ?? {}, "side")) throw new Error(t("pack.airborne.side"));
  const image = packPngPath(dir, raw.airborne);
  readAirborneImages(image, packPngPath(dir, raw.anchors.side));
  return pathToFileUrl(image);
}

function readAirborneImages(image, side) {
  if (typeof image !== "string" || !image) throw new Error(t("pack.airborne.path"));
  if (typeof side !== "string" || !side) throw new Error(t("pack.airborne.side"));
  const airborne = readStaticPng(image, true);
  const anchor = readStaticPng(side, false);
  if (airborne.width !== anchor.width || airborne.height !== anchor.height) throw new Error(t("pack.airborne.size"));
  return { airborne: airborne.bytes, side: anchor.bytes };
}

function readStaticPng(file, needsAlpha) {
  const invalid = () => new Error(t("pack.airborne.png"));
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink()) throw linkError(t("pack.props.image_is_link", { file: path.basename(file) }));
  if (!stat.isFile()) throw invalid();
  if (stat.size > CARD_MAX_BYTES) throw new Error(t("pack.airborne.limit"));
  const fd = fs.openSync(file, "r");
  const bytes = Buffer.alloc(stat.size);
  try {
    if (fs.readSync(fd, bytes) !== bytes.length || fs.fstatSync(fd).size !== bytes.length) throw invalid();
  } finally {
    fs.closeSync(fd);
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw invalid();
  let width, height, depth, color, passes, palette, alpha, ended = false, afterIdat = false;
  const idat = [];
  let chunks = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    if (++chunks > 10000) throw new Error(t("pack.airborne.limit"));
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length) throw invalid();
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, end);
    if (pngCrc(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) throw invalid();
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) throw invalid();
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      [depth, color] = body.subarray(8, 10);
      if (!width || !height || !PNG_DEPTHS[color]?.includes(depth) || body[10] || body[11] || body[12] > 1) throw invalid();
      passes = (body[12] ? ADAM7 : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => ({
        rows: Math.max(0, Math.ceil((height - y) / dy)),
        columns: Math.max(0, Math.ceil((width - x) / dx)),
      })).filter(pass => pass.rows && pass.columns);
    } else if (type === "PLTE") {
      if (palette || alpha || idat.length || !length || length % 3 || length > 768 ||
          color === 0 || color === 4 || (color === 3 && length / 3 > 2 ** depth)) throw invalid();
      palette = length / 3;
    } else if (type === "tRNS") {
      if (alpha || idat.length || !(color === 0 && length === 2 || color === 2 && length === 6 ||
          color === 3 && palette && length > 0 && length <= palette)) throw invalid();
      alpha = body;
    } else if (type === "IDAT") {
      if (afterIdat || (color === 3 && !palette)) throw invalid();
      idat.push(body);
    } else if (type === "IEND") {
      ended = !length && end + 4 === bytes.length;
      break;
    } else {
      if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type) ||
          ["acTL", "fcTL", "fdAT"].includes(type)) throw invalid();
      if (idat.length) afterIdat = true;
    }
    offset = end + 4;
  }
  if (!ended || !idat.length || (needsAlpha && !alpha && color !== 4 && color !== 6)) throw invalid();
  const bits = PNG_CHANNELS[color] * depth;
  const expected = passes.reduce((size, { rows, columns }) => size + rows * (1 + Math.ceil(columns * bits / 8)), 0);
  if (expected > MAX_PNG_SCANLINES) throw new Error(t("pack.airborne.limit"));
  const compressed = Buffer.concat(idat);
  let inflated;
  try {
    inflated = inflateSync(compressed, { maxOutputLength: expected, info: true });
  } catch {
    throw invalid();
  }
  const scanlines = inflated.buffer;
  // PNG permits unused bytes at the end of the final IDAT chunk.
  const finalIdatOffset = compressed.length - idat.at(-1).length;
  if (scanlines.length !== expected || inflated.engine.bytesWritten < finalIdatOffset) throw invalid();
  let offset = 0;
  for (const { rows, columns } of passes) {
    const stride = 1 + Math.ceil(columns * bits / 8);
    for (let row = 0; row < rows; row++, offset += stride) {
      if (scanlines[offset] > 4) throw invalid();
    }
  }
  return { width, height, bytes };
}

/**
 * grab (pets only): how the pet hangs while it is held. The program enters
 * and leaves it, so it is kept beside the states, never among them: actions,
 * habits, the model's tools and the transition graph never see it, and older
 * versions simply ignore the field. `point` is where it is held, as a
 * fraction of the canvas.
 */
function readGrab(dir, value, kind, anchors) {
  if (kind !== "pet") throw new Error(t("pack.grab.pet_only"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("pack.grab.pose_invalid"));
  if (typeof value.anchor !== "string" || !anchors || !Object.prototype.hasOwnProperty.call(anchors, value.anchor)) {
    throw new Error(t("pack.grab.anchor_missing"));
  }
  if (!Array.isArray(value.frames) || !value.frames.length || !value.frames.every(f => typeof f === "string")) {
    throw new Error(t("pack.grab.frames_invalid"));
  }
  const clip = normalizeState(dir, "grab", { frames: value.frames, fps: value.fps, loop: true });
  if (!clip || clip.frames.length !== value.frames.length) throw new Error(t("pack.grab.image_invalid"));
  let point = DEFAULT_GRAB_POINT;
  if (value.point !== undefined) {
    const p = value.point;
    if (!p || typeof p !== "object" || Array.isArray(p) ||
        ![p.x, p.y].every(n => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1)) {
      throw new Error(t("pack.grab.point_invalid"));
    }
    point = { x: p.x, y: p.y };
  }
  return { anchor: value.anchor, point: { ...point }, clip: { frames: clip.frames, fps: clip.fps, loop: true, anchor: value.anchor } };
}

/** A prop image that must exist inside the pack folder. */
function propImage(dir, file) {
  if (typeof file !== "string") throw new Error(t("pack.props.path_invalid"));
  const image = resolveInside(dir, file);
  const info = fs.lstatSync(image, { throwIfNoEntry: false });
  if (!info) throw new Error(t("pack.props.image_missing", { file }));
  if (info.isSymbolicLink()) throw linkError(t("pack.props.image_is_link", { file }));
  // A linked folder on the way (e.g. a junction) could still lead outside the pack.
  const [realDir, realImage] = realPaths(dir, image);
  if (relativeEscapes(path.relative(realDir, realImage))) {
    throw linkError(t("pack.props.image_outside", { file }));
  }
  if (!fs.statSync(image).isFile()) throw new Error(t("pack.props.image_missing", { file }));
  return pathToFileUrl(image);
}

/**
 * props: { bed: { back, front }, bowl: { empty, full }, ball: "ball.png" }.
 * A string is one image (`image`); an object names the layers or variants.
 */
function readProps(dir, value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(t("pack.props.definition_invalid"));
  if (Object.keys(value).length > MAX_PROPS) throw new Error(t("pack.props.too_many", { max: MAX_PROPS }));
  const props = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!ID_PATTERN.test(name)) throw new Error(t("pack.props.name_invalid", { name }));
    if (typeof entry === "string") { props[name] = { image: propImage(dir, entry) }; continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !Object.keys(entry).length) {
      throw new Error(t("pack.props.item_invalid", { name }));
    }
    props[name] = {};
    for (const [part, file] of Object.entries(entry)) {
      if (!ID_PATTERN.test(part)) throw new Error(t("pack.props.layer_invalid", { name: `${name}.${part}` }));
      props[name][part] = propImage(dir, file);
    }
  }
  return props;
}

/**
 * habits: [{ state, weight }] — how often a pet favours one of its own
 * actions. Only ordinary actions count: not idle, blink or transition clips.
 */
function readHabits(value, actions) {
  if (!Array.isArray(value)) throw new Error(t("pack.habits.list_invalid"));
  if (value.length > actions.length) throw new Error(t("pack.habits.too_many"));
  const seen = new Set();
  return value.map(item => {
    if (!item || typeof item !== "object" || typeof item.state !== "string") throw new Error(t("pack.habits.entry_invalid"));
    // An own-key check: "constructor" or "toString" are not actions.
    if (!actions.includes(item.state)) throw new Error(t("pack.habits.state_invalid", { state: item.state }));
    if (seen.has(item.state)) throw new Error(t("pack.habits.duplicate_state", { state: item.state }));
    seen.add(item.state);
    const weight = item.weight === undefined ? 1 : item.weight;
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0 || weight > 10) {
      throw new Error(t("pack.habits.weight_invalid", { state: item.state }));
    }
    return { state: item.state, weight };
  });
}

function readIdList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id))) {
    throw new Error(t("pack.action_ids_invalid"));
  }
  return [...new Set(value)];
}

function readPack(packsDir, packId) {
  if (!isSafePackId(packId)) return null;
  let dir;
  try {
    dir = resolveInside(packsDir, packId);
  } catch {
    return null;
  }
  return readPackDir(dir);
}

function pathToFileUrl(p) {
  return pathToFileURL(p).href;
}

function findPack(dirs, packId, { cacheDir } = {}) {
  const all = listPacksFromDirs(dirs, { cacheDir });
  return all.find((p) => p.id === packId) || all[0] || null;
}

module.exports = {
  listPacks,
  listPacksFromDirs,
  prepareStartupPacks, scanStartupPacks,
  readPack,
  readPackDir,
  readAirborne,
  readAirborneImages,
  readDpetPack,
  reserveDpetCacheDir,
  dpetFileIdentity, dpetCacheKey: cacheKeyForDpet, dpetPreviewMetadata,
  commitPreparedDpet: mutatesPackDirs(commitPreparedDpet),
  previewDpetPackAsync, importDpetAsync,
  previewDpetPack,
  previewFolderImport,
  findInstalledPackSources,
  importTargetName,
  importDpet: mutatesPackDirs(importDpet),
  importFolder: mutatesPackDirs(importFolder),
  findPack,
  packCacheDir,
  cacheKeyForDpet,
  isPermanentPackError,
  rememberPackFailure: mutatesPackDirs(rememberPackFailure),
  cleanStagingDirs: mutatesPackDirs(cleanStagingDirs),
  rollbackImport: mutatesPackDirs(rollbackImport),
  invalidatePackLists,
  packListRevision,
};
