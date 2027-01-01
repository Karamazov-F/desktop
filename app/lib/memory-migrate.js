"use strict";

const nodeFs = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { writeAtomic } = require("./durable-json");
const { t } = require("./i18n");
const { parseMemory, factIdForFact, matchUserProfileFact, legacyMemorySourcePath, isolatedMemoryPath } = require("./memory");
const { createMemoryStore, reserveQuarantinedHistory, LIMITS } = require("./memory-store");
const { generationRoot, isStaging, withGeneration, preserveCorruptFiles } = require("./memory-generation");
const { isSafePackId, escapeRoleIdCase, resolveInside } = require("./safe-path");

const VERSION = 2;
const FACTS_PER_FILE = 50;
const MANIFEST = "manifest.json";
const PENDING_MANIFEST = ".manifest.json.tmp";
const BACKUP_TEMP_NAME = /^(?:pre-v2|pre-sync)-(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-(?:[2-9]|[1-9]\d+))?\.json\.(?:[0-9a-f]{12}|\d+\.[0-9a-f]{8})\.tmp$/;
const BACKUP_NAME = /^pre-(?:v2|sync)-.+\.json$/;
const CORRECTION_BACKUP = /^(?:memory\.)?json\.\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.bak(?:\.\d+\.[0-9a-f]{8}\.tmp)?$/;
const LEGACY_ARCHIVE = /^legacy(?:-\d+)?$/;
const MIGRATION_STAMP = "(?:\\d{4}|[+-]\\d{6})-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z";
const ORPHAN_NAME = new RegExp("^orphan-" + MIGRATION_STAMP + "(?:-(?:[2-9]|[1-9]\\d+))?$");
const STAGING_NAME = new RegExp("^migrating-" + MIGRATION_STAMP + "-[a-zA-Z0-9]{6}$");
const NO_COUNTS = Object.freeze({ facts: 0, profile: 0, imported: 0, files: 0 });
const FACT_ID = /^[0-9a-f]{64}$/;
const UNSUPPORTED_FACT = /[\0\p{Surrogate}]/u;
const IMPORTED_NAME = /^imported-(\d{3,16})\.md$/i;
const CONTINUATION = /^ {2}\|(rn|n|r|) (.*)$/su;
const NEWLINES = new Map([["", ""], ["n", "\n"], ["r", "\r"], ["rn", "\r\n"]]);
const NEWLINE_CODES = { "\n": "n", "\r": "r", "\r\n": "rn" };
const utf8 = new TextDecoder("utf-8", { fatal: true });

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isFactId = (id) => typeof id === "string" && FACT_ID.test(id);
const validIds = (ids) => Array.isArray(ids) && ids.every(isFactId);
const lstat = (fs, file) => fs.lstatSync(file, { throwIfNoEntry: false });
const stamp = (iso) => iso.replace(/[:.]/g, "-");
const outcome = (state, reason, counts = NO_COUNTS) => ({ state, reason, counts });

function stop(reason) {
  throw new MigrationError(reason);
}

class MigrationError extends Error {}

// Normal facts are single Markdown bullets. A continuation carries either a
// physical wrap ("  | ") or the exact original line ending ("  |n ", etc.).
function encodeFact(fact) {
  if (UNSUPPORTED_FACT.test(fact)) stop("UNSUPPORTED_TEXT");
  const parts = fact.split(/(\r\n|\r|\n)/);
  const lines = [];
  for (let part = 0; part < parts.length; part += 2) {
    const text = parts[part];
    let prefix = part === 0 ? "- " : "  |" + NEWLINE_CODES[parts[part - 1]] + " ";
    let offset = 0;
    do {
      let end = Math.min(text.length, offset + LIMITS.lineChars - prefix.length);
      if (/[\uDC00-\uDFFF]/.test(text[end] || "")) end--;
      lines.push(prefix + text.slice(offset, end));
      offset = end;
      prefix = "  | ";
    } while (offset < text.length);
  }
  return lines.join("\n") + "\n";
}

function decodeFacts(text, hasTitle) {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.pop() !== "") stop("VERIFICATION_FAILED");
  if (hasTitle && !lines.shift()?.startsWith("# ")) stop("VERIFICATION_FAILED");
  const facts = [];
  for (const line of lines) {
    if (line.startsWith("- ")) {
      facts.push(line.slice(2));
    } else {
      const part = CONTINUATION.exec(line);
      if (!part || !facts.length) stop("VERIFICATION_FAILED");
      facts[facts.length - 1] += NEWLINES.get(part[1]) + part[2];
    }
  }
  return facts;
}

// Managed files can also contain headings and prose. Keep the original bytes
// of every block so an edit leaves unrelated content (including line endings) intact.
function* factBlocks(text) {
  let current;
  for (const line of text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) || []) {
    const value = line.replace(/\r\n$|[\r\n]$/, "");
    const part = current && CONTINUATION.exec(value);
    if (part) {
      current.raw += line;
      current.fact += NEWLINES.get(part[1]) + part[2];
      continue;
    }
    if (current) yield current;
    current = null;
    if (value.startsWith("- ")) current = { fact: value.slice(2), raw: line };
    else yield { fact: null, raw: line };
  }
  if (current) yield current;
}

const importedTitle = () => t("memory.migrate.imported_title", { number: "{number}" });

function addImportedFiles(files, facts, firstNumber, totalBytes = 0, titleTemplate = importedTitle()) {
  let index = 0;
  let number = firstNumber;
  while (index < facts.length) {
    if (files.size >= LIMITS.fileCount) stop("LIMIT_EXCEEDED");
    const title = "# " + titleTemplate.replaceAll("{number}", String(number)) + "\n";
    let text = title;
    let bytes = Buffer.byteLength(title);
    for (let count = 0; count < FACTS_PER_FILE && index < facts.length; count++) {
      const entry = encodeFact(facts[index]);
      const size = Buffer.byteLength(entry);
      if (bytes + size > LIMITS.fileBytes) {
        if (count === 0) stop("LIMIT_EXCEEDED");
        break;
      }
      text += entry;
      bytes += size;
      index++;
    }
    totalBytes += bytes;
    if (totalBytes > LIMITS.totalBytes) stop("LIMIT_EXCEEDED");
    files.set("imported-" + String(number).padStart(3, "0") + ".md", text);
    number++;
  }
  return files;
}

function buildFiles(facts) {
  const profile = [];
  const imported = [];
  for (const fact of facts) (matchUserProfileFact(fact) ? profile : imported).push(fact);
  const profileText = profile.map(encodeFact).join("");
  if ([...profileText].length > LIMITS.profileChars) stop("LIMIT_EXCEEDED");
  const files = new Map([["profile.md", profileText]]);
  addImportedFiles(files, imported, 1, Buffer.byteLength(profileText));
  return {
    files, expected: [...profile, ...imported],
    counts: { facts: facts.length, profile: profile.length, imported: imported.length, files: files.size },
  };
}

function verifyFiles(fs, root, files, expected) {
  const dir = path.join(root, "files");
  if (!lstat(fs, dir)?.isDirectory()) stop("VERIFICATION_FAILED");
  const names = fs.readdirSync(dir);
  if (names.length !== files.size || names.some((name) => !files.has(name))) stop("VERIFICATION_FAILED");
  const actual = [];
  for (const [name, text] of files) {
    const file = path.join(dir, name);
    if (!lstat(fs, file)?.isFile()) stop("VERIFICATION_FAILED");
    const bytes = fs.readFileSync(file);
    if (!bytes.equals(Buffer.from(text))) stop("VERIFICATION_FAILED");
    actual.push(...decodeFacts(bytes.toString("utf8"), name !== "profile.md"));
  }
  if (actual.length !== expected.length) stop("VERIFICATION_FAILED");
  const expectedIds = new Set(expected.map(factIdForFact));
  const actualIds = new Set(actual.map(factIdForFact));
  if (actualIds.size !== expectedIds.size || [...actualIds].some((id) => !expectedIds.has(id)) ||
      actual.some((fact, index) => fact !== expected[index])) stop("VERIFICATION_FAILED");
}

const backupRoot = memoryDir => path.join(path.dirname(memoryDir), "memory-backups");

function requireBackupDirectory(fs, dir) {
  const info = lstat(fs, dir);
  if (info && !info.isDirectory()) stop("UNSAFE_PATH");
  return Boolean(info);
}

function* backupDirectoryEntries({ fs, memoryDir }, {
  probe = dir => requireBackupDirectory(fs, dir),
  list = dir => fs.readdirSync(dir),
} = {}) {
  const root = backupRoot(memoryDir);
  const names = probe(root) && list(root);
  if (names) {
    yield { dir: root, names };
    for (const name of names) {
      if (!LEGACY_ARCHIVE.test(name)) continue;
      const dir = path.join(root, name);
      const archived = probe(dir) && list(dir);
      if (archived) yield { dir, names: archived };
    }
  }
  const legacy = path.join(memoryDir, "backups");
  const old = probe(legacy) && list(legacy);
  if (old) yield { dir: legacy, names: old };
}

function* migrationSnapshots(ctx, io) {
  const prefix = ctx.roleId + ".";
  for (const { dir, names } of backupDirectoryEntries(ctx, io)) {
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      const temporary = BACKUP_TEMP_NAME.test(suffix);
      if (temporary || BACKUP_NAME.test(suffix)) yield { file: path.join(dir, name), temporary };
    }
  }
}

function* migrationDirectories({ fs, memoryDir, roleId }) {
  const prefix = roleId + ".";
  for (const name of fs.readdirSync(memoryDir)) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (STAGING_NAME.test(suffix)) yield { directory: path.join(memoryDir, name), staging: true };
    else if (ORPHAN_NAME.test(suffix)) yield { directory: path.join(memoryDir, name), staging: false };
  }
}

function checkedBackup(ctx, kind, hash, bytes, date, stage) {
  const { fs, memoryDir, roleId } = ctx;
  const dir = backupRoot(memoryDir);
  const prefix = roleId + "." + kind + "-";
  for (const { file, temporary } of migrationSnapshots(ctx)) {
    if (temporary || !path.basename(file).startsWith(prefix)) continue;
    const stat = lstat(fs, file);
    if (!stat?.isFile() || (bytes && stat.size !== bytes.length)) continue;
    const saved = fs.readFileSync(file);
    if (sha256(saved) === hash) return saved;
  }
  if (!bytes) return null;
  const file = nextName(fs, path.join(dir, prefix + stamp(date)), ".json");
  if (stage) {
    stage(file, bytes);
    return bytes;
  }
  if (!requireBackupDirectory(fs, dir)) fs.mkdirSync(dir);
  const tmp = file + "." + randomBytes(6).toString("hex") + ".tmp";
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx" });
    if (sha256(fs.readFileSync(tmp)) !== hash || lstat(fs, file)) stop("BACKUP_FAILED");
    fs.renameSync(tmp, file);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* Keep the backup error. */ }
  }
}

function backupSource(ctx, kind, snapshot, date) {
  try {
    checkedBackup(ctx, kind, snapshot.hash, snapshot.bytes, date);
  } catch {
    stop("BACKUP_FAILED");
  }
}

function backupLegacyMemory({ memoryDir, roleId }, source) {
  const ctx = { fs: nodeFs, memoryDir: nodeFs.realpathSync.native(memoryDir), roleId, source };
  const snapshot = readSource(ctx);
  backupSource(ctx, "pre-v2", snapshot, iso(new Date()));
  verifySource(ctx, snapshot.hash);
}

function stageRedactedLegacyBackup({ memoryDir, roleId }, bytes, stage) {
  const ctx = { fs: nodeFs, memoryDir: nodeFs.realpathSync.native(memoryDir), roleId };
  checkedBackup(ctx, "pre-v2", sha256(bytes), bytes, iso(new Date()), stage);
}

function cleanBackupTemps(ctx, mode) {
  const { fs } = ctx;
  const cleanupErrors = [];
  function attempt(file, step, operation) {
    try {
      return operation();
    } catch (error) {
      if (mode === "strict") {
        if (step === "removeCandidate") stop("CLEANUP_FAILED");
        throw error;
      }
      cleanupErrors.push({ file, step, code: error?.code ?? "CLEANUP_FAILED" });
      return undefined;
    }
  }

  const copies = migrationSnapshots(ctx, {
    probe: dir => attempt(dir, "probeDirectory", () => lstat(fs, dir))?.isDirectory(),
    list: dir => attempt(dir, "listDirectory", () => fs.readdirSync(dir)),
  });
  for (const { file, temporary } of copies) {
    if (!temporary || !attempt(file, "checkCandidate", () => lstat(fs, file))?.isFile()) continue;
    attempt(file, "removeCandidate", () => fs.rmSync(file, { force: true }));
  }
  return cleanupErrors;
}

function nextName(fs, base, extension = "") {
  let name = base + extension;
  for (let n = 2; lstat(fs, name); n++) name = base + "-" + n + extension;
  return name;
}

function readManifest(fs, root, name) {
  const file = path.join(root, name);
  const stat = lstat(fs, file);
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) stop("UNSAFE_PATH");
  const published = name === MANIFEST;
  if (!stat.isFile()) {
    if (published) stop("INVALID_MANIFEST");
    return undefined;
  }
  try {
    return JSON.parse(utf8.decode(fs.readFileSync(file)));
  } catch (error) {
    if (published) stop("INVALID_MANIFEST");
    if (error instanceof SyntaxError || error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return undefined;
    throw error;
  }
}

function isFutureManifest(manifest) {
  return Number.isInteger(manifest?.version) && manifest.version > VERSION;
}

function isComplete(manifest, sourceName) {
  if (manifest?.version !== VERSION || manifest.state !== "complete" || manifest.migratedFrom !== sourceName ||
      !isFactId(manifest.sourceSha256) || !canonicalDate(manifest.migratedAt)) return false;
  if (("legacyFactIds" in manifest || "legacyMissingIds" in manifest) &&
      (!validIds(manifest.legacyFactIds) || !validIds(manifest.legacyMissingIds))) return false;
  if ("legacyUnsupportedIds" in manifest && !validIds(manifest.legacyUnsupportedIds)) return false;
  if (!("pendingLegacySync" in manifest)) return true;
  const plan = manifest.pendingLegacySync;
  return Boolean(plan && isFactId(plan.sourceSha256) && Number.isSafeInteger(plan.firstNumber) &&
    plan.firstNumber >= 1 && plan.firstNumber <= Number.MAX_SAFE_INTEGER - LIMITS.fileCount &&
    typeof plan.title === "string" && (!("reimportedFactIds" in plan) || validIds(plan.reimportedFactIds)));
}

function paths(options) {
  const { memoryDir, roleId, now = () => new Date(), log = console.warn } = options ?? {};
  const fs = options?.fs ?? nodeFs;
  if (typeof memoryDir !== "string" || !memoryDir || !isSafePackId(roleId)) {
    stop("INVALID_INPUT");
  }
  try { resolveInside(memoryDir, roleId); } catch { stop("INVALID_INPUT"); }
  if (!lstat(fs, memoryDir)) stop("MISSING_SOURCE");
  // The caller supplies the trust boundary. Only that root may be redirected.
  const real = fs.realpathSync.native(memoryDir);
  if (!lstat(fs, real)?.isDirectory()) stop("INVALID_INPUT");
  const stableRoot = path.join(real, roleId);
  const existing = lstat(fs, stableRoot);
  if (existing && !existing.isDirectory()) stop("DESTINATION_EXISTS");
  const generation = fs === nodeFs && generationRoot(real, roleId);
  const root = generation || stableRoot;
  const destination = generation ? lstat(fs, root) : existing;
  // Existing v2 manifests retain the logical legacy filename when the live JSON uses a separate filename.
  const sourceName = roleId + ".json";
  const source = generation ? isolatedMemoryPath(generation, roleId) : legacyMemorySourcePath(real, roleId, fs);
  return { fs, memoryDir: real, roleId, sourceName, root, stableRoot, generation, destination, source, now, log };
}

function parseSource(bytes, file) {
  try { return parseMemory(utf8.decode(bytes), file); } catch { return null; }
}

function readSource({ fs, source }) {
  const stat = lstat(fs, source);
  if (!stat) stop("MISSING_SOURCE");
  if (!stat.isFile()) stop("CORRUPT_SOURCE");
  const bytes = fs.readFileSync(source);
  const memory = parseSource(bytes, source);
  if (memory === undefined) stop("MISSING_SOURCE");
  if (!memory) stop("CORRUPT_SOURCE");
  return { bytes, hash: sha256(bytes), facts: memory.facts };
}

function verifySource({ fs, source }, expected) {
  if (!lstat(fs, source)?.isFile() || sha256(fs.readFileSync(source)) !== expected) stop("SOURCE_CHANGED");
}

function iso(time) {
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) stop("INVALID_INPUT");
  return date.toISOString();
}

function failure(error) {
  return error instanceof MigrationError ? error.message : "IO_ERROR";
}

function preserveOrphan(ctx, orphans) {
  const { fs, root, now } = ctx;
  if (lstat(fs, path.join(root, MANIFEST))) stop("DESTINATION_EXISTS");
  archiveMixedLegacyBackups(ctx);
  const orphan = nextName(fs, root + ".orphan-" + stamp(iso(now())));
  fs.renameSync(root, orphan);
  orphans.push(orphan);
  ctx.log("Memory migration preserved an orphan directory", orphan);
}

function isLegacyBackupDirectory({ fs, roleId, root, destination }) {
  return roleId === "backups" && destination &&
    ![MANIFEST, PENDING_MANIFEST, "files", "history"].some(name => lstat(fs, path.join(root, name)));
}

function nextLegacyArchive({ fs, memoryDir }) {
  const dir = backupRoot(memoryDir);
  if (!requireBackupDirectory(fs, dir)) fs.mkdirSync(dir);
  return nextName(fs, path.join(dir, "legacy"));
}

function archiveMixedLegacyBackups(ctx) {
  const { fs, root, roleId } = ctx;
  if (roleId !== "backups") return;
  // An older mixed directory may still hold backups for other roles.
  const legacy = fs.readdirSync(root).filter(name => {
    const dot = name.indexOf(".");
    if (dot === -1 || !isSafePackId(name.slice(0, dot))) return false;
    const kind = name.slice(dot + 1);
    return BACKUP_NAME.test(kind) || BACKUP_TEMP_NAME.test(kind);
  });
  if (!legacy.length) return;
  const archive = nextLegacyArchive(ctx);
  fs.mkdirSync(archive);
  for (const name of legacy) fs.renameSync(path.join(root, name), path.join(archive, name));
}

function writeStagedFiles(fs, staged, files, expected) {
  const dir = path.join(staged, "files");
  fs.mkdirSync(dir);
  for (const [name, text] of files) fs.writeFileSync(path.join(dir, name), text, { flag: "wx" });
  verifyFiles(fs, staged, files, expected);
}

function completeManifest(sourceName, source, migratedAt) {
  return {
    version: VERSION, migratedFrom: sourceName, sourceSha256: source.hash, migratedAt, state: "complete",
    legacyFactIds: [...new Set(source.facts.map(factIdForFact))], legacyMissingIds: [],
  };
}

// Synchronous, for the application's single writer. A staged manifest names the
// backup and allows retry after a crash between the two publication renames.
function migrateRoleMemory(options) {
  let staged;
  let result;
  let ctx;
  const orphans = [];
  try {
    ctx = paths(options);
    const { fs, memoryDir, roleId, root, sourceName, now } = ctx;
    const legacyOnly = isLegacyBackupDirectory(ctx);
    const destination = legacyOnly ? undefined : ctx.destination;
    const legacySource = legacyOnly ? readSource(ctx) : undefined;
    const manifest = destination ? readManifest(fs, root, MANIFEST) : undefined;
    if (isFutureManifest(manifest)) stop("MANIFEST_VERSION");
    if (manifest !== undefined && !isComplete(manifest, sourceName)) stop("INVALID_MANIFEST");
    if (ctx.generation && !manifest) stop("INVALID_MANIFEST");
    if (manifest !== undefined) {
      const cleanupErrors = cleanBackupTemps(ctx, "bestEffort");
      const complete = outcome("skipped", "COMPLETE");
      return cleanupErrors.length ? { ...complete, cleanupErrors } : complete;
    }
    // A cleared or never-used legacy file has no facts to migrate. Leave it
    // empty until the first remember so a post-clear reload creates no backup.
    if (!destination && options.skipEmpty && (legacySource ?? readSource(ctx)).facts.length === 0) {
      return outcome("skipped", "EMPTY_SOURCE");
    }
    cleanBackupTemps(ctx, "strict");
    const prefix = roleId + ".";
    for (const { directory, staging } of migrationDirectories(ctx)) {
      if (staging && lstat(fs, directory)?.isDirectory()) {
        try { fs.rmSync(directory, { recursive: true, force: true }); }
        catch { stop("CLEANUP_FAILED"); }
      }
    }
    const pending = destination ? readManifest(fs, root, PENDING_MANIFEST) : undefined;
    if (isFutureManifest(pending)) stop("MANIFEST_VERSION");
    const canResume = isComplete(pending, sourceName);
    if (destination && !canResume) preserveOrphan(ctx, orphans);
    const source = legacySource ?? readSource(ctx);
    let resume = canResume && pending.sourceSha256 === source.hash;
    if (canResume && !resume) preserveOrphan(ctx, orphans);
    const migratedAt = resume ? pending.migratedAt : iso(now());
    backupSource(ctx, "pre-v2", source, migratedAt);
    const { files, expected, counts } = buildFiles(source.facts);
    if (resume) {
      try { verifyFiles(fs, root, files, expected); }
      catch (error) {
        if (failure(error) !== "VERIFICATION_FAILED") throw error;
        preserveOrphan(ctx, orphans);
        resume = false;
      }
    }
    if (!resume) {
      staged = fs.mkdtempSync(path.join(memoryDir, prefix + "migrating-" + stamp(migratedAt) + "-"));
      writeStagedFiles(fs, staged, files, expected);
    }
    verifySource(ctx, source.hash);
    if (staged) {
      const next = completeManifest(sourceName, source, migratedAt);
      fs.writeFileSync(path.join(staged, PENDING_MANIFEST), JSON.stringify(next) + "\n", { flag: "wx" });
      if (legacyOnly && isLegacyBackupDirectory(ctx)) fs.renameSync(root, nextLegacyArchive(ctx));
      if (lstat(fs, root)) stop("DESTINATION_EXISTS");
      fs.renameSync(staged, root);
      staged = null;
    }
    fs.renameSync(path.join(root, PENDING_MANIFEST), path.join(root, MANIFEST));
    result = outcome("migrated", null, counts);
  } catch (error) {
    const reason = failure(error);
    result = outcome(reason === "MISSING_SOURCE" ? "skipped" : "failed", reason);
  } finally {
    if (staged) {
      try { ctx.fs.rmSync(staged, { recursive: true, force: true }); }
      catch { result = outcome("failed", "CLEANUP_FAILED"); }
    }
  }
  return orphans.length ? { ...result, orphans } : result;
}

function canonicalDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && iso(value) === value;
}

function legacyState(ctx, manifest, source) {
  if ("legacyFactIds" in manifest) return manifest;
  // The pilot v2 manifest recorded the original SHA but did not track fact IDs.
  const backup = source.hash === manifest.sourceSha256 ? null : checkedBackup(ctx, "pre-v2", manifest.sourceSha256);
  const baseline = source.hash === manifest.sourceSha256 ? source.facts : backup && parseSource(backup)?.facts;
  if (!baseline) stop("LEGACY_BASELINE_UNAVAILABLE");
  return { ...manifest, legacyFactIds: [...new Set(baseline.map(factIdForFact))], legacyMissingIds: [] };
}

function legacyDelta(manifest, facts) {
  const current = new Map();
  const unsupported = new Set();
  for (const fact of facts) {
    if (UNSUPPORTED_FACT.test(fact)) {
      // UTF-8 would replace an isolated surrogate and conflate it with U+FFFD.
      unsupported.add(sha256(Buffer.from(fact, "utf16le")));
      continue;
    }
    const id = factIdForFact(fact);
    if (!current.has(id)) current.set(id, fact);
  }
  const known = new Set(manifest.legacyFactIds);
  const missing = new Set(manifest.legacyMissingIds);
  return {
    current, known, missing, unsupported,
    absent: [...known].filter((id) => !current.has(id)),
    restored: [...missing].filter((id) => current.has(id)),
  };
}

function matchingFactIds(store, candidates) {
  const matched = new Set();
  for (const text of store.readFiles()) {
    for (const { fact } of factBlocks(text)) {
      if (fact === null) continue;
      const id = factIdForFact(fact);
      if (candidates.has(id)) matched.add(id);
    }
  }
  return matched;
}

function firstImportNumber({ fs, root }) {
  const dir = path.join(root, "files");
  if (!lstat(fs, dir)?.isDirectory()) stop("UNSAFE_PATH");
  let lastNumber = 0;
  for (const name of fs.readdirSync(dir)) {
    const number = Number(IMPORTED_NAME.exec(name)?.[1]);
    if (Number.isSafeInteger(number)) lastNumber = Math.max(lastNumber, number);
  }
  if (lastNumber > Number.MAX_SAFE_INTEGER - LIMITS.fileCount) stop("LIMIT_EXCEEDED");
  return lastNumber + 1;
}

function saveManifest({ fs, root }, manifest) {
  const file = path.join(root, MANIFEST);
  if (!lstat(fs, root)?.isDirectory() || !lstat(fs, file)?.isFile()) stop("UNSAFE_PATH");
  writeAtomic(file, JSON.stringify(manifest) + "\n");
}

function applyLegacySync(ctx, store, manifest, source, pending) {
  const { current, known, absent, missing, restored, unsupported } = legacyDelta(manifest, source.facts);
  // On resume the first imported file may already contain the restored bullet.
  // Reuse the original decision so file numbers and text remain identical.
  const candidates = new Set(pending ? absent : [...absent, ...restored]);
  const matched = candidates.size ? matchingFactIds(store, candidates) : new Set();
  const reimported = new Set(pending ? pending.reimportedFactIds : restored.filter((id) => !matched.has(id)));
  const added = [...current].filter(([id]) => !known.has(id) && (!missing.has(id) || reimported.has(id)))
    .map(([, fact]) => fact);
  const recorded = new Set(manifest.legacyUnsupportedIds);
  const unsupportedChanged = recorded.size !== unsupported.size || [...unsupported].some((id) => !recorded.has(id));
  if (added.length + absent.length + restored.length === 0 && !unsupportedChanged) {
    if (pending) stop("INVALID_MANIFEST");
    return { manifest, added: 0, files: 0 };
  }
  for (const id of restored) missing.delete(id);
  for (const id of absent) if (matched.has(id)) missing.add(id);
  const { pendingLegacySync, ...base } = manifest;
  const next = { ...base, legacyFactIds: [...current.keys()], legacyMissingIds: [...missing] };
  if (unsupportedChanged) next.legacyUnsupportedIds = [...unsupported];
  let files = 0;
  if (added.length) {
    const plan = pending ?? {
      sourceSha256: source.hash, firstNumber: firstImportNumber(ctx), title: importedTitle(),
      ...(reimported.size ? { reimportedFactIds: [...reimported] } : {}),
    };
    const imports = addImportedFiles(new Map(), added, plan.firstNumber, 0, plan.title);
    const result = store.importFiles(imports, pending ? undefined : () => {
      backupSource(ctx, "pre-sync", source, iso(ctx.now()));
      verifySource(ctx, source.hash);
      saveManifest(ctx, { ...manifest, pendingLegacySync: plan });
    });
    if (!result.ok) stop(result.code);
    files = imports.size;
  } else {
    if (pending) stop("INVALID_MANIFEST");
    verifySource(ctx, source.hash);
  }
  saveManifest(ctx, next);
  return { manifest: next, added: added.length, files };
}

// The caller serializes migration, sync and tool writes for each role.
function syncLegacyMemory(options) {
  try {
    const ctx = paths(options);
    const { fs, root, sourceName, destination } = ctx;
    let manifest = destination ? readManifest(fs, root, MANIFEST) : undefined;
    if (manifest === undefined || isFutureManifest(manifest)) return outcome("skipped", "INCOMPLETE");
    if (!isComplete(manifest, sourceName)) stop("INVALID_MANIFEST");
    let source;
    try { source = readSource(ctx); }
    catch (error) { return outcome("skipped", failure(error)); }
    if (ctx.generation && !isStaging(ctx.stableRoot)) {
      if (source.hash === manifest.sourceSha256 && !manifest.pendingLegacySync) return outcome("skipped", "UNCHANGED");
      return editRoleGeneration(options, false, publish => {
        const result = syncLegacyMemory(options);
        if (result.state === "synced") publish();
        return result;
      });
    }
    manifest = legacyState(ctx, manifest, source);
    const store = createMemoryStore(root);
    let added = 0;
    let files = 0;
    if ("pendingLegacySync" in manifest) {
      const plan = manifest.pendingLegacySync;
      const bytes = checkedBackup(ctx, "pre-sync", plan.sourceSha256);
      const memory = bytes && parseSource(bytes);
      if (!memory) stop("BACKUP_FAILED");
      const resumed = applyLegacySync(ctx, store, manifest, { facts: memory.facts }, plan);
      manifest = resumed.manifest;
      added = resumed.added;
      files = resumed.files;
    }
    const sync = applyLegacySync(ctx, store, manifest, source);
    if (sync.manifest === manifest && !added) return outcome("skipped", "UNCHANGED");
    return outcome("synced", null, {
      facts: added + sync.added, profile: 0, imported: added + sync.added, files: files + sync.files,
    });
  } catch (error) {
    const reason = failure(error);
    return outcome(reason === "MISSING_SOURCE" ? "skipped" : "failed", reason);
  }
}

function roleFiles(options) {
  if (!isSafePackId(options.roleId)) stop("INVALID_INPUT");
  if (!lstat(nodeFs, options.memoryDir)) return null;
  const ctx = paths(options);
  if (!ctx.destination) return null;
  const manifest = readManifest(ctx.fs, ctx.root, MANIFEST);
  if (manifest === undefined && (!ctx.generation || isStaging(ctx.stableRoot))) return null;
  if (!isComplete(manifest, ctx.sourceName)) stop("INVALID_MANIFEST");
  return { ctx, manifest, store: createMemoryStore(ctx.root) };
}

function hasPendingMigration({ memoryDir, roleId }) {
  if (!isSafePackId(roleId) || generationRoot(memoryDir, roleId)) return false;
  const root = path.join(memoryDir, roleId);
  return lstat(nodeFs, root)?.isDirectory() === true && Boolean(lstat(nodeFs, path.join(root, PENDING_MANIFEST)));
}

function completeStagedMigration(options, store) {
  const ctx = paths(options);
  const { fs, root, sourceName } = ctx;
  const pendingFile = path.join(root, PENDING_MANIFEST);
  if (!isStaging(ctx.stableRoot)) stop("INVALID_MANIFEST");
  const manifest = readManifest(fs, root, PENDING_MANIFEST);
  if (!isComplete(manifest, sourceName) || manifest.pendingLegacySync) stop("INVALID_MANIFEST");
  const source = readSource(ctx);
  if (source.hash !== manifest.sourceSha256) stop("SOURCE_CHANGED");
  if (!checkedBackup(ctx, "pre-v2", source.hash)) stop("BACKUP_FAILED");
  const { files, expected } = buildFiles(source.facts);
  verifyFiles(fs, root, files, expected);
  const file = path.join(root, MANIFEST);
  if (lstat(fs, file)) stop("DESTINATION_EXISTS");
  fs.renameSync(pendingFile, file);
  return { ctx, manifest, store };
}

function editRoleGeneration(options, activate, operation, requireCleanup = false) {
  const { memoryDir, roleId, legacyDerived } = options;
  return withGeneration({ memoryDir, roleId, activate, requireCleanup, legacyDerived,
    source: legacyMemorySourcePath(memoryDir, roleId),
    liveName: path.basename(isolatedMemoryPath(memoryDir, roleId)),
    prepare: reserveQuarantinedHistory,
    report: options.reportCorruptBackup,
    validate() {
      const role = roleFiles(options);
      if (!role) stop("INVALID_MANIFEST");
      readSource(role.ctx);
      for (const entry of role.store.fileEntries({ strict: true })) void entry;
      for (const entry of role.store.historyEntries()) void entry;
    },
  }, operation);
}

function planRoleFactIds({ ctx, manifest }, added, removed = new Set()) {
  if (manifest.pendingLegacySync) stop("PENDING_LEGACY_SYNC");
  const baseline = "legacyFactIds" in manifest ? manifest : legacyState(ctx, manifest, readSource(ctx));
  const next = {
    ...baseline,
    legacyFactIds: [...new Set([...baseline.legacyFactIds.filter(id => !removed.has(id)), ...added])],
    legacyMissingIds: baseline.legacyMissingIds.filter(id => !removed.has(id) && !added.includes(id)),
  };
  if (next.legacyUnsupportedIds) next.legacyUnsupportedIds = next.legacyUnsupportedIds.filter(id => !removed.has(id));
  return { file: path.join(ctx.root, MANIFEST), next };
}

function prepareRoleFactIds(role) {
  const { ctx, manifest } = role;
  const baseline = planRoleFactIds(role, []).next;
  return (added, removed = new Set()) => {
    const { next } = planRoleFactIds({ ctx, manifest: baseline }, added, removed);
    const changed = JSON.stringify(next) !== JSON.stringify(manifest);
    if (changed) saveManifest(ctx, next);
    try {
      if (JSON.stringify(readManifest(ctx.fs, ctx.root, MANIFEST)) !== JSON.stringify(next)) stop("MANIFEST_WRITE_UNCONFIRMED");
    } catch (error) {
      if (changed) saveManifest(ctx, manifest);
      throw error;
    }
    if (changed) return () => saveManifest(ctx, manifest);
  };
}

function backupLegacyForUndo({ ctx }) {
  const source = readSource(ctx);
  backupSource(ctx, "pre-sync", source, iso(ctx.now()));
  verifySource(ctx, source.hash);
  return source.bytes;
}

function stageMissingFactsAcknowledgement(tx, { ctx, manifest }, ids) {
  if (manifest.pendingLegacySync) stop("PENDING_LEGACY_SYNC");
  const next = { ...manifest, legacyMissingIds: manifest.legacyMissingIds.filter(id => !ids.has(id)) };
  tx.write(path.join(ctx.root, MANIFEST), JSON.stringify(next) + "\n");
}

function appendRememberedFact({ ctx, manifest, store }, fact) {
  if (manifest.pendingLegacySync) stop("PENDING_LEGACY_SYNC");
  const id = factIdForFact(fact);
  if (matchingFactIds(store, new Set([id])).size) return;
  const number = firstImportNumber(ctx);
  const lastPath = "/memories/imported-" + String(number - 1).padStart(3, "0") + ".md";
  const last = [...store.fileEntries()].find(entry => entry.path === lastPath);
  const entry = encodeFact(fact);
  if (last && [...factBlocks(last.text)].filter(block => block.fact !== null).length < FACTS_PER_FILE &&
      Buffer.byteLength(last.text + entry) <= LIMITS.fileBytes && last.text.endsWith("\n")) {
    store.rewriteFile(last.path, last.text, last.text + entry, { keepHistory: true });
  } else {
    const result = store.importFiles(addImportedFiles(new Map(), [fact], number));
    if (!result.ok) stop(result.code);
  }
}

function migrationBackupFiles({ memoryDir, roleId }) {
  if (!isSafePackId(roleId)) stop("INVALID_INPUT");
  if (!lstat(nodeFs, memoryDir)) return [];
  const prefix = roleId + ".";
  const real = nodeFs.realpathSync.native(memoryDir);
  const regularFile = file => {
    if (!lstat(nodeFs, file)?.isFile()) stop("UNSAFE_PATH");
    return file;
  };
  const snapshots = [...migrationSnapshots({ fs: nodeFs, memoryDir: real, roleId })].map(({ file }) => regularFile(file));
  const correctionPrefixes = new Set([prefix, escapeRoleIdCase(roleId) + "."]);
  const corrections = nodeFs.readdirSync(real).filter(name => [...correctionPrefixes].some(candidate =>
    name.startsWith(candidate) && CORRECTION_BACKUP.test(name.slice(candidate.length))));
  return [...snapshots, ...corrections.map(name => regularFile(path.join(real, name)))];
}

function unfinishedRoleDirectory(options) {
  if (!lstat(nodeFs, options.memoryDir)) return null;
  const ctx = paths(options);
  if (!ctx.destination || isLegacyBackupDirectory(ctx)) return null;
  return ["files", "history", PENDING_MANIFEST].some(name => lstat(ctx.fs, path.join(ctx.root, name))) ? ctx.root : null;
}

function migrationArchiveDirectories({ memoryDir, roleId }) {
  if (!isSafePackId(roleId)) stop("INVALID_INPUT");
  if (!lstat(nodeFs, memoryDir)) return [];
  const real = nodeFs.realpathSync.native(memoryDir);
  return [...migrationDirectories({ fs: nodeFs, memoryDir: real, roleId })]
    .map(({ directory }) => {
      if (!lstat(nodeFs, directory)?.isDirectory()) stop("UNSAFE_PATH");
      return directory;
    });
}

function clearRoleFiles(options) {
  if (!lstat(nodeFs, options.memoryDir)) return;
  const selected = paths(options);
  const ctx = { ...selected, root: selected.stableRoot, destination: lstat(nodeFs, selected.stableRoot) };
  const { root, destination } = ctx;
  if (isLegacyBackupDirectory(ctx)) return;
  if (destination) {
    archiveMixedLegacyBackups(ctx);
    preserveCorruptFiles(root, root, options.reportCorruptBackup);
    nodeFs.rmSync(root, { recursive: true });
  }
  if (lstat(nodeFs, root)) stop("CLEAR_UNCONFIRMED");
}

module.exports = { migrateRoleMemory, syncLegacyMemory, encodeFact, decodeFacts,
  roleFiles, hasPendingMigration, stageMissingFactsAcknowledgement,
  factBlocks, prepareRoleFactIds, backupLegacyForUndo, appendRememberedFact,
  migrationBackupFiles, cleanBackupTemps, clearRoleFiles, backupLegacyMemory, migrationArchiveDirectories,
  planRoleFactIds, stageRedactedLegacyBackup, completeStagedMigration, editRoleGeneration, unfinishedRoleDirectory };
