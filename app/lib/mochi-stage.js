"use strict";

const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { validateFiles } = require("./portable-component-archive");
const { COMPONENTS } = require("./portable-component-layout");
const { hasSignedBytes } = require("./portable-download");
const { PRODUCT, ROLE, PACK, LIMIT, digest, check, openDelta } = require("./mochi-delta");

const EXE = "Mochi.exe";
const critical = [EXE, "resources/app.asar", "resources/independent/cards.json", PACK, "resources/independent/collection.json"];

function inventory(index, dir, version) {
  const parsed = JSON.parse(index);
  check(parsed.format === 1 && Object.keys(parsed.components).length === COMPONENTS.length);
  const files = new Map();
  let total = 0;
  for (const name of COMPONENTS) {
    const { treeSha256, files: entries } = parsed.components[name];
    const unpackedSize = entries.reduce((n, file) => n + file.size, 0);
    total += unpackedSize;
    check(Number.isSafeInteger(total) && total <= 2 ** 31);
    for (const file of validateFiles(entries, { name, treeSha256, unpackedSize, files: entries.length }, dir, EXE)) {
      files.set(file.path, file);
    }
  }
  check(critical.every(name => files.has(name)) && files.get(PACK).size <= LIMIT);
  const marker = [PRODUCT, ROLE, version, ...critical.map(name => files.get(name).sha256)].join("\n");
  return { files, marker, total };
}

async function readPlain(io, file, max) {
  const info = await io.promises.lstat(file);
  check(info.isFile() && info.nlink === 1 && info.size <= max);
  return io.promises.readFile(file);
}

async function checkTree(io, dir, version, expected, signal) {
  try {
    return await validateTree(io, dir, version, expected, signal);
  } catch (cause) {
    if (cause.code === "ENOENT" || cause.code === "ENOTDIR") {
      throw Object.assign(new Error("Incomplete Mochi release", { cause }), { code: "MOCHI_DELTA_INVALID" });
    }
    throw cause;
  }
}

async function validateTree(io, dir, version, expected, signal) {
  check((await io.promises.lstat(dir)).isDirectory());
  const index = await readPlain(io, path.join(dir, "components.json"), 4 << 20);
  check(digest(index) === expected);
  const tree = inventory(index, dir, version);
  check((await readPlain(io, path.join(dir, ".complete"), 2048)).toString() === tree.marker);
  // Reject extra files, links (including junctions) and partial copies before
  // consuming an original or recovering a promoted-but-unregistered version.
  const remaining = new Set([...tree.files.keys(), ".complete", "components.json"]);
  async function walk(relative) {
    for (const name of await io.promises.readdir(path.join(dir, relative))) {
      signal?.throwIfAborted();
      const file = relative + name;
      const info = await io.promises.lstat(path.join(dir, file));
      if (info.isDirectory()) {
        check([...remaining].some(item => item.startsWith(file + "/")));
        await walk(file + "/");
      } else {
        check(info.isFile() && info.nlink === 1 && remaining.delete(file));
        const entry = tree.files.get(file);
        if (entry) check(await hasSignedBytes(io, entry.target, entry));
      }
    }
  }
  await walk("");
  check(!remaining.size);
  return tree;
}

async function stageDelta({ io, working, program, manifest, patch, archive, signal }) {
  const base = await checkTree(io, working, patch.from, patch.baseSha256, signal);
  const pack = await readPlain(io, base.files.get(PACK).target, LIMIT);
  const { changes, index, data } = openDelta(await readPlain(io, archive, LIMIT), pack, manifest, patch);
  const target = inventory(index, program, manifest.version);
  check(target.total === manifest.unpackedSize);
  let cursor = 0, step = 0;
  for (const file of target.files.values()) {
    signal?.throwIfAborted();
    const old = base.files.get(file.path);
    await io.promises.mkdir(path.dirname(file.target), { recursive: true });
    if (old?.sha256 === file.sha256) {
      await io.promises.copyFile(old.target, file.target, io.constants.COPYFILE_EXCL);
      continue;
    }
    const change = changes[step++];
    check(change?.path === file.path && Array.isArray(change.ops));
    async function* bytes() {
      let written = 0;
      for (const [offset, length] of change.ops) {
        signal?.throwIfAborted();
        check(Number.isSafeInteger(length) && length > 0 && Number.isSafeInteger(offset) && written + length <= file.size);
        if (offset === -1) {
          check(cursor + length <= data.length);
          yield data.subarray(cursor, cursor + length);
          cursor += length;
        } else {
          check(old && offset >= 0 && offset + length <= old.size);
          yield* io.createReadStream(old.target, { start: offset, end: offset + length - 1 });
        }
        written += length;
      }
      check(written === file.size);
    }
    await pipeline(bytes(), io.createWriteStream(file.target, { flags: "wx" }), { signal });
  }
  check(cursor === data.length && step === changes.length);
  await io.promises.writeFile(path.join(program, "components.json"), index, { flag: "wx" });
  await io.promises.writeFile(path.join(program, ".complete"), target.marker, { flag: "wx" });
  await checkTree(io, program, manifest.version, manifest.indexSha256, signal);
}

module.exports = { inventory, checkTree, stageDelta };
