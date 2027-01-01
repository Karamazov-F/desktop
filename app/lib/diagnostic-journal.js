"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const MAX_BYTES = 2 * 1024 * 1024;
const SCHEDULE_LIMIT = 50;
const SCHEDULE_FILE = "schedules.jsonl";

async function readJournal(file, maxBytes = MAX_BYTES) {
  let handle;
  try {
    handle = await fs.open(file, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const data = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(data, 0, data.length, start);
    return data.toString("utf8", 0, bytesRead).split("\n").flatMap(line => {
      try {
        const row = JSON.parse(line);
        return row?.schemaVersion === 1 && typeof row.id === "string" ? [row] : [];
      } catch {
        return [];
      }
    });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  } finally {
    await handle?.close();
  }
}

function createJournal(file, { maxRows, maxBytes = MAX_BYTES, interval = 500 } = {}) {
  const pending = new Map();
  let timer, writing, rows, dirty = false;

  function arm() {
    if (!timer && !writing) timer = setTimeout(() => { void flush(); }, interval);
  }

  function put(row) {
    pending.set(row.id, row);
    if (pending.size > maxRows) pending.delete(pending.keys().next().value);
    arm();
  }

  async function save() {
    rows ??= new Map((await readJournal(file, maxBytes)).map(row => [row.id, row]));
    for (const [id, row] of pending) rows.set(id, row);
    dirty ||= pending.size > 0;
    pending.clear();
    const lines = [];
    let bytes = 0;
    for (const [id, row] of [...rows].reverse()) {
      const line = JSON.stringify(row) + "\n";
      const size = Buffer.byteLength(line);
      if (bytes + size > maxBytes || lines.length >= maxRows) rows.delete(id);
      else { bytes += size; lines.push(line); }
    }
    if (!dirty) return true;
    const temp = file + ".tmp";
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.unlink(temp).catch(() => {});
      await fs.writeFile(temp, lines.reverse().join(""), { flag: "wx", mode: 0o600 });
      await fs.rename(temp, file);
      dirty = false;
      return true;
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    writing ??= save().catch(() => false).finally(() => {
      writing = undefined;
      if (pending.size && rows) arm();
    });
    return writing;
  }

  async function recent() {
    if (writing) await writing;
    const saved = rows ?? new Map((await readJournal(file, maxBytes)).map(row => [row.id, row]));
    return [...new Map([...saved, ...pending]).values()].slice(-maxRows);
  }
  return { put, flush, recent, busy: () => Boolean(writing || pending.size) };
}

module.exports = { createJournal, readJournal, SCHEDULE_FILE, SCHEDULE_LIMIT };
