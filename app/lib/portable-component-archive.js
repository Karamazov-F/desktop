"use strict";

const { createHash } = require("node:crypto");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createBrotliDecompress } = require("node:zlib");
const { MAX_HEADER_BYTES, comparePaths, componentOf, resolveComponentPath, treeSha256 } = require("./portable-component-layout");

function invalidArchive(message) {
  return Object.assign(new Error(message), { code: "PORTABLE_COMPONENT_INVALID" });
}

async function joinComponentParts({ component, files, archive, io, signal }) {
  const hash = createHash("sha256");
  let size = 0;
  async function* archiveBytes() {
    for (const file of files) {
      for await (const chunk of io.createReadStream(file, { signal })) {
        size += chunk.length;
        if (size > component.size) throw invalidArchive("Update archive exceeds its signed size");
        hash.update(chunk);
        yield chunk;
      }
    }
    if (size !== component.size || hash.digest("hex") !== component.sha256) {
      throw invalidArchive("Update archive does not match the signed catalog");
    }
  }
  await pipeline(archiveBytes(), io.createWriteStream(archive, { flags: "wx" }), { signal });
}

function validateHeader(header, component, staging) {
  const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header));
  if (parsed?.format !== 1) throw invalidArchive("Invalid update archive header");
  return validateFiles(parsed.files, component, staging);
}

function validateFiles(entries, component, staging, exe) {
  if (!Array.isArray(entries) || !entries.length || entries.length !== component.files) {
    throw invalidArchive("Invalid update archive header");
  }
  const files = [];
  const used = new Set();
  const directories = new Set();
  let size = 0;
  for (const entry of entries) {
    const relative = entry?.path;
    const target = resolveComponentPath(staging, relative);
    if (componentOf(relative, exe) !== component.name || !Number.isSafeInteger(entry.size) ||
        entry.size < 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      throw invalidArchive("Invalid update archive entry");
    }
    const folded = relative.toLowerCase();
    if (used.has(folded) || directories.has(folded)) throw invalidArchive("Duplicate update archive path");
    used.add(folded);
    for (let parent = folded.lastIndexOf("/"); parent !== -1; parent = folded.lastIndexOf("/", parent - 1)) {
      const dir = folded.slice(0, parent);
      if (used.has(dir)) throw invalidArchive("Update archive file conflicts with a directory");
      directories.add(dir);
    }
    files.push({ path: relative, size: entry.size, sha256: entry.sha256, target });
    size += entry.size;
    if (size > component.unpackedSize) throw invalidArchive("Unpacked update exceeds its signed size");
  }
  if (size !== component.unpackedSize || treeSha256([...files].sort(comparePaths)) !== component.treeSha256) {
    throw invalidArchive("Unpacked update does not match the signed file index");
  }
  return files;
}

async function unpackComponent({ component, archive, staging, io, signal }) {
  let index;
  await pipeline(io.createReadStream(archive), createBrotliDecompress(), async (stream) => {
    const chunks = stream[Symbol.asyncIterator]();
    let buffer = Buffer.alloc(0);
    async function readMore() {
      const { value, done } = await chunks.next();
      buffer = done ? Buffer.alloc(0) : value;
      return !done;
    }

    let headerSize = 0;
    const headerChunks = [];
    while (await readMore()) {
      const newline = buffer.indexOf(10);
      const section = newline < 0 ? buffer : buffer.subarray(0, newline);
      headerSize += section.length;
      if (headerSize >= MAX_HEADER_BYTES) throw invalidArchive("Update archive header is too large");
      headerChunks.push(section);
      if (newline < 0) continue;
      index = validateHeader(Buffer.concat(headerChunks, headerSize), component, staging);
      buffer = buffer.subarray(newline + 1);
      break;
    }
    if (!index) throw invalidArchive("Missing update archive header");

    for (const entry of index) {
      const hash = createHash("sha256");
      async function* fileBytes() {
        let left = entry.size;
        while (left > 0) {
          if (buffer.length === 0 && !await readMore()) throw invalidArchive("Incomplete update archive file");
          const bytes = buffer.subarray(0, left);
          buffer = buffer.subarray(bytes.length);
          left -= bytes.length;
          hash.update(bytes);
          yield bytes;
        }
        if (hash.digest("hex") !== entry.sha256) throw invalidArchive("Update archive file hash mismatch");
      }
      await io.promises.mkdir(path.dirname(entry.target), { recursive: true });
      await pipeline(fileBytes(), io.createWriteStream(entry.target, { flags: "wx" }), { signal });
    }
    if (buffer.length || await readMore()) throw invalidArchive("Unexpected data at the end of the update archive");
  }, { signal });
  return index.map(({ path, size, sha256 }) => ({ path, size, sha256 }));
}

module.exports = { joinComponentParts, unpackComponent, validateFiles };
