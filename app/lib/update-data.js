const { t } = require("./i18n");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CURRENT_SCHEMA = 1;
const MARKER = "data-schema.json";
const JOURNAL = "restore-journal.json";
const REASONS = new Set(["migration", "install", "pre-restore"]);
const RETAIN = 5;
let active = false;

function backupRoot(userData) {
  const data = path.resolve(userData);
  if (data === path.parse(data).root) throw new Error(t("updates.data.root_path"));
  return path.join(path.dirname(data), `${path.basename(data)}-backups`);
}

function stat(io, file) {
  try { return io.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function plainDirectory(io, file) {
  const info = stat(io, file);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error(t("updates.data.directory_invalid", { file }));
  return Boolean(info);
}

function readSchema(userData, io = fs) {
  if (!plainDirectory(io, userData)) return 0;
  const file = path.join(userData, MARKER), info = stat(io, file);
  if (!info) return 0;
  if (!info.isFile() || info.isSymbolicLink()) throw Object.assign(new Error(t("updates.data.schema_abnormal")), { code: "UPDATE_DATA_SCHEMA" });
  let value;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(io.readFileSync(file))); }
  catch { throw Object.assign(new Error(t("updates.data.schema_unreadable")), { code: "UPDATE_DATA_SCHEMA" }); }
  if (!value || !Number.isSafeInteger(value.schemaVersion) || value.schemaVersion < 0) {
    throw Object.assign(new Error(t("updates.data.schema_invalid")), { code: "UPDATE_DATA_SCHEMA" });
  }
  return value.schemaVersion;
}

function hashFile(io, file, buffer) {
  const hash = crypto.createHash("sha256");
  const fd = io.openSync(file, "r");
  try { for (;;) { const n = io.readSync(fd, buffer, 0, buffer.length, null); if (!n) break; hash.update(buffer.subarray(0, n)); } }
  finally { io.closeSync(fd); }
  return hash.digest("hex");
}

function scan(io, root) {
  const dirs = [], files = [];
  if (!plainDirectory(io, root)) return { dirs, files };
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  function walk(parent, relative) {
    for (const name of io.readdirSync(parent).sort()) {
      const file = path.join(parent, name), rel = relative ? `${relative}/${name}` : name;
      const info = io.lstatSync(file);
      if (info.isSymbolicLink()) throw new Error(t("updates.data.backup_link", { rel }));
      if (info.isDirectory()) { dirs.push(rel); walk(file, rel); }
      else if (info.isFile()) files.push({ path: rel, size: info.size, sha256: hashFile(io, file, buffer) });
      else throw new Error(t("updates.data.backup_special", { rel }));
    }
  }
  walk(root, "");
  return { dirs, files };
}

function copyTree(io, source, dest, entries) {
  io.mkdirSync(dest, { recursive: true });
  for (const dir of entries.dirs) io.mkdirSync(path.join(dest, ...dir.split("/")), { recursive: true });
  for (const item of entries.files) {
    const parts = item.path.split("/");
    const target = path.join(dest, ...parts);
    io.copyFileSync(path.join(source, ...parts), target, fs.constants.COPYFILE_EXCL);
  }
}

function sameTree(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function syncFile(io, file) {
  const fd = io.openSync(file, "r+");
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}
function stamp() { return new Date().toISOString().replace(/[-:.]/g, ""); }
function newName(schema, reason) { return `${stamp()}-schema${schema}-${reason}-${crypto.randomUUID()}`; }
function safeBackupName(name) { return /^\d{8}T\d{9}Z-schema\d+-(?:migration|install|pre-restore)-[0-9a-f-]{36}$/.test(name); }

function verifyBackup(io, folder) {
  if (!plainDirectory(io, folder)) throw new Error(t("updates.data.backup_missing"));
  const manifestFile = path.join(folder, "manifest.json"), info = stat(io, manifestFile);
  if (!info?.isFile() || info.isSymbolicLink()) throw new Error(t("updates.data.manifest_missing"));
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(io.readFileSync(manifestFile)));
  if (manifest.version !== 1 || !Number.isSafeInteger(manifest.schemaVersion) ||
      !REASONS.has(manifest.reason) || !Array.isArray(manifest.dirs) || !Array.isArray(manifest.files) ||
      !Number.isFinite(Date.parse(manifest.createdAt))) throw new Error(t("updates.data.manifest_invalid"));
  const expected = { dirs: manifest.dirs, files: manifest.files };
  if (!sameTree(scan(io, path.join(folder, "data")), expected)) throw new Error(t("updates.data.manifest_hash_mismatch"));
  if (readSchema(path.join(folder, "data"), io) !== manifest.schemaVersion) throw new Error(t("updates.data.manifest_schema_mismatch"));
  return manifest;
}

function listBackups({ userData, maxSchema = Infinity, io = fs }) {
  const root = backupRoot(userData);
  if (!plainDirectory(io, root)) return [];
  return io.readdirSync(root).filter(safeBackupName).sort().reverse().flatMap(name => {
    const folder = path.join(root, name);
    try {
      const manifest = verifyBackup(io, folder);
      return manifest.schemaVersion <= maxSchema ? [{ path: folder, appVersion: manifest.appVersion,
        schemaVersion: manifest.schemaVersion, createdAt: manifest.createdAt, reason: manifest.reason,
        fileCount: manifest.files.length, totalBytes: manifest.files.reduce((sum, file) => sum + file.size, 0) }] : [];
    }
    catch { return []; }
  });
}

function prune(io, userData, reason) {
  // Below the retention threshold no backup can be removed, even if all are valid.
  if (io.readdirSync(backupRoot(userData)).filter(safeBackupName).length <= RETAIN) return;
  const old = listBackups({ userData, io }).filter(entry => entry.reason === reason).slice(RETAIN);
  for (const entry of old) io.rmSync(entry.path, { recursive: true });
}

function sourceChanged() {
  return Object.assign(new Error(t("updates.data.backup_verify_failed")), { code: "UPDATE_SOURCE_CHANGED" });
}

function createBackupImpl({ userData, appVersion, reason, io }) {
  if (!REASONS.has(reason)) throw new Error(t("updates.data.reason_invalid"));
  const root = backupRoot(userData), schemaVersion = readSchema(userData, io);
  plainDirectory(io, root);
  io.mkdirSync(root, { recursive: true });
  const name = newName(schemaVersion, reason), partial = path.join(root, `.${name}.partial`), final = path.join(root, name);
  let entries;
  try {
    entries = scan(io, userData);
    copyTree(io, userData, path.join(partial, "data"), entries);
    const manifest = { version: 1, appVersion: String(appVersion || ""), schemaVersion,
      createdAt: new Date().toISOString(), reason, ...entries };
    const manifestFile = path.join(partial, "manifest.json");
    io.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), { flag: "wx" });
    syncFile(io, manifestFile);
    // verifyBackup hashes the entire copy against the on-disk manifest. Also bind
    // that manifest to our original scan, without hashing the copy twice.
    if (!sameTree(verifyBackup(io, partial), manifest)) {
      throw new Error(t("updates.data.backup_verify_failed"));
    }
    if (!sameTree(entries, scan(io, userData))) throw sourceChanged();
    io.renameSync(partial, final);
    if (reason !== "pre-restore") try { prune(io, userData, reason); } catch (_) { /* retain extra backup */ }
    return { path: final, manifest };
  } catch (error) {
    try { io.rmSync(partial, { recursive: true, force: true }); } catch (_) {}
    // A live save can change a file before copyTree even reaches it. Retry only
    // for a vanished source or confirmed drift, never for a bad copy alone.
    if (reason === "install" && !error.code && entries) {
      let changed = false;
      try { changed = !sameTree(entries, scan(io, userData)); } catch { /* keep original error */ }
      if (changed) throw sourceChanged();
    }
    if (reason === "install" && error.code === "ENOENT" && error.path?.startsWith(path.resolve(userData) + path.sep)) {
      throw sourceChanged();
    }
    throw error;
  }
}

function exclusive(fn) {
  if (active) throw new Error(t("updates.data.busy"));
  active = true;
  try { return fn(); } finally { active = false; }
}

function createBackup({ userData, appVersion, reason, io = fs }) {
  return exclusive(() => createBackupImpl({ userData, appVersion, reason, io }));
}

async function runBackupTask(task, options) {
  if (active) throw new Error(t("updates.data.busy"));
  active = true;
  try {
    const { Worker } = require("node:worker_threads");
    return await new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, "update-backup-worker.js"), {
        workerData: { task, options, language: require("./i18n").getLanguage() },
      });
      let reply, failure;
      worker.once("message", message => { reply = message; });
      worker.once("error", error => { failure = error; });
      // Hold the same lock used by restore/delete until the worker has stopped.
      worker.once("exit", code => {
        if (failure || code !== 0 || reply?.task !== task) reject(failure || new Error(t("updates.data.backup_verify_failed")));
        else if (reply.sourceChanged) reject(sourceChanged());
        else resolve(reply.result);
      });
    });
  } finally { active = false; }
}

function createInstallBackup({ userData, appVersion }) {
  return runBackupTask("install", { userData, appVersion });
}

async function recoverIfNeeded({ userData }) {
  // Normal starts need only two metadata checks, never a worker or a tree walk.
  if (plainDirectory(fs, backupRoot(userData)) && stat(fs, journalFile(userData))) {
    await runBackupTask("recover", { userData });
  }
}

function writeSchemaOne({ userData, appVersion, io = fs }) {
  if (readSchema(userData, io) !== 0) throw new Error(t("updates.data.migration_schema"));
  const staged = path.join(path.dirname(path.resolve(userData)), `.${path.basename(userData)}-schema-${crypto.randomUUID()}.tmp`);
  let fd;
  try {
    io.writeFileSync(staged, JSON.stringify({ schemaVersion: CURRENT_SCHEMA, appVersion, completedAt: new Date().toISOString() }), { flag: "wx" });
    fd = io.openSync(staged, "r+"); io.fsyncSync(fd); io.closeSync(fd); fd = undefined;
    io.mkdirSync(userData, { recursive: true });
    io.renameSync(staged, path.join(userData, MARKER));
  } finally {
    if (fd !== undefined) io.closeSync(fd);
    try { io.rmSync(staged, { force: true }); } catch (_) {}
  }
}

function readChatRows(io, file) {
  const bytes = io.readFileSync(file);
  let raw;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error(t("updates.data.chat_format")); }
  let depth = 0, quoted = false, escape = false, end = -1;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted) { if (escape) escape = false; else if (c === "\\") escape = true; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) throw new Error(t("updates.data.chat_format"));
  const first = JSON.parse(raw.slice(0, end));
  const rows = Array.isArray(first.messages) ? first.messages.slice() : [first];
  for (const line of raw.slice(end).split("\n")) if (line.trim()) rows.push(JSON.parse(line));
  if (!rows.every(row => row && typeof row.role === "string" && typeof row.text === "string" && typeof row.at === "string")) {
    throw new Error(t("updates.data.chat_fields"));
  }
  return rows;
}

function exportNewChats(io, root, snapshot, backup, id) {
  const final = path.join(root, `${stamp()}-new-chats-${id}`), partial = `${final}.partial`;
  const notes = [t("updates.data.export_source", { path: snapshot.path }), t("updates.data.export_version", { version: snapshot.manifest.appVersion }), t("updates.data.export_time", { date: new Date().toISOString() })];
  try {
    io.mkdirSync(partial);
    const cardsFile = path.join(snapshot.path, "data", "characters.json"), names = new Map();
    if (stat(io, cardsFile)?.isFile()) try {
      for (const row of JSON.parse(io.readFileSync(cardsFile, "utf8")).cards || []) {
        const name = row?.card?.data?.name;
        if (typeof name === "string" && name.trim()) names.set(row.id, name);
      }
    } catch (_) { notes.push(t("updates.data.export_cards_unreadable")); }
    const chats = path.join(snapshot.path, "data", "chats");
    if (plainDirectory(io, chats)) for (const file of io.readdirSync(chats).filter(name => name.endsWith(".json")).sort()) {
      const idName = file.slice(0, -5), roleName = names.get(idName) || idName;
      let rows;
      try {
        rows = readChatRows(io, path.join(chats, file));
        if (rows.some(row => !Number.isFinite(Date.parse(row.at)))) throw new Error(t("updates.data.chat_date"));
        rows = rows.filter(row => Date.parse(row.at) > Date.parse(backup.createdAt));
        const dates = rows.map(row => new Date(row.at));
        if (dates.some(date => Number.isNaN(date.getTime()))) throw new Error(t("updates.data.chat_date"));
      } catch (error) {
        if (error.code) throw error;
        rows = []; notes.push(t("updates.data.export_chat_failed", { file, error: error.message }));
      }
      if (!rows?.length) continue;
      const dates = rows.map(row => new Date(row.at));
      const safe = roleName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 55) || idName;
      const label = `${safe}-${dates[0].toISOString().slice(0, 10)}-${dates.at(-1).toISOString().slice(0, 10)}-${crypto.createHash("sha256").update(idName).digest("hex").slice(0, 6)}.md`;
      const lines = rows.map(row => {
        const date = new Date(row.at), when = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
        return t("updates.data.export_line", { date: when, speaker: row.role === "user" ? t("updates.data.export_you") : roleName,
          text: row.text.replace(/\r?\n/g, "\\n") });
      });
      io.writeFileSync(path.join(partial, label), lines.join("\n") + "\n", { flag: "wx" });
    }
    io.writeFileSync(path.join(partial, "README.txt"), notes.join("\n") + "\n", { flag: "wx" });
    io.renameSync(partial, final);
    return final;
  } catch (error) { try { io.rmSync(partial, { recursive: true, force: true }); } catch (_) {} throw error; }
}

function transactionPaths(userData, id) {
  const data = path.resolve(userData), parent = path.dirname(data), base = path.basename(data);
  return { data, stage: path.join(parent, `.${base}.restore-stage-${id}`), hold: path.join(parent, `.${base}.restore-hold-${id}`) };
}

function journalFile(userData) { return path.join(backupRoot(userData), JOURNAL); }
function writeJournal(io, userData, record) {
  const file = journalFile(userData), temp = `${file}.${crypto.randomUUID()}.tmp`;
  try { io.writeFileSync(temp, JSON.stringify(record), { flag: "wx" }); syncFile(io, temp); io.renameSync(temp, file); }
  finally { try { io.rmSync(temp, { force: true }); } catch (_) {} }
}

function recoverRestore({ userData, io = fs }) {
  plainDirectory(io, backupRoot(userData));
  const file = journalFile(userData), info = stat(io, file);
  if (!info) return false;
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(t("updates.data.journal_corrupt"));
  let record;
  try { record = JSON.parse(io.readFileSync(file, "utf8")); } catch { throw new Error(t("updates.data.journal_corrupt")); }
  if (record.version !== 1 || !/^[0-9a-f-]{36}$/.test(record.id) ||
      !safeBackupName(record.backupName) || !safeBackupName(record.snapshotName)) {
    throw new Error(t("updates.data.journal_invalid"));
  }
  const { data, stage, hold } = transactionPaths(userData, record.id);
  const old = plainDirectory(io, hold), live = plainDirectory(io, data);
  const matches = (name, tree = data) => {
    const manifest = verifyBackup(io, path.join(backupRoot(userData), name));
    return sameTree(scan(io, tree), { dirs: manifest.dirs, files: manifest.files });
  };
  // The portable write probe can recreate an empty user directory between
  // the two renames. Only roll back a verified, still uncommitted swap.
  if (old && (!live || (plainDirectory(io, stage) && io.readdirSync(data).length === 0))) {
    if (!matches(record.snapshotName, hold)) throw new Error(t("updates.data.state_unknown"));
    if (live) io.rmdirSync(data); // Non-recursive: fail closed if a file appeared.
    io.renameSync(hold, data);
  } else if (old && live) {
    if (!matches(record.backupName)) throw new Error(t("updates.data.state_unknown"));
    io.rmSync(hold, { recursive: true });
  } else if (!live) throw new Error(t("updates.data.state_missing"));
  else if (!matches(record.backupName) && !matches(record.snapshotName)) throw new Error(t("updates.data.state_unknown"));
  if (stat(io, stage)) io.rmSync(stage, { recursive: true });
  io.rmSync(file);
  return true;
}

function restoreBackup({ userData, backupPath, appVersion, supportedSchema = CURRENT_SCHEMA, io = fs }) {
  return exclusive(() => {
    recoverRestore({ userData, io });
    const root = backupRoot(userData), selected = path.resolve(backupPath);
    if (path.dirname(selected) !== root || !safeBackupName(path.basename(selected))) throw new Error(t("updates.data.backup_path"));
    const backup = verifyBackup(io, selected);
    if (backup.schemaVersion > supportedSchema) throw new Error(t("updates.data.backup_schema"));
    const snapshot = createBackupImpl({ userData, appVersion, reason: "pre-restore", io });
    const id = crypto.randomUUID(), { data, stage, hold } = transactionPaths(userData, id);
    const exported = exportNewChats(io, root, snapshot, backup, id);
    try {
      copyTree(io, path.join(selected, "data"), stage, { dirs: backup.dirs, files: backup.files });
      if (!sameTree(scan(io, stage), { dirs: backup.dirs, files: backup.files })) throw new Error(t("updates.data.restore_verify_failed"));
      writeJournal(io, userData, { version: 1, id, backupName: path.basename(selected), snapshotName: path.basename(snapshot.path) });
      try {
        io.renameSync(data, hold);
        io.renameSync(stage, data);
      } catch (error) {
        if (!stat(io, data) && stat(io, hold)) try { io.renameSync(hold, data); } catch (_) {}
        throw error;
      }
      let verified = false;
      try { verified = sameTree(scan(io, data), { dirs: backup.dirs, files: backup.files }); } catch (_) {}
      if (!verified) {
        try { io.renameSync(data, stage); io.renameSync(hold, data); } catch (_) {}
        throw new Error(t("updates.data.restore_state_invalid"));
      }
      // A verified swap may still have cleanup work. The startup gate must
      // finish that work before allowing business writes to this data tree.
      let cleanupPending = false;
      try { recoverRestore({ userData, io }); } catch (_) { cleanupPending = true; }
      return { restored: true, cleanupPending, snapshot: snapshot.path, exported, backup: selected };
    } catch (error) {
      if (!stat(io, hold)) { try { io.rmSync(stage, { recursive: true, force: true }); } catch (_) {} }
      throw error;
    }
  });
}

function deleteAllBackups({ userData, io = fs }) {
  return exclusive(() => {
    const root = backupRoot(userData);
    if (!plainDirectory(io, root)) { io.mkdirSync(root, { recursive: true }); return { deleted: [], failed: [] }; }
    if (stat(io, journalFile(userData))) throw new Error(t("updates.data.backup_delete_blocked"));
    const deleted = [], failed = [];
    for (const name of io.readdirSync(root)) {
      try { io.rmSync(path.join(root, name), { recursive: true, force: true }); deleted.push(name); }
      catch (_) { failed.push(name); }
    }
    return { deleted, failed };
  });
}

module.exports = { CURRENT_SCHEMA, backupRoot, readSchema, createBackup, createInstallBackup, isBusy: () => active, listBackups,
  recoverIfNeeded,
  backupForMigration: options => runBackupTask("migration", options),
  findCompatibleBackup: options => runBackupTask("find", options),
  restoreInBackground: options => runBackupTask("restore", options),
  deleteInBackground: options => runBackupTask("delete", options),
  restoreBackup, deleteAllBackups, recoverRestore, writeSchemaOne };
