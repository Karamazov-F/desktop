const promptConfig = require("./prompt-config");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Worker, isMainThread } = require("node:worker_threads");
const { ensureDir, memoryDir } = require("./paths");
const { isSafePackId, escapeRoleIdCase } = require("./safe-path");
const { legacyContextRole, isLegacyContextFilename, isOwnedLegacyCheckpoint, isAmbiguousLegacyCheckpoint, contextCopies,
  isOwnedContextBackup, stageContextClears, standaloneContextFile } =
  require("./chat-context-storage");
const durable = require("./durable-json");
const memoryDisplay = require("./memory-display");
const { t } = require("./i18n");
const { atomicTemps, runMemoryTransaction } = require("./memory-transaction");
const { generationRoot, generationBackupDirectory } = require("./memory-generation");

const MAX_SOURCES = 32;
const MAX_SOURCE_FIELD_LEN = 256;
const FORBIDDEN_FACT_SOURCE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let onCorrupt = () => {};
const addressPromptSeen = new Set();
const asyncLoads = new Map();
const memoryRevisions = new Map();

function setCorruptNotice(fn) {
  onCorrupt = typeof fn === "function" ? fn : () => {};
  memoryDisplay.setNotice(fn);
}

function isolatedMemoryPath(dir, packId) {
  // A dot cannot occur in a legacy checkpoint's role ID. Escape the entire
  // legacy filename namespace with that delimiter and keep old data readable.
  const extension = isLegacyContextFilename(`${packId}.json`) ? ".memory.json" : ".json";
  return path.join(dir, escapeRoleIdCase(packId) + extension);
}

function legacyMemorySourcePath(dir, packId, io = fs) {
  const legacy = path.join(dir, `${packId}.json`);
  const isolated = isolatedMemoryPath(dir, packId);
  return isolated !== legacy && io.lstatSync(isolated, { throwIfNoEntry: false }) ? isolated : legacy;
}

function packMemoryPath(userData, packId) {
  const dir = memoryDir(userData);
  const generation = generationRoot(dir, packId);
  return generation ? isolatedMemoryPath(generation, packId) : legacyMemorySourcePath(dir, packId);
}

function memoryKey(userData, packId) {
  const file = path.resolve(isolatedMemoryPath(memoryDir(userData), packId));
  return process.platform === "win32" ? file.toLowerCase() : file;
}

function memoryRevision(userData, packId) {
  return memoryRevisions.get(memoryKey(userData, packId)) || 0;
}

function invalidateMemoryReads(userData, packId) {
  const key = memoryKey(userData, packId);
  memoryRevisions.set(key, (memoryRevisions.get(key) || 0) + 1);
}

function emptyMemory() {
  return { facts: [], rounds: [], summary: "", updatedAt: null };
}

function hasControlChars(text) {
  return /[\x00-\x1f\x7f]/.test(text);
}

function isValidEventDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function memorySourceInvalid(message) {
  const err = new Error(message || t("memory.error.source_invalid"));
  err.code = "MEMORY_SOURCE_INVALID";
  return err;
}

function factIdForFact(factText) {
  const canonical = String(factText).trim().toLowerCase();
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

function sourceEntryKey(entry) {
  return `${entry.source_ref}\0${entry.turn_id}\0${entry.event_date}`;
}

function normalizeSourceEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw memorySourceInvalid();
  }
  const sourceRef = raw.source_ref;
  const turnId = raw.turn_id;
  const eventDate = raw.event_date;
  if (
    typeof sourceRef !== "string" ||
    !sourceRef.trim() ||
    sourceRef.length > MAX_SOURCE_FIELD_LEN ||
    hasControlChars(sourceRef)
  ) {
    throw memorySourceInvalid();
  }
  if (
    typeof turnId !== "string" ||
    !turnId.trim() ||
    turnId.length > MAX_SOURCE_FIELD_LEN ||
    hasControlChars(turnId)
  ) {
    throw memorySourceInvalid();
  }
  if (!isValidEventDate(eventDate)) {
    throw memorySourceInvalid();
  }
  return {
    source_ref: sourceRef.trim(),
    turn_id: turnId.trim(),
    event_date: eventDate,
  };
}

function validateSourcesList(sources) {
  if (!Array.isArray(sources)) throw memorySourceInvalid();
  if (sources.length > MAX_SOURCES) throw memorySourceInvalid();
  return sources.map((entry) => normalizeSourceEntry(entry));
}

function mergeSourceEntries(existing, added) {
  const merged = new Map();
  for (const entry of existing || []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (
      typeof entry.source_ref !== "string" ||
      typeof entry.turn_id !== "string" ||
      typeof entry.event_date !== "string"
    ) {
      continue;
    }
    merged.set(sourceEntryKey(entry), {
      source_ref: entry.source_ref,
      turn_id: entry.turn_id,
      event_date: entry.event_date,
    });
  }
  for (const entry of added) {
    merged.set(sourceEntryKey(entry), entry);
  }
  return [...merged.values()];
}

function isPlainObject(value) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function sanitizeStoredSourceEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const sourceRef = raw.source_ref;
    const turnId = raw.turn_id;
    const eventDate = raw.event_date;
    if (
      typeof sourceRef !== "string" ||
      !sourceRef.trim() ||
      sourceRef.length > MAX_SOURCE_FIELD_LEN ||
      hasControlChars(sourceRef) ||
      typeof turnId !== "string" ||
      !turnId.trim() ||
      turnId.length > MAX_SOURCE_FIELD_LEN ||
      hasControlChars(turnId) ||
      !isValidEventDate(eventDate)
    ) {
      continue;
    }
    const entry = {
      source_ref: sourceRef.trim(),
      turn_id: turnId.trim(),
      event_date: eventDate,
    };
    const key = sourceEntryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function pruneFactSources(factSources, facts) {
  if (!isPlainObject(factSources)) return undefined;
  const allowedIds = facts && new Set(facts.map(factIdForFact));
  const next = {};
  for (const key of Object.keys(factSources)) {
    if (FORBIDDEN_FACT_SOURCE_KEYS.has(key)) continue;
    if (allowedIds ? !allowedIds.has(key) : !/^[a-f0-9]{64}$/.test(key)) continue;
    const sanitized = sanitizeStoredSourceEntries(factSources[key]);
    if (sanitized.length) next[key] = sanitized;
  }
  return Object.keys(next).length ? next : undefined;
}

const FUTURE_CHECKPOINT = Symbol("future checkpoint");

function decodeMemory(text, file) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const contextRole = file && legacyContextRole(file, raw);
  if (contextRole && isOwnedLegacyCheckpoint(raw, contextRole)) return undefined;
  if (file && isAmbiguousLegacyCheckpoint(file, raw)) {
    return Number.isInteger(raw.schema) && raw.schema > 1 ? FUTURE_CHECKPOINT : null;
  }
  if (
    (raw.facts != null && !Array.isArray(raw.facts)) ||
    (raw.rounds != null && !Array.isArray(raw.rounds)) ||
    (raw.summary != null && typeof raw.summary !== "string")
  ) {
    return null;
  }
  const facts = Array.isArray(raw.facts) ? raw.facts.map(String).filter(Boolean) : [];
  const parsed = {
    ...raw,
    facts,
    rounds: Array.isArray(raw.rounds) ? raw.rounds : [],
    summary: typeof raw.summary === "string" ? raw.summary : "",
    updatedAt: raw.updatedAt || null,
  };
  const pruned = pruneFactSources(raw.factSources, facts);
  if (pruned) parsed.factSources = pruned;
  else delete parsed.factSources;
  const indexedSources = pruneFactSources(raw.indexedFactSources);
  if (indexedSources) parsed.indexedFactSources = indexedSources;
  else delete parsed.indexedFactSources;
  return parsed;
}

function parseMemory(text, file) {
  const value = decodeMemory(text, file);
  return value === FUTURE_CHECKPOINT ? null : value;
}

function notify(text, key) {
  try {
    onCorrupt(text, key);
  } catch {
    console.warn("corrupt file notice failed");
  }
}

function unconfirmedClear() {
  const err = new Error(t("memory.error.clear_unconfirmed"));
  err.code = "MEMORY_UNCONFIRMED";
  return err;
}

function readMemoryFile(file) {
  if (!fs.existsSync(file)) return { missing: true };
  const decoded = durable.readDecoded(file);
  if (!decoded.ok) return { corrupt: true };
  const value = decodeMemory(decoded.text, file);
  if (value === undefined) return { missing: true };
  if (value === FUTURE_CHECKPOINT) return { corrupt: true, futureCheckpoint: true };
  if (!value) return { corrupt: true };
  return { value };
}

function settleCorrupt(file) {
  try {
    const directory = generationBackupDirectory(file);
    const backup = durable.quarantine(file, directory);
    if (directory) reportCorruptBackup(backup);
    else notify(t("memory.recovery.backed_up"), backup);
    return true;
  } catch (err) {
    if (!durable.isWriteHeld(file)) throw err;
    notify(t("memory.recovery.backup_failed"), `memory-unsaved:${file}`);
    return false;
  }
}

// memory-migrate uses the legacy parser and fact IDs from this module.
const migration = () => require("./memory-migrate");
const roleOptions = (userData, roleId) => ({ memoryDir: memoryDir(userData), roleId, reportCorruptBackup,
  legacyDerived: { display: memoryDisplay.legacyCachePath(userData, roleId), context: standaloneContextFile(userData, roleId) } });
function reportCorruptBackup(file) {
  notify(t("memories.notice_corrupt_backup", { path: file }), file);
}

function memoryWritePath(userData, packId, source, read) {
  const options = roleOptions(userData, packId);
  if (generationRoot(options.memoryDir, packId)) return source;
  const target = isolatedMemoryPath(options.memoryDir, packId);
  if (source !== target && read.value) migration().backupLegacyMemory(options, source);
  return target;
}

function loadFileFacts(userData, packId, read, { maintain = true } = {}) {
  const api = migration();
  const options = roleOptions(userData, packId);
  const pendingSync = () => Object.assign(new Error("PENDING_LEGACY_SYNC"), { code: "PENDING_LEGACY_SYNC" });
  if (generationRoot(options.memoryDir, packId)) {
    let role = api.roleFiles(options);
    if (maintain) {
      const result = api.syncLegacyMemory(options);
      if (result.state !== "skipped" || role?.manifest.pendingLegacySync) {
        role = api.roleFiles(options);
        read = readMemoryFile(packMemoryPath(userData, packId));
      }
    }
    if (role?.manifest.pendingLegacySync) throw pendingSync();
    return readFileFacts(role, read.value || emptyMemory());
  }
  let role;
  try { role = api.roleFiles(options); }
  catch { /* Unavailable role files retain the existing legacy fallback. */ }
  const legacy = read.value || emptyMemory();
  if (!maintain) {
    if (role?.manifest.pendingLegacySync) throw pendingSync();
    return role ? readFileFacts(role, legacy) : legacy;
  }
  if (read.corrupt && !read.futureCheckpoint) {
    settleCorrupt(packMemoryPath(userData, packId));
  }
  const result = api.migrateRoleMemory({ ...options, skipEmpty: true });
  if (result.state !== "migrated" && result.reason !== "COMPLETE") return legacy;
  const sync = result.reason === "COMPLETE" && api.syncLegacyMemory(options);
  if (!role || role.manifest.pendingLegacySync || (sync && sync.state !== "skipped")) {
    try { role = api.roleFiles(options); }
    catch { /* A completed role must use its file store. */ }
  }
  if (role?.manifest.pendingLegacySync) throw pendingSync();
  return readFileFacts(role, legacy);
}

function readFileFacts(role, legacy) {
  const api = migration();
  const unavailable = { ...legacy, facts: [], memoryFiles: [] };
  if (!role) return unavailable;
  try {
    const memoryFiles = [...role.store.fileEntries({ strict: true })].map(entry => ({
      ...entry, facts: [...api.factBlocks(entry.text)].flatMap(block => block.fact === null ? [] : [block.fact]),
    }));
    // Preserve the existing page/profile order wherever legacy still records
    // it. The strings themselves always come from the files.
    const position = new Map(legacy.facts.map((fact, index) => [factIdForFact(fact), index]));
    const facts = memoryFiles.flatMap(entry => entry.facts).map(text => [text, position.get(factIdForFact(text)) ?? Infinity])
      .sort((a, b) => a[1] - b[1]).map(([text]) => text);
    return { ...legacy, facts, memoryFiles };
  } catch {
    // Keep a completed role's legacy facts out of prompts when its file store
    // is unreadable. A later load retries the store without rewriting anything.
    return unavailable;
  }
}

function contextFactStamp(userData, roleId) {
  const read = readMemoryFile(packMemoryPath(userData, roleId));
  const { facts } = loadFileFacts(userData, roleId, read, { maintain: false });
  // A case-only correction can keep the public fact ID but changes the text.
  return crypto.createHash("sha256").update(JSON.stringify(facts)).digest("hex");
}

function readMemoryForChatter(userData, packId) {
  const api = migration();
  const options = roleOptions(userData, packId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const generation = generationRoot(options.memoryDir, packId);
    try {
      if (api.hasPendingMigration(options)) break;
      const file = packMemoryPath(userData, packId);
      const memory = loadFileFacts(userData, packId, readMemoryFile(file), { maintain: false });
      if (generation === generationRoot(options.memoryDir, packId)) return { file, generation, memory };
    } catch (error) {
      if (generation === generationRoot(options.memoryDir, packId)) {
        if (error.code !== "PENDING_LEGACY_SYNC") throw error;
        break;
      }
    }
    if (attempt === 1) return null;
  }
  // Continue on the single writer before any facts leave the loader.
  if (!isMainThread) return { needsRecovery: true };
  const memory = loadMemory(userData, packId);
  return { file: packMemoryPath(userData, packId), generation: generationRoot(options.memoryDir, packId), memory };
}

async function loadMemoryForChatter(userData, packId) {
  if (!isSafePackId(packId)) return emptyMemory();
  const snapshot = await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "memory-prompt-worker.js"), { workerData: { userData, packId } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`Chatter memory reader exited without a snapshot (code ${code})`)));
  });
  if (snapshot?.needsRecovery) return loadMemory(userData, packId);
  if (!snapshot) return loadMemory(userData, packId);
  if (durable.isWriteHeld(snapshot.file) ||
      (!snapshot.generation && durable.isWriteHeld(isolatedMemoryPath(memoryDir(userData), packId)))) return emptyMemory();
  return snapshot.memory;
}

function loadMemory(userData, packId) {
  const file = packMemoryPath(userData, packId);
  if (durable.isWriteHeld(file)) return emptyMemory();
  return loadFileFacts(userData, packId, readMemoryFile(file));
}

async function loadMemoryAsync(userData, packId) {
  const key = memoryKey(userData, packId);
  let pending = asyncLoads.get(key);
  if (!pending) {
    pending = readMemoryAsync(userData, packId).finally(() => asyncLoads.delete(key));
    asyncLoads.set(key, pending);
  }
  // Callers may edit their snapshot. Recovery is shared, mutable memory is local.
  return structuredClone(await pending);
}

async function readMemoryAsync(userData, packId) {
  const options = roleOptions(userData, packId);
  if (migration().hasPendingMigration(options)) return loadMemory(userData, packId);
  const file = packMemoryPath(userData, packId);
  if (durable.isWriteHeld(file)) return emptyMemory();
  const stamp = durable.fileStamp(file);
  let bytes;
  try { bytes = await fs.promises.readFile(file); }
  catch (error) { if (error.code === "ENOENT") return loadMemory(userData, packId); throw error; }
  let value;
  try { value = parseMemory(new TextDecoder("utf-8", { fatal: true }).decode(bytes), file); }
  catch { /* Recover corrupt bytes through the synchronous reader below. */ }
  if (value && !migration().hasPendingMigration(options) &&
      file === packMemoryPath(userData, packId) && durable.fileStamp(file) === stamp) {
    return loadFileFacts(userData, packId, { value });
  }
  // Reread in the same turn as migration/recovery if another operation changed
  // the file during the await, or the bytes could not be decoded.
  return loadMemory(userData, packId);
}

function saveMemory(userData, packId, mem, options) {
  invalidateMemoryReads(userData, packId);
  return migration().editRoleGeneration(roleOptions(userData, packId), false,
    (publish, staged) => writeMemory(userData, packId, mem, options, staged ? publish : undefined));
}

function writeMemory(userData, packId, mem, { legacyFacts } = {}, publish) {
  const source = packMemoryPath(userData, packId);
  if (durable.isWriteHeld(source)) return normalizedMemory(mem);
  const read = readMemoryFile(source);
  if (read.corrupt && !read.futureCheckpoint && !settleCorrupt(source)) return normalizedMemory(mem);
  const file = memoryWritePath(userData, packId, source, read);
  const previousFacts = read.value?.facts || [];
  const indexedFactSources = read.value?.indexedFactSources;
  let facts = legacyFacts ?? mem.facts;
  if (legacyFacts === undefined && mem.memoryFiles) {
    const loadedIds = new Set(mem.memoryFiles.flatMap(entry => entry.facts.map(factIdForFact)));
    const previousIds = new Set(previousFacts.map(factIdForFact));
    // A derived-context save leaves the legacy list alone. An explicit
    // addition through this API remains an old-format write for PR2a to import.
    facts = [...previousFacts, ...mem.facts.filter(fact => {
      const id = factIdForFact(fact);
      return !loadedIds.has(id) && !previousIds.has(id);
    })];
  }
  const next = normalizedMemory({ ...mem, facts, indexedFactSources });
  ensureDir(memoryDir(userData));
  const reconcile = () => memoryDisplay.reconcile(userData, packId, mem.memoryFiles ? mem.facts : next.facts, previousFacts);
  reconcile();
  durable.writeAtomic(file, JSON.stringify(next, null, 2));
  publish?.();
  return next;
}

function normalizedMemory(mem) {
  const { memoryFiles, ...legacy } = mem;
  const facts = (mem.facts || []).map((f) => String(f).trim()).filter(Boolean);
  const factSources = pruneFactSources(mem.factSources, facts);
  const next = {
    ...legacy,
    facts,
    rounds: Array.isArray(mem.rounds) ? mem.rounds : [],
    summary: String(mem.summary || ""),
    updatedAt: new Date().toISOString(),
  };
  if (factSources) next.factSources = factSources;
  else delete next.factSources;
  return next;
}

function storedFactForInput(facts, trimmedFact) {
  const needle = trimmedFact.toLowerCase();
  return facts.find((fact) => fact.toLowerCase() === needle) || trimmedFact;
}

function rememberFact(userData, packId, fact, options) {
  const mem = loadMemory(userData, packId);
  const t = limitText(String(fact || "").trim(), 240);
  if (!t) return mem;

  let sources = null;
  if (options !== undefined && options !== null) {
    if (typeof options !== "object" || Array.isArray(options)) {
      throw memorySourceInvalid();
    }
    if (Object.prototype.hasOwnProperty.call(options, "sources")) {
      sources = validateSourcesList(options.sources);
    }
  }

  const isNew = !mem.facts.some((f) => f.toLowerCase() === t.toLowerCase());
  if (isNew) {
    mem.facts.push(t);
  }

  if (sources && sources.length) {
    const storedFact = storedFactForInput(mem.facts, t);
    const id = factIdForFact(storedFact);
    if (!mem.factSources) mem.factSources = {};
    mem.factSources[id] = mergeSourceEntries(mem.factSources[id], sources);
  }

  // Appending a fact leaves earlier prompt facts valid, including the fact
  // snapshot used by a chatter turn that just ran its remember tool.
  const api = migration();
  const roleConfig = roleOptions(userData, packId);
  if (!mem.memoryFiles) {
    return api.editRoleGeneration(roleConfig, false,
      (publish, staged) => writeMemory(userData, packId, mem, undefined, staged ? publish : undefined));
  }

  api.editRoleGeneration(roleConfig, false, (publish, staged) => {
    const role = api.roleFiles(roleConfig);
    const file = packMemoryPath(userData, packId);
    const read = readMemoryFile(file);
    if (read.corrupt || durable.isWriteHeld(file)) throw new Error("Legacy memory is not writable");
    const remembered = storedFactForInput(mem.facts, t).trim();
    const id = factIdForFact(remembered);
    const legacyFacts = read.value?.facts || [];
    const saveIds = api.prepareRoleFactIds(role);
    // A retry can reuse the bullet and its ID if the JSON write did not complete.
    api.appendRememberedFact(role, remembered);
    saveIds([id]);
    if (!legacyFacts.some(value => factIdForFact(value) === id)) legacyFacts.push(remembered);
    writeMemory(userData, packId, mem, { legacyFacts }, staged ? publish : undefined);
  });
  return loadMemory(userData, packId);
}

// Model writes stay in the role files. The JSON still holds their source IDs.
function memorySourceText({ fact, raw }) {
  return fact ?? raw.trim();
}

function openMemoryTools(userData, packId) {
  const api = migration();
  const options = roleOptions(userData, packId);
  if (api.hasPendingMigration(options)) loadMemory(userData, packId);
  const initial = api.roleFiles(options);
  if (!initial || initial.manifest.pendingLegacySync) return null;
  const collect = text => [...api.factBlocks(text)].flatMap(({ fact }) => fact?.trim() ? [fact] : []);
  const sourceIds = text => new Set([...api.factBlocks(text)].map(memorySourceText).filter(Boolean).map(factIdForFact));
  return {
    execute(args, { sources } = {}) {
      if (args?.command === "view" || args?.command === "search") {
        return api.roleFiles(options)?.store.execute(args) ?? { ok: false, code: "IO_ERROR" };
      }
      return api.editRoleGeneration(options, false, publish => {
        const role = api.roleFiles(options);
        if (!role || role.manifest.pendingLegacySync) return { ok: false, code: "IO_ERROR" };
        const source = packMemoryPath(userData, packId);
        const read = readMemoryFile(source);
        if (!read.value || read.corrupt || durable.isWriteHeld(source)) return { ok: false, code: "IO_ERROR" };
        const sourceEntries = sources === undefined ? [] : validateSourcesList(sources);
        let addedFacts = [];
        const result = role.store.execute(args, { writeFile({ before, after }, apply) {
          const previousFacts = collect(before || "");
          const nextFacts = collect(after || "");
          const prior = new Set(previousFacts.map(factIdForFact));
          const additions = new Map(nextFacts.map(fact => [factIdForFact(fact), fact]));
          for (const id of prior) additions.delete(id);

          const previousIds = sourceIds(before || "");
          const newIds = sourceEntries.length ? [...sourceIds(after || "")].filter(id => !previousIds.has(id)) : [];
          const indexedFactSources = { ...read.value.indexedFactSources };
          const file = newIds.length ? memoryWritePath(userData, packId, source, read) : source;
          const writeSources = value => durable.writeAtomic(file, JSON.stringify(normalizedMemory(value), null, 2));
          if (newIds.length) {
            for (const id of newIds) indexedFactSources[id] = mergeSourceEntries(indexedFactSources[id], sourceEntries);
            writeSources({ ...read.value, indexedFactSources });
          }
          let restoreDisplay;
          try {
            if (previousFacts.some(fact => !nextFacts.includes(fact))) {
              const texts = [...role.store.fileEntries({ strict: true })].map(entry => entry.text);
              const index = texts.indexOf(before);
              if (index === -1) throw new Error("Memory file missing while updating its display");
              texts[index] = after || "";
              restoreDisplay = memoryDisplay.reconcile(userData, packId, texts.flatMap(collect), previousFacts);
            }
            apply();
          } catch (error) {
            try { if (newIds.length) writeSources(read.value); }
            finally { restoreDisplay?.(); }
            throw error;
          }
          addedFacts = [...additions.values()];
        } });
        if (result.ok || result.historyIds?.length) {
          invalidateMemoryReads(userData, packId);
          memoryDisplay.invalidatePending();
        }
        if (!result.ok) return result;
        if (addedFacts.length === 1 && args.displayText !== undefined) {
          try { memoryDisplay.remember(userData, packId, addedFacts[0], args.displayText, () => true); }
          catch { memoryDisplay.reportSaveFailure(userData, packId); }
        }
        publish();
        return result;
      });
    },
  };
}

const sourceFields = ["factSources", "indexedFactSources"];
const legacyIdFields = ["legacyFactIds", "legacyMissingIds", "legacyUnsupportedIds"];

function legacySnapshot(raw, manifest, id) {
  return {
    rows: (raw.facts || []).flatMap((text, index) => typeof text === "string" && factIdForFact(text) === id ? [{ text, index }] : []),
    sources: Object.fromEntries(sourceFields.flatMap(key => Object.hasOwn(raw[key] || {}, id) ? [[key, raw[key][id]]] : [])),
    membership: legacyIdFields.filter(key => manifest?.[key]?.includes(id)),
  };
}

function replaceLegacyIds(manifest, replacements) {
  if (!manifest) return;
  const ids = new Set(replacements.map(({ id }) => id));
  for (const key of legacyIdFields) {
    if (!Array.isArray(manifest[key])) continue;
    manifest[key] = manifest[key].filter(id => !ids.has(id));
    for (const { id, target } of replacements) if (target.membership.includes(key)) manifest[key].push(id);
  }
}

function setLegacyChanges(raw, manifest, replacements) {
  const ids = new Set(replacements.map(({ id }) => id));
  const rows = (raw.facts || []).filter(text => typeof text !== "string" || !ids.has(factIdForFact(text)));
  const restored = replacements.flatMap(({ target }) => target.rows).sort((left, right) => left.index - right.index);
  for (const { index, text } of restored) rows.splice(index, 0, text);
  raw.facts = rows;
  for (const key of sourceFields) {
    const entries = { ...raw[key] };
    for (const { id, target } of replacements) {
      if (Object.hasOwn(target.sources, key)) entries[id] = target.sources[key];
      else delete entries[id];
    }
    if (Object.keys(entries).length || Object.hasOwn(raw, key)) raw[key] = entries;
  }
  replaceLegacyIds(manifest, replacements);
}

function pageLegacy(tx, { active: file, options }, role) {
  const bytes = tx.read(file);
  const raw = bytes ? copyJson(bytes) : emptyMemory();
  if (!parseMemory(copyText(raw), file)) throw new Error("Legacy memory is not readable");
  const manifest = role && migration().planRoleFactIds(role, []).next;
  const baseline = manifest && structuredClone(manifest);
  return { raw, manifest, stage() {
    if (bytes) tx.write(path.join(options.memoryDir, path.basename(file)) + "." + Date.now() + "-" + crypto.randomUUID() + ".bak", bytes);
    tx.write(file, copyText({ ...raw, summary: "", rounds: [] }));
    if (manifest && (copyText(manifest) !== copyText(baseline) || !Object.hasOwn(role.manifest, "legacyFactIds"))) {
      tx.write(path.join(role.ctx.root, "manifest.json"), copyText(manifest) + "\n");
    }
  } };
}

function legacyDelta(ids, raw, manifest, edit) {
  const before = [...ids].map(id => [id, legacySnapshot(raw, manifest, id)]);
  edit();
  return before.map(([id, previous]) => ({ id, before: previous, after: legacySnapshot(raw, manifest, id) }))
    .filter(entry => copyText(entry.before) !== copyText(entry.after));
}

function finishPageMemoryChange(userData, packId) {
  invalidateMemoryReads(userData, packId);
  memoryDisplay.invalidatePending();
}

function runRoleTransaction(userData, packId, activate, plan, requireCleanup = false) {
  return migration().editRoleGeneration(roleOptions(userData, packId), activate, (publish, staged) =>
    runMemoryTransaction(plan, publish, staged), requireCleanup);
}

function acknowledgeMissingFacts(userData, packId, ids) {
  return runRoleTransaction(userData, packId, false, tx => {
    const { role } = enumerateMemoryCopies(userData, packId);
    const missing = role?.manifest.legacyMissingIds ?? [];
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !missing.includes(id))) return false;
    migration().stageMissingFactsAcknowledgement(tx, role, new Set(ids));
    return true;
  });
}

function saveCorrectedFact(userData, packId, mem, oldId, text, { source, participate } = {}) {
  const api = migration();
  const nextId = factIdForFact(text);
  const ids = new Set([oldId, nextId]);
  const oldFact = fact => typeof fact === "string" && factIdForFact(fact) === oldId;
  const options = roleOptions(userData, packId);
  const activate = Boolean(api.roleFiles(options) || api.unfinishedRoleDirectory(options));
  runRoleTransaction(userData, packId, activate, tx => {
    const copies = enumerateMemoryCopies(userData, packId);
    const resumed = !copies.role && copies.unfinished;
    const role = copies.role ?? (resumed && api.completeStagedMigration(copies.options, copies.unfinished));
    const legacy = pageLegacy(tx, copies, role);
    const { raw, manifest } = legacy;
    const delta = legacyDelta(ids, raw, manifest, () => {
      raw.facts = (raw.facts || []).map(fact => oldFact(fact) ? text : fact);
      if (!raw.facts.includes(text)) raw.facts.push(text);
      for (const key of sourceFields) if (raw[key]) delete raw[key][oldId];
      if (source) {
        raw.factSources ||= {};
        raw.factSources[nextId] = mergeSourceEntries(raw.factSources[nextId], [source]);
      }
      replaceLegacyIds(manifest, [{ id: oldId, target: { membership: [] } },
        { id: nextId, target: { membership: ["legacyFactIds"] } }]);
    });
    stagePageDerived(tx, copies, ids, mem.facts.filter(oldFact));
    legacy.stage();
    const encoded = api.encodeFact(text);
    const entries = role ? [...role.store.fileEntries({ strict: true })].flatMap(entry => {
      const after = [...api.factBlocks(entry.text)].map(({ fact, raw: block }) => oldFact(fact) ? encoded : block).join("");
      return after === entry.text ? [] : [{ path: entry.path, before: entry.text, after }];
    }) : [];
    role?.store.stageCorrections(tx, entries, delta);
    participate?.(tx);
    if (role) tx.effect(() => role.store.trimCommittedHistory(), () => {});
  });
  finishPageMemoryChange(userData, packId);
}

function undoMemoryChange(userData, packId, historyId, { participate } = {}) {
  const api = migration();
  const collect = text => [...api.factBlocks(text ?? "")].flatMap(({ fact }) => fact === null ? [] : [fact]);
  try {
    const options = roleOptions(userData, packId);
    runRoleTransaction(userData, packId, Boolean(api.roleFiles(options)), tx => {
      const copies = enumerateMemoryCopies(userData, packId);
      const { role } = copies;
      if (!role || role.manifest.pendingLegacySync) {
        throw Object.assign(new Error("Memory history is not ready"), { code: "PENDING_LEGACY_SYNC" });
      }
      role.store.stageUndo(tx, historyId, (changes, delta) => {
        const legacy = pageLegacy(tx, copies, role);
        const { raw, manifest } = legacy;
        const previous = changes.flatMap(change => collect(change.before));
        const restored = changes.flatMap(change => collect(change.after));
        const changedPaths = new Set(changes.map(change => change.path.toLowerCase()));
        const next = new Set(restored.concat([...role.store.fileEntries({ strict: true })]
          .filter(entry => !changedPaths.has(entry.path.toLowerCase())).flatMap(entry => collect(entry.text))));
        const nextIds = new Set([...next].map(factIdForFact));
        const restoredIds = new Set(restored.map(factIdForFact));
        const previousIds = new Set(previous.map(factIdForFact));
        const affected = new Set([...previous.filter(fact => !restored.includes(fact)),
          ...restored.filter(fact => !previous.includes(fact))].map(factIdForFact));
        let reverse;
        if (delta) {
          const replacements = delta.map(({ id, before, after }) => {
            const current = legacySnapshot(raw, manifest, id);
            const withoutOffsets = value => ({ ...value, rows: value.rows.map(row => row.text) });
            if (copyText(withoutOffsets(current)) !== copyText(withoutOffsets(after))) {
              throw Object.assign(new Error("Legacy memory changed"), { code: "UNDO_CONFLICT" });
            }
            return { id, target: before };
          });
          for (const { id } of replacements) affected.add(id);
          reverse = legacyDelta(affected, raw, manifest, () => setLegacyChanges(raw, manifest, replacements));
        } else {
          const added = [...restoredIds].some(id => !previousIds.has(id));
          reverse = legacyDelta(affected, raw, manifest, () => {
            const removed = new Set();
            raw.facts = (raw.facts || []).flatMap(fact => {
              if (typeof fact !== "string") return [fact];
              const id = factIdForFact(fact);
              if (!manifest.legacyFactIds.includes(id) || !previous.includes(fact) || next.has(fact)) return [fact];
              const sameId = restored.find(value => factIdForFact(value) === id);
              if (sameId) return [sameId];
              if (nextIds.has(id) || added) return [fact];
              removed.add(id);
              return [];
            });
            for (const id of removed) for (const key of sourceFields) if (raw[key]) delete raw[key][id];
            for (const key of legacyIdFields) if (manifest[key]) manifest[key] = manifest[key].filter(id => !removed.has(id));
          });
        }
        legacy.stage();
        stagePageDerived(tx, copies, affected, previous.filter(fact => affected.has(factIdForFact(fact))));
        return reverse;
      });
      participate?.(tx);
      tx.effect(() => role.store.trimCommittedHistory(), () => {});
    });
    finishPageMemoryChange(userData, packId);
  } catch (error) {
    return { ok: false, code: error.code || "MEMORY_UNCONFIRMED" };
  }
  return { ok: true };
}

function matchedFactsForQuery(facts, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { q, matched: [] };
  return { q, matched: facts.filter((fact) => fact.toLowerCase().includes(q)) };
}

function forgetInvalid(message) {
  const err = new Error(message || t("memory.error.forget_invalid"));
  err.code = "MEMORY_FORGET_INVALID";
  return err;
}

function forgetUnconfirmed(message) {
  const err = new Error(message || t("memory.error.forget_unconfirmed"));
  err.code = "MEMORY_FORGET_UNCONFIRMED";
  return err;
}

function forgetConflict(message) {
  const err = new Error(message || t("memory.error.forget_scope_changed"));
  err.code = "MEMORY_FORGET_CONFLICT";
  return err;
}

function stableStringArrayEqual(a, b) {
  const left = Array.isArray(a) ? [...a].map(String).sort() : [];
  const right = Array.isArray(b) ? [...b].map(String).sort() : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function plansMatch(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return (
    stableStringArrayEqual(a.matchedFactIds, b.matchedFactIds) &&
    stableStringArrayEqual(a.sourceRefs, b.sourceRefs) &&
    stableStringArrayEqual(a.unresolvedFactIds, b.unresolvedFactIds)
  );
}

function validateForgetQuery(query) {
  if (typeof query !== "string") throw forgetInvalid();
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 200) throw forgetInvalid();
  return trimmed;
}

function validateExpectedPlan(expectedPlan) {
  if (!expectedPlan || typeof expectedPlan !== "object" || Array.isArray(expectedPlan)) {
    throw forgetInvalid();
  }
  for (const key of ["matchedFactIds", "sourceRefs", "unresolvedFactIds"]) {
    if (!Array.isArray(expectedPlan[key]) || expectedPlan[key].some(value => typeof value !== "string" || !value)) throw forgetInvalid();
  }
}

function additionalLegacyMemory(userData, packId, active) {
  const file = path.join(memoryDir(userData), packId + ".json");
  if (file === active) return;
  const { value } = readMemoryFile(file);
  if (value) return { file, value };
}

function enumerateMemoryCopies(userData, packId) {
  if (!isSafePackId(packId)) throw forgetInvalid();
  const api = migration();
  const options = roleOptions(userData, packId);
  const role = api.roleFiles(options);
  const unfinishedRoot = role ? null : api.unfinishedRoleDirectory(options);
  const directories = api.migrationArchiveDirectories(options);
  const { createMemoryStore } = require("./memory-store");
  const unfinished = unfinishedRoot && createMemoryStore(unfinishedRoot);
  const stores = role ? [role.store] : unfinished ? [unfinished] : [];
  const stableRoot = path.join(options.memoryDir, packId);
  if (generationRoot(options.memoryDir, packId) && fs.existsSync(path.join(stableRoot, "files"))) {
    stores.push(createMemoryStore(stableRoot));
  }
  stores.push(...directories.map(dir => createMemoryStore(dir)));
  const active = packMemoryPath(userData, packId);
  const target = isolatedMemoryPath(generationRoot(options.memoryDir, packId) || options.memoryDir, packId);
  const live = [...new Set([active, target, isolatedMemoryPath(options.memoryDir, packId), path.join(options.memoryDir, packId + ".json")])];
  const backups = api.migrationBackupFiles(options);
  const temporaries = live.flatMap(file => atomicTemps(file).filter(candidate => {
    if (file === target || !isLegacyContextFilename(path.basename(file))) return true;
    try {
      if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) return false;
      const raw = copyJson(fs.readFileSync(candidate));
      const decoded = decodeMemory(copyText(raw), file);
      return Array.isArray(raw?.facts) && Boolean(decoded) && decoded !== FUTURE_CHECKPOINT;
    } catch { return false; }
  }));
  const displays = [...new Set([memoryDisplay.cachePath(userData, packId), memoryDisplay.legacyCachePath(userData, packId)])];
  const displayTemps = displays.flatMap(atomicTemps);
  const contexts = contextCopies(userData, packId);
  const storeTemps = stores.flatMap(store => [...store.temporaryEntries()]);
  const files = [...new Set([...backups, ...temporaries, ...displayTemps, ...storeTemps.map(copy => copy.file),
    ...contexts.filter(isOwnedContextBackup).map(copy => copy.file)])];
  return { options, role, unfinished, stores, storeTemps, active, target, live, backups, temporaries, displays, displayTemps, contexts, files, directories };
}

const copyDecoder = new TextDecoder("utf-8", { fatal: true });
const copyJson = bytes => JSON.parse(copyDecoder.decode(bytes));
const copyText = value => JSON.stringify(value, null, 2);
const legacyFactId = fact => crypto.createHash("sha256").update(fact, "utf16le").digest("hex");
const historyTexts = record => [record?.before, ...(Array.isArray(record?.related) ? record.related.map(item => item?.before) : [])]
  .filter(text => typeof text === "string");

function stageDerivedCopies(tx, copies, removeIds, fieldMatches, { matchDisplay, clearActiveContexts } = {}) {
  const root = generationRoot(copies.options.memoryDir, copies.options.roleId);
  const isOutside = file => path.dirname(file) !== root;
  for (const file of [...copies.displays, ...copies.displayTemps]) {
    const afterPublish = isOutside(file);
    const bytes = tx.read(file);
    if (!bytes) continue;
    let display;
    try {
      if (bytes.length > memoryDisplay.MAX_BYTES) throw forgetUnconfirmed(t("memory_display.error_too_large"));
      display = copyJson(bytes);
      if (display.version !== 1 || !isPlainObject(display.entries) ||
          Object.values(display.entries).some(text => typeof text !== "string")) throw forgetUnconfirmed();
    } catch (error) {
      if (copies.displays.includes(file)) throw error;
      tx.write(file, null, { temp: true, afterPublish });
      continue;
    }
    const entries = Object.entries(display.entries);
    const kept = entries.filter(([id, text]) => !removeIds.has(id) && (!matchDisplay || !matchDisplay(text)));
    if (kept.length !== entries.length) tx.write(file, copyText({ ...display, entries: Object.fromEntries(kept) }), { afterPublish });
  }
  stageContextClears(tx, copies.contexts, (notes, copy) => (clearActiveContexts && !copy.backup) || fieldMatches(notes), { afterPublish: isOutside });
}

function stagePageDerived(tx, copies, ids, facts) {
  const fieldMatches = value => typeof value === "string" ? facts.includes(value) || ids.has(factIdForFact(value)) :
    value !== null && typeof value === "object" && Object.values(value).some(fieldMatches);
  stageDerivedCopies(tx, copies, ids, fieldMatches, { clearActiveContexts: true });
}

function stageForgetCopies(tx, copies, { matches, query }, removeIds, clearActiveContexts) {
  const api = migration();
  const blockMatches = ({ fact, raw }) => fact === null ? Boolean(query && matches(raw)) : matches(fact);
  const fieldMatches = value => typeof value === "string" ? matches(value) :
    value !== null && typeof value === "object" && Object.values(value).some(fieldMatches);
  const addFact = fact => {
    removeIds.add(factIdForFact(fact));
    removeIds.add(legacyFactId(fact));
  };
  const rewriteText = text => [...api.factBlocks(text)].filter(block => {
    if (!blockMatches(block)) return true;
    if (block.fact !== null) addFact(block.fact);
    return false;
  }).map(block => block.raw).join("");
  const json = [];
  for (const file of new Set([...copies.live, ...copies.backups, ...copies.temporaries])) {
    const bytes = tx.read(file);
    if (bytes === null) continue;
    const isTemp = file.endsWith(".tmp");
    const live = copies.live.includes(file);
    try {
      const raw = copyJson(bytes);
      const parsed = decodeMemory(JSON.stringify(raw), live ? file : undefined);
      if (live && parsed === undefined) continue;
      if (!parsed || parsed === FUTURE_CHECKPOINT || (isTemp && !Array.isArray(raw.facts))) throw forgetUnconfirmed();
      for (const fact of raw.facts ?? []) if (typeof fact === "string" && matches(fact)) addFact(fact);
      json.push({ file, raw, live });
    } catch (error) {
      if (!isTemp) throw error;
      tx.write(file, null, { temp: true });
    }
  }
  for (const store of copies.stores) {
    for (const entry of store.fileEntries({ strict: true, physical: true })) {
      const before = tx.read(entry.file);
      const after = rewriteText(entry.text);
      if (after !== entry.text) {
        const bom = before.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
        tx.write(entry.file, bom && !after.startsWith("\ufeff") ? "\ufeff" + after : after);
      }
    }
    for (const { file, record } of store.historyEntries()) {
      const blocks = historyTexts(record).flatMap(text => [...api.factBlocks(text)].filter(blockMatches));
      if (blocks.length || fieldMatches(record.legacyUndo)) {
        for (const block of blocks) if (block.fact !== null) addFact(block.fact);
        tx.write(file, null);
      }
    }
    if (query) tx.verify(() => {
      const found = store.searchForForget(query);
      if (found.total || found.skippedFiles) throw forgetUnconfirmed();
    });
  }
  for (const { file, area } of copies.storeTemps) {
    const bytes = tx.read(file);
    if (!bytes) continue;
    if (area === "history") {
      const record = copyJson(bytes);
      const blocks = historyTexts(record).flatMap(text => [...api.factBlocks(text)].filter(blockMatches));
      if (blocks.length || fieldMatches(record?.legacyUndo)) {
        for (const block of blocks) if (block.fact !== null) addFact(block.fact);
        tx.write(file, null, { temp: true });
      }
    } else {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const after = rewriteText(text);
      if (after !== text) tx.write(file, after);
    }
  }
  const scrubSources = raw => {
    for (const key of ["factSources", "indexedFactSources"]) {
      if (!isPlainObject(raw[key])) continue;
      const entries = Object.entries(raw[key]);
      const kept = entries.filter(([id, rows]) => !removeIds.has(id) && !(query && fieldMatches(rows)));
      if (kept.length && kept.length !== entries.length) raw[key] = Object.fromEntries(kept);
      else if (!kept.length && entries.length) delete raw[key];
    }
  };
  stageDerivedCopies(tx, copies, removeIds, fieldMatches, { matchDisplay: query ? matches : null, clearActiveContexts });
  for (const { file, raw, live } of json) {
    const before = copyText(raw);
    if (Array.isArray(raw.facts)) raw.facts = raw.facts.filter(fact => typeof fact !== "string" || !matches(fact));
    scrubSources(raw);
    if (live || fieldMatches(raw.summary)) raw.summary = "";
    if (live || fieldMatches(raw.rounds)) raw.rounds = [];
    if (copyText(raw) !== before) tx.write(file, copyText(raw));
  }
  const liveCopies = json.filter(copy => copy.live);
  const legacy = liveCopies.find(copy => copy.file === copies.active && copy.file !== copies.target);
  if (!liveCopies.some(copy => copy.file === copies.target)) {
    if (legacy) {
      const bytes = Buffer.from(copyText(legacy.raw));
      api.stageRedactedLegacyBackup(copies.options, bytes, tx.write);
      tx.write(copies.target, bytes);
    } else if (!liveCopies.length) tx.write(copies.target, copyText(emptyMemory()));
  }
  tx.verify(() => {
    const file = liveCopies[0]?.file ?? copies.target;
    const check = readMemoryFile(file);
    if (!check.value || check.value.facts.some(matches)) throw forgetUnconfirmed();
  });
  if (copies.role) {
    const { file, next } = api.planRoleFactIds(copies.role, [], removeIds);
    if (JSON.stringify(next) !== JSON.stringify(copies.role.manifest)) tx.write(file, copyText(next) + "\n");
  }
}

function forgetSelection(value) {
  if (Array.isArray(value)) {
    if (!value.length || value.some(text => typeof text !== "string" || !text.trim())) throw forgetInvalid();
    const ids = new Set(value.map(factIdForFact));
    return { matches: text => ids.has(factIdForFact(text)) };
  }
  const query = validateForgetQuery(value).toLowerCase();
  const matches = text => text.toLowerCase().includes(query);
  return { matches, query };
}

function commitForgetFacts(userData, packId, query, { expectedPlan, participate, clearActiveContexts } = {}) {
  const selection = forgetSelection(query);
  validateExpectedPlan(expectedPlan);

  try {
    return applyForgetFacts(userData, packId, selection, expectedPlan, participate, clearActiveContexts);
  } catch (error) {
    if (["MEMORY_FORGET_CONFLICT", "MEMORY_FORGET_UNCONFIRMED", "MEMORY_SOURCE_REVOKE_UNCONFIRMED"].includes(error.code)) throw error;
    throw Object.assign(forgetUnconfirmed(), { cause: error });
  }
}

function applyForgetFacts(userData, packId, selection, expectedPlan, participate, clearActiveContexts) {
  const removedFactCount = runRoleTransaction(userData, packId, false, tx => {
    const copies = enumerateMemoryCopies(userData, packId);
    const before = tx.read(copies.active);
    const currentPlan = planSelectedForgetFacts(userData, packId, selection, copies);
    const current = fs.existsSync(copies.active) ? fs.readFileSync(copies.active) : null;
    if (!plansMatch(currentPlan, expectedPlan) || (before ? !current?.equals(before) : current !== null)) throw forgetConflict();
    stageForgetCopies(tx, copies, selection, new Set(currentPlan.matchedFactIds), clearActiveContexts);
    participate?.(tx, currentPlan);
    return currentPlan.matchedFactIds.length;
  }, true);
  invalidateMemoryReads(userData, packId);
  memoryDisplay.invalidatePending();
  return { removedFactCount, derivedContextCleared: true };
}

function planForgetFacts(userData, packId, query) {
  if (!Array.isArray(query) && !String(query || "").trim()) {
    return { matchedFactIds: [], sourceRefs: [], unresolvedFactIds: [] };
  }
  return planSelectedForgetFacts(userData, packId, forgetSelection(query));
}

function planSelectedForgetFacts(userData, packId, { matches }, copies = enumerateMemoryCopies(userData, packId)) {
  // Planning is read-only. loadMemory may quarantine corrupt files, so use the
  // decoder directly and let the host report that the plan cannot be confirmed.
  const file = copies.active;
  const read = durable.isWriteHeld(file) ? { corrupt: true } : readMemoryFile(file);
  if (read.corrupt) {
    const err = new Error(t("memory.error.forget_read_failed"));
    err.code = "MEMORY_PLAN_UNCONFIRMED";
    throw err;
  }
  const mem = read.value || emptyMemory();
  const api = migration();
  const legacy = additionalLegacyMemory(userData, packId, file)?.value;
  const fileFacts = [];
  for (const store of copies.stores) {
    const collect = text => {
      for (const block of api.factBlocks(text)) {
        const value = memorySourceText(block);
        if (matches(value) &&
            (block.fact !== null || mem.indexedFactSources?.[factIdForFact(value)])) fileFacts.push(value);
      }
    };
    for (const entry of store.fileEntries({ strict: true })) collect(entry.text);
    // A fact removed by an ordinary memory edit may still exist in its history.
    for (const { record } of store.historyEntries()) for (const text of historyTexts(record)) collect(text);
  }
  const matched = [...mem.facts, ...(legacy?.facts ?? []), ...fileFacts].filter(matches);
  const factSources = isPlainObject(mem.factSources) ? mem.factSources : {};
  const matchedFactIds = [];
  const unresolvedFactIds = [];
  const sourceRefs = [];
  const seenRefs = new Set();
  const seenIds = new Set();
  for (const fact of matched) {
    const id = factIdForFact(fact);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    matchedFactIds.push(id);
    const entries = mergeSourceEntries(
      mergeSourceEntries(factSources[id], legacy?.factSources?.[id] || []),
      mergeSourceEntries(mem.indexedFactSources?.[id], legacy?.indexedFactSources?.[id] || []));
    if (!entries.length) {
      unresolvedFactIds.push(id);
      continue;
    }
    for (const entry of entries) {
      if (seenRefs.has(entry.source_ref)) continue;
      seenRefs.add(entry.source_ref);
      sourceRefs.push(entry.source_ref);
    }
  }
  return { matchedFactIds, sourceRefs, unresolvedFactIds };
}

function forgetFacts(userData, packId, query) {
  const mem = loadMemory(userData, packId);
  if (mem.memoryFiles && String(query || "").trim()) {
    const expectedPlan = planForgetFacts(userData, packId, query);
    commitForgetFacts(userData, packId, String(query).trim(), { expectedPlan });
    return loadMemory(userData, packId);
  }
  const { q, matched } = matchedFactsForQuery(mem.facts || [], query);
  if (!q) return mem;
  const removeIds = new Set(matched.map((fact) => factIdForFact(fact)));
  mem.facts = mem.facts.filter((fact) => !fact.toLowerCase().includes(q));
  if (mem.factSources && removeIds.size) {
    const nextSources = { ...mem.factSources };
    for (const id of removeIds) {
      delete nextSources[id];
    }
    if (Object.keys(nextSources).length) mem.factSources = nextSources;
    else delete mem.factSources;
  }
  return saveMemory(userData, packId, mem);
}

function clearMemory(userData, packId) {
  invalidateMemoryReads(userData, packId);
  const file = packMemoryPath(userData, packId);
  if (durable.isWriteHeld(file)) throw unconfirmedClear();
  const read = readMemoryFile(file);
  if (read.futureCheckpoint) throw unconfirmedClear();
  if (read.corrupt) {
    // 设置框已经说明清空未确认。这里只备份，不再飘字，避免同一件事提示两次。
    try {
      durable.quarantine(file);
    } catch (err) {
      if (!durable.isWriteHeld(file)) throw err;
    }
    throw unconfirmedClear();
  }
  const dir = memoryDir(userData);
  const activeGeneration = generationRoot(dir, packId);
  if (activeGeneration) memoryDisplay.invalidatePending();
  else memoryDisplay.reconcile(userData, packId, [], read.value?.facts || []);
  fs.rmSync(memoryDisplay.legacyCachePath(userData, packId), { force: true });
  const result = activeGeneration ? emptyMemory() : writeMemory(userData, packId, emptyMemory());
  if (activeGeneration) {
    durable.writeAtomic(isolatedMemoryPath(dir, packId), JSON.stringify(result, null, 2));
  }
  const legacy = additionalLegacyMemory(userData, packId, file);
  if (legacy) durable.writeAtomic(legacy.file, JSON.stringify(result, null, 2));
  migration().clearRoleFiles(roleOptions(userData, packId));
  addressPromptSeen.delete(memoryKey(userData, packId));
  return result;
}

function matchUserProfileFact(fact) {
  return /^用户(称呼|性别)[:：]\s*(.+)$/u.exec(fact); // i18n-keep: 读写持久化记忆的字段名
}

function latestUserProfileFacts(mem) {
  const profile = new Map();
  const isProfile = file => /^\/memories\/profile\.md$/i.test(file.path);
  const facts = mem?.memoryFiles
    ? [...mem.memoryFiles].sort((a, b) => a.mtime - b.mtime || Number(isProfile(a)) - Number(isProfile(b)))
      .flatMap(file => file.facts)
    : mem?.facts || [];
  for (const fact of facts) {
    const field = matchUserProfileFact(fact);
    if (field) profile.set(field[1] === "称呼" ? "address" : "gender", { text: fact, value: field[2].trim() }); // i18n-keep: 读写持久化记忆的字段名
  }
  return profile;
}

function userProfileFacts(mem) {
  return Object.fromEntries([...latestUserProfileFacts(mem)].map(([key, fact]) => [key, fact.value]));
}

function hasOfferedUserAddress(userData, packId, mem) {
  return mem?.userAddressPromptOffered === true || addressPromptSeen.has(memoryKey(userData, packId));
}

function noteUserAddressPrompt(userData, packId, persistent) {
  addressPromptSeen.add(memoryKey(userData, packId));
  if (!persistent) return;
  const mem = loadMemory(userData, packId);
  if (!mem.userAddressPromptOffered) saveMemory(userData, packId, { ...mem, userAddressPromptOffered: true });
}

function limitText(text, limit) {
  // A UTF-16 budget is conservative and does not split a supplementary character.
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

function fileMemoryContext(mem, limit, { includeSummary = false, reference, indexOnly = false, toolsUnavailable = false } = {}) {
  const config = promptConfig.loadJson("chat-runtime.json");
  let bundled;
  const render = (key, vars) => promptConfig.render(
    config[key] ?? (bundled ??= promptConfig.loadJson("chat-runtime.json", { overrideDir: null }))[key], vars);
  const joiner = render("memory_join");
  const parts = [];
  const facts = [];
  const profile = mem.memoryFiles.find(file => /^\/memories\/profile\.md$/i.test(file.path));
  const personalFacts = [...latestUserProfileFacts(mem).values()].map(fact => fact.text);
  const profileBlocks = profile?.text ? [...migration().factBlocks(profile.text)] : [];
  const otherBlocks = profileBlocks.filter(({ fact }) => !fact || !matchUserProfileFact(fact));
  const storedTitle = otherBlocks[0]?.raw.startsWith("# ") ? otherBlocks.shift().raw : "";
  const profileEntries = [
    ...personalFacts.map(fact => ({ fact, raw: migration().encodeFact(fact) })),
    ...otherBlocks,
  ];
  const profileText = storedTitle + profileEntries.map(({ raw }) => raw).join("");
  const visibleProfile = limitText(profileText, limit);
  if (visibleProfile) parts.push(visibleProfile);
  if (includeSummary && mem.summary) {
    const summary = limitText(mem.summary, 800) + (mem.summary.length > 800
      ? toolsUnavailable ? "…" : render("memory_summary_truncated") : "");
    const block = render("summary", { summary });
    if ([...parts, block].join(joiner).length <= limit) parts.push(block);
  }
  if (reference) {
    let profileOffset = storedTitle.length;
    let index = 0;
    for (const entry of profileEntries) {
      profileOffset += entry.raw.length;
      if (profileOffset > visibleProfile.length) break;
      if (!entry.fact) continue;
      const fact = reference(entry.fact);
      const line = render("memory_profile_ref", { number: ++index, basis_ref: fact.basis_ref });
      if ([...parts, line].join(joiner).length > limit) break;
      parts.push(line);
      facts.push(fact);
    }
  }
  const files = mem.memoryFiles.filter(file => file !== profile).sort((a, b) =>
    b.mtime - a.mtime || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const remaining = () => limit - parts.join(joiner).length - (parts.length ? joiner.length : 0);
  const candidates = indexOnly ? [] : files.flatMap(file => [...file.facts].reverse()).filter(text => !matchUserProfileFact(text)).map(text => {
    const fact = reference ? reference(text) : { text };
    return { fact, line: reference ? render("memory_ref", fact) : text };
  });
  const renderFacts = lines => render("facts", { facts: lines.join(render("fact_separator")) });
  if (files.length) {
    const { createClockService } = require("./clock-service");
    const title = render("memory_index_title", { count: files.length });
    const reserve = candidates.reduce((min, { line }) => Math.min(min, renderFacts([line]).length + joiner.length), Infinity);
    const indexBudget = Math.min(2400, remaining() - (reserve < remaining() - title.length ? reserve : 0));
    const lines = [];
    for (const file of files) {
      const date = createClockService({ timezone: "Asia/Tokyo", wallNow: () => file.mtime }).localDate().slice(5);
      const line = render("memory_index_entry", { path: file.path, title: limitText(/^# ([^\r\n]+)/.exec(file.text)?.[1] || file.path.split("/").at(-1), 40),
        count: file.facts.length, date });
      const omitted = files.length - lines.length - 1;
      const tail = omitted ? [render("memory_index_more", { count: omitted })] : [];
      if (lines.length >= 40 || [title, ...lines, line, ...tail].join("\n").length > indexBudget) break;
      lines.push(line);
    }
    const omitted = files.length - lines.length;
    const index = [title, ...lines, ...(omitted ? [render("memory_index_more", { count: omitted })] : [])].join("\n");
    if (index.length <= indexBudget) parts.push(index);
  }
  const selected = [];
  const budget = remaining();
  for (const { fact, line } of candidates) {
    if (line.length > budget || renderFacts([...selected, line]).length > budget) continue;
    selected.push(line);
    facts.push(fact);
  }
  if (selected.length) parts.push(renderFacts(selected));
  return { text: parts.join(joiner), facts };
}

function memoryPromptBlock(mem, { indexOnly = false, maxChars, toolsUnavailable = false } = {}) {
  if (!mem) return "";
  if (mem.facts != null && !Array.isArray(mem.facts)) return "";
  if (mem.memoryFiles) return fileMemoryContext(mem, maxChars ?? (indexOnly ? 4800 : 3000),
    { includeSummary: true, indexOnly, toolsUnavailable }).text;
  const facts = (mem.facts || []).slice(-40);
  const profile = userProfileFacts(mem);
  for (const [key, label] of [["address", "用户称呼"], ["gender", "用户性别"]]) { // i18n-keep: 读写持久化记忆的字段名
    if (profile[key] && !facts.includes(`${label}：${profile[key]}`)) facts.push(`${label}：${profile[key]}`);
  }
  const bits = [];
  if (facts.length) bits.push(promptConfig.text("facts", { facts: facts.join(promptConfig.text("fact_separator")) }));
  if (mem.summary) bits.push(promptConfig.text("summary", { summary: mem.summary }));
  const text = bits.join(promptConfig.text("memory_join"));
  return maxChars === undefined ? text : limitText(text, maxChars);
}

module.exports = {
  loadMemory,
  loadMemoryAsync,
  loadMemoryForChatter,
  readMemoryForChatter,
  memoryRevision,
  contextFactStamp,
  packMemoryPath,
  isolatedMemoryPath,
  legacyMemorySourcePath,
  saveMemory,
  rememberFact,
  openMemoryTools,
  saveCorrectedFact,
  undoMemoryChange,
  forgetFacts,
  planForgetFacts,
  enumerateMemoryCopies,
  acknowledgeMissingFacts,
  commitForgetFacts,
  clearMemory,
  memoryPromptBlock,
  fileMemoryContext,
  userProfileFacts,
  matchUserProfileFact,
  parseMemory,
  factIdForFact,
  hasOfferedUserAddress,
  noteUserAddressPrompt,
  emptyMemory,
  setCorruptNotice,
  get MEMORY_CORRUPT_NOTE() { return t("memory.recovery.backed_up"); },
  get MEMORY_UNSAVED_NOTE() { return t("memory.recovery.backup_failed"); },
};
