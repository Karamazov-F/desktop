const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const durable = require("./durable-json");
const { t } = require("./i18n");

const { CARD_MAX_BYTES, assertCardBytes, isSafePackId, isSafeRoleId } = require("./safe-path");
const MAX_DECODE_BYTES = CARD_MAX_BYTES * 2;
const MAX_PNG_CHUNKS = 10000;
const V2_FIELDS = [
  "name", "description", "personality", "scenario", "first_mes", "mes_example",
  "creator_notes", "system_prompt", "post_history_instructions", "creator", "character_version",
];

function blankData() {
  return Object.fromEntries([
    ...V2_FIELDS.map((key) => [key, ""]),
    ["alternate_greetings", []], ["tags", []], ["extensions", {}],
  ]);
}

function cardPath(userData) {
  return path.join(userData, "characters.json");
}

function safeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function validateCard(raw) {
  if (!safeObject(raw) || raw.spec !== "chara_card_v2" || raw.spec_version !== "2.0" || !safeObject(raw.data)) {
    throw new Error(t("characters.card.version_unsupported"));
  }
  const data = raw.data;
  for (const field of V2_FIELDS) {
    if (typeof data[field] !== "string") throw new Error(t("characters.card.text_required", { field }));
  }
  for (const field of ["alternate_greetings", "tags"]) {
    if (!Array.isArray(data[field]) || !data[field].every((value) => typeof value === "string")) {
      throw new Error(t("characters.card.text_list_required", { field }));
    }
  }
  if (!safeObject(data.extensions)) throw new Error(t("characters.card.extensions_invalid"));
  if (Object.prototype.hasOwnProperty.call(data, "character_book")) validateBook(data.character_book);
  assertCardBytes(Buffer.byteLength(JSON.stringify(raw), "utf8"));
  return clone(raw);
}

function validateBook(book) {
  if (!safeObject(book) || !safeObject(book.extensions) || !Array.isArray(book.entries)) {
    throw new Error(t("characters.card.book_invalid"));
  }
  for (const entry of book.entries) {
    if (!safeObject(entry) || !Array.isArray(entry.keys) || !entry.keys.every((key) => typeof key === "string") ||
        typeof entry.content !== "string" || !safeObject(entry.extensions) ||
        typeof entry.enabled !== "boolean" || !Number.isFinite(entry.insertion_order)) {
      throw new Error(t("characters.card.book_entry_invalid"));
    }
  }
}

function blankCard() {
  return { spec: "chara_card_v2", spec_version: "2.0", data: blankData() };
}

function legacyCard(pack, persona) {
  const data = blankData();
  const p = persona || pack.persona || {};
  data.name = p.displayName || pack.name || pack.id;
  data.description = p.summary || "";
  data.first_mes = p.greeting || "";
  data.system_prompt = p.systemPrompt || "";
  return { spec: "chara_card_v2", spec_version: "2.0", data };
}

function readStore(userData, io = fs, { readOnly = false } = {}) {
  const file = cardPath(userData);
  if (durable.isWriteHeld(file)) throw new Error(t("characters.index.recovery_pending"));
  if (!io.existsSync(file)) return { cards: [], hiddenPackIds: [] };
  // Read errors are temporary IO failures, not proof of corrupt user data.
  const bytes = io.readFileSync(file);
  try { return parseStore(bytes); }
  catch (error) {
    if (readOnly) throw error;
    let backup;
    try { backup = durable.quarantine(file); }
    catch (cause) { throw new Error(t("characters.index.backup_failed"), { cause }); }
    require("./settings").reportDataRecovery(t("characters.index.recovered", { backup }));
    return { cards: [], hiddenPackIds: [] };
  }
}

function parseStore(bytes) {
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(t("characters.index.unreadable", { detail: error.message }), { cause: error });
  }
  if (!safeObject(parsed) || !Array.isArray(parsed.cards) || !Array.isArray(parsed.hiddenPackIds)) {
    throw new Error(t("characters.index.format_invalid"));
  }
  const seen = new Set();
  for (const row of parsed.cards) {
    if (!safeObject(row) || !isSafeRoleId(row.id) ||
        (row.resourcePackId != null && !isSafePackId(row.resourcePackId))) {
      throw new Error(t("characters.index.id_invalid"));
    }
    if (seen.has(row.id)) throw new Error(t("characters.index.id_duplicate"));
    seen.add(row.id);
    validateCard(row.card);
  }
  if (!parsed.hiddenPackIds.every(isSafePackId)) {
    throw new Error(t("characters.index.hidden_id_invalid"));
  }
  return parsed;
}

// Counts writes of the card index in this process; callers compare it to
// know a prepared role is still current without reading the file.
let storeWrites = 0;
function storeRevision() {
  return storeWrites;
}

function writeStore(userData, store) {
  storeWrites++;
  fs.mkdirSync(userData, { recursive: true });
  const file = cardPath(userData);
  if (durable.isWriteHeld(file)) throw new Error(t("characters.index.write_held"));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const body = JSON.stringify(store, null, 2);
  try {
    fs.writeFileSync(tmp, body, { encoding: "utf8", flag: "wx" });
    // On Windows rename replaces an existing regular file. The old file is retained as a backup.
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function listCards(userData, packs, settings = {}) {
  const store = readStore(userData);
  const byId = new Map(store.cards.filter((row) => !store.hiddenPackIds.includes(row.id))
    .map((row) => [row.id, row]));
  const cards = [];
  for (const pack of packs) {
    if (store.hiddenPackIds.includes(pack.id)) {
      continue;
    }
    const row = byId.get(pack.id);
    const persona = settings.personaByPack?.[pack.id];
    cards.push(row || {
      id: pack.id,
      resourcePackId: pack.id,
      card: pack.characterCard ? clone(pack.characterCard)
        : legacyCard(pack, persona ? { ...pack.persona, ...persona } : null),
      implicit: true,
    });
    byId.delete(pack.id);
  }
  cards.push(...byId.values());
  return cards;
}

function getCard(userData, packs, settings, id) {
  return listCards(userData, packs, settings).find((row) => row.id === id) || null;
}

// Self-authored cards may name an installed animation pack. No usable index returns null.
function importAnimationResourceId(card, packs) {
  const extensions = card && card.data && card.data.extensions;
  if (!safeObject(extensions) || !safeObject(extensions.desktop_pet)) return null;
  const id = extensions.desktop_pet.animation_resource_id;
  if (!isSafePackId(id) || !Array.isArray(packs) || !packs.some((pack) => pack && pack.id === id)) return null;
  return id;
}

// Unbound animation is the first installed pack; nothing is preferred by name or id.
function defaultAnimationResourceId(packs) {
  if (!Array.isArray(packs) || packs.length === 0) return null;
  const first = packs[0];
  return first && isSafePackId(first.id) ? first.id : null;
}

function importedCardResourceId(card, packs) {
  return importAnimationResourceId(card, packs) || defaultAnimationResourceId(packs);
}

function createCard(userData, packs, settings, card = blankCard(), resourcePackId = null) {
  assertBinding(packs, resourcePackId);
  const valid = validateCard(card);
  const store = readStore(userData);
  const id = `card-${crypto.randomUUID()}`;
  const row = { id, resourcePackId, card: valid };
  store.cards.push(row);
  writeStore(userData, store);
  return row;
}

// Called as the installer's final fallible step: one atomic store replacement.
function importPackCard(userData, packs, settings, pack, selectedId, create, newlyInstalled) {
  const store = readStore(userData);
  let row;
  if ((pack.persona || pack.characterCard) && create) {
    const card = pack.characterCard ? validateCard(pack.characterCard) : blankCard();
    const persona = pack.persona;
    if (!pack.characterCard) Object.assign(card.data, {
      name: persona.displayName ?? "", description: persona.systemPrompt ?? "",
      first_mes: persona.greeting ?? "",
      extensions: { desktopPet: { packId: pack.id, packVersion: pack.version } },
    });
    const id = newlyInstalled && !store.cards.some((item) => item.id === pack.id)
      ? pack.id : `card-${crypto.randomUUID()}`;
    row = { id, resourcePackId: pack.id, card: validateCard(card) };
    store.cards.push(row);
    store.hiddenPackIds = store.hiddenPackIds.filter((id) => id !== row.id);
  } else if (!pack.persona && !pack.characterCard && create) {
    const existing = getCard(userData, packs, settings, selectedId);
    if (!existing) throw new Error(t("characters.import_appearance_select"));
    row = { ...existing, resourcePackId: pack.id };
    delete row.implicit;
    const index = store.cards.findIndex((item) => item.id === row.id);
    if (index < 0) store.cards.push(row);
    else store.cards[index] = row;
  } else return null; // Update files only: never replace card content or binding.
  writeStore(userData, store);
  return row;
}

function updateCard(userData, packs, settings, id, card, resourcePackId) {
  const existing = getCard(userData, packs, settings, id);
  if (!existing) throw new Error(t("characters.edit.missing"));
  if (resourcePackId === undefined) resourcePackId = existing.resourcePackId;
  assertBinding(packs, resourcePackId);
  const valid = validateCard(card);
  const store = readStore(userData);
  const row = { id, resourcePackId: resourcePackId || null, card: valid };
  const index = store.cards.findIndex((item) => item.id === id);
  if (index < 0) store.cards.push(row);
  else store.cards[index] = row;
  if (Object.prototype.hasOwnProperty.call(settings.personaByPack || {}, id)) {
    commitCardAndSettings(userData, id, () => store, t("characters.edit.save"));
  } else writeStore(userData, store);
  return row;
}

function assertBinding(packs, id) {
  if (id != null && (!isSafePackId(id) || !packs.some((pack) => pack.id === id))) {
    throw new Error(t("characters.edit.resource_missing"));
  }
}

function assertCanDelete(userData, packs, settings, id, activeId = settings.packId) {
  const visible = listCards(userData, packs, settings);
  const existing = visible.find((row) => row.id === id);
  if (!existing) throw new Error(t("characters.edit.missing"));
  if (id === settings.packId || id === activeId) throw new Error(t("characters.edit.remove_active"));
  if (visible.length <= 1) throw new Error(t("characters.edit.remove_last"));
  return existing;
}

function deleteCard(userData, packs, settings, id, activeId) {
  assertCanDelete(userData, packs, settings, id, activeId);
  const store = readStore(userData);
  if (packs.some((pack) => pack.id === id)) {
    if (!store.hiddenPackIds.includes(id)) store.hiddenPackIds.push(id);
  } else {
    store.cards = store.cards.filter((row) => row.id !== id);
  }
  writeStore(userData, store);
}

function resetStore(userData, packs, id, io = fs) {
  if (!packs.some((pack) => pack.id === id)) throw new Error(t("characters.reset.only_bundled"));
  const store = readStore(userData, io);
  if (store.hiddenPackIds.includes(id)) throw new Error(t("characters.edit.restore_first"));
  store.cards = store.cards.filter((row) => row.id !== id);
  return store;
}

function resetPackCard(userData, packs, id) {
  writeStore(userData, resetStore(userData, packs, id));
}

// Synchronous transaction: no IPC observer can run between the two replacements.
// Unique on-disk backups remain available even if rollback is blocked by the OS.
function resetPackDefaultsAtomic(userData, packs, id, { fs: io = fs } = {}) {
  commitCardAndSettings(userData, id, () => resetStore(userData, packs, id, io), t("characters.reset_title"), io);
}

function commitCardAndSettings(userData, id, getStore, action, io = fs) {
  storeWrites++;
  const settings = require("./settings");
  // 不可写标记必须在备份和临时文件之前拒绝，否则会用读得出来的对象覆盖 settings.json。
  settings.assertSettingsWritable(userData);
  const token = `${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  const files = [cardPath(userData), settings.settingsPath(userData)].map((file) => ({
    file, backup: `${file}.reset-${token}.bak`, tmp: `${file}.reset-${token}.tmp`,
    existed: false, backedUp: false, committed: false,
  }));
  try {
    io.mkdirSync(userData, { recursive: true });
    for (const entry of files) {
      entry.existed = io.existsSync(entry.file);
      if (entry.existed) {
        io.copyFileSync(entry.file, entry.backup, fs.constants.COPYFILE_EXCL);
        entry.backedUp = true;
      }
    }
    const store = getStore();
    // Read raw disk settings, avoiding key migration and preserving unknown fields/ciphertext.
    const disk = settings.readStored(userData, io);
    if (disk.personaByPack !== undefined) {
      if (!safeObject(disk.personaByPack)) throw new Error(t("characters.edit.persona_invalid"));
      delete disk.personaByPack[id];
    }
    const bodies = [store, disk].map((value) => JSON.stringify(value, null, 2));
    files.forEach((entry, i) => io.writeFileSync(entry.tmp, bodies[i], { encoding: "utf8", flag: "wx" }));
    for (const entry of files) {
      io.renameSync(entry.tmp, entry.file);
      entry.committed = true;
    }
    files.forEach((entry) => io.rmSync(entry.tmp, { force: true }));
  } catch (error) {
    const failed = [];
    if (files.some((entry) => entry.committed)) {
      for (const entry of files) {
        try {
          if (entry.backedUp) io.copyFileSync(entry.backup, entry.file);
          else if (!entry.existed && entry.committed) io.rmSync(entry.file, { force: true });
        } catch (_) { failed.push(path.basename(entry.file)); }
      }
    }
    for (const entry of files) {
      try { io.rmSync(entry.tmp, { force: true }); } catch (_) { /* Keep backups for recovery. */ }
    }
    const message = failed.length
      ? t("characters.edit.rollback_failed", { action, files: failed.join(t("common.list_separator")) })
      : t("characters.edit.data_preserved", { action });
    throw new Error(message, { cause: error });
  }
}

function restorePackCard(userData, packs, id) {
  if (!packs.some((pack) => pack.id === id)) throw new Error(t("characters.edit.restore_resource_missing"));
  const store = readStore(userData);
  if (!store.hiddenPackIds.includes(id)) throw new Error(t("characters.edit.not_removed"));
  store.hiddenPackIds = store.hiddenPackIds.filter((value) => value !== id);
  writeStore(userData, store);
}

function parseCardJson(bytes) {
  assertCardBytes(bytes.byteLength);
  let raw;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch (error) { throw new Error(t("characters.card.json_invalid", { detail: error.message }), { cause: error }); }
  return validateCard(raw);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  return crc >>> 0;
});

function pngCrc(bytes, start, end) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeCharaChunk(kind, body) {
  const split = body.indexOf(0);
  if (split < 1 || body.toString("latin1", 0, split).toLowerCase() !== "chara") return null;
  if (kind === "tEXt") return body.subarray(split + 1).toString("latin1");
  if (kind === "zTXt") {
    if (split + 2 > body.length || body[split + 1] !== 0) throw new Error(t("characters.png.chara_compression_invalid"));
    return zlib.inflateSync(body.subarray(split + 2), { maxOutputLength: MAX_DECODE_BYTES }).toString("latin1");
  }
  // iTXt: keyword NUL compression-flag compression-method language NUL translated-keyword NUL text
  if (split + 3 >= body.length) throw new Error(t("characters.png.itxt_incomplete"));
  const compressed = body[split + 1];
  if (compressed > 1 || body[split + 2] !== 0) throw new Error(t("characters.png.itxt_compression_invalid"));
  const languageEnd = body.indexOf(0, split + 3);
  const translatedEnd = languageEnd < 0 ? -1 : body.indexOf(0, languageEnd + 1);
  if (translatedEnd < 0) throw new Error(t("characters.png.itxt_incomplete"));
  const text = body.subarray(translatedEnd + 1);
  return (compressed ? zlib.inflateSync(text, { maxOutputLength: MAX_DECODE_BYTES }) : text).toString("utf8");
}

function parseCardPng(bytes) {
  assertCardBytes(bytes.byteLength);
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error(t("characters.png.signature_invalid"));
  }
  let offset = 8;
  let encoded = null;
  let sawHeader = false;
  let sawImageData = false;
  let sawEnd = false;
  let chunks = 0;
  while (offset + 12 <= bytes.length) {
    if (++chunks > MAX_PNG_CHUNKS) throw new Error(t("characters.png.too_many_chunks"));
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error(t("characters.png.data_incomplete"));
    const kind = bytes.toString("ascii", offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (pngCrc(bytes, offset + 4, offset + 8 + length) !== bytes.readUInt32BE(offset + 8 + length)) {
      throw new Error(t("characters.png.checksum_invalid"));
    }
    if (!sawHeader) {
      if (kind !== "IHDR" || length !== 13) throw new Error(t("characters.png.header_invalid"));
      if (body.readUInt32BE(0) === 0 || body.readUInt32BE(4) === 0) throw new Error(t("characters.png.size_invalid"));
      sawHeader = true;
    } else if (kind === "IHDR") {
      throw new Error(t("characters.png.duplicate_header"));
    }
    if (kind === "IDAT") sawImageData = true;
    if (["tEXt", "zTXt", "iTXt"].includes(kind)) {
      const next = decodeCharaChunk(kind, body);
      if (next !== null) {
        if (encoded !== null) throw new Error(t("characters.png.duplicate_card"));
        encoded = next;
      }
    }
    if (kind === "IEND") {
      if (length !== 0) throw new Error(t("characters.png.end_invalid"));
      sawEnd = true;
      offset = end;
      break;
    }
    offset = end;
  }
  if (!sawEnd || !sawImageData || offset !== bytes.length) throw new Error(t("characters.png.image_missing"));
  if (!encoded || encoded.length > MAX_DECODE_BYTES || encoded.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error(t("characters.png.card_missing"));
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.toString("base64") !== encoded) throw new Error(t("characters.png.chara_encoding_invalid"));
  return parseCardJson(decoded);
}

function parseCardFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (![".json", ".png"].includes(ext)) throw new Error(t("characters.card.type_unsupported"));
  assertCardBytes(fs.statSync(filePath).size);
  const bytes = fs.readFileSync(filePath);
  return ext === ".json" ? parseCardJson(bytes) : parseCardPng(bytes);
}

module.exports = {
  blankCard, legacyCard, validateCard, readStore, listCards, getCard, createCard,
  importAnimationResourceId, defaultAnimationResourceId, importedCardResourceId,
  updateCard, importPackCard, assertCanDelete, deleteCard, resetPackCard, resetPackDefaultsAtomic, restorePackCard,
  parseCardJson, parseCardPng, parseCardFile, storeRevision,
};
