"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { createBrotliCompress, constants } = require("node:zlib");
const yauzl = require("yauzl");
const { APP_ID, PRODUCT_NAME } = require("../app/lib/brand");
const { PORTABLE } = require("../app/lib/data-layout");
const { relativeEscapes } = require("../app/lib/safe-path");
const { APP_ASAR, COMPONENTS, MAX_HEADER_BYTES, comparePaths, componentOf, resolveComponentPath, treeSha256 } =
  require("../app/lib/portable-component-layout");

const MANIFEST_NAME = "juzi-update.json";
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_COMPONENT_BYTES = 2 * 1024 ** 3;
const PART_SIZE = 50 * 1024 ** 2;
const COMPARED_COMPONENTS = ["runtime", "voice"];
const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

function addFile(group, file) {
  group.size += file.size;
  if (group.size > MAX_COMPONENT_BYTES) throw new Error(`组件 ${group.name} 解压后超过 2 GiB`);
  group.files.push(file);
}

function groupsFor(names) {
  return Object.fromEntries(names.map(name => [name, { name, size: 0, files: [] }]));
}

function assertOutsideSource(source, out) {
  const relative = path.relative(source, out);
  if (!relative || !relativeEscapes(relative)) throw new Error("输出目录必须在组件源目录之外");
}

async function collectUnpacked(root, exe) {
  const groups = groupsFor(COMPONENTS);
  async function walk(dir, prefix = "") {
    for (const name of await fsp.readdir(dir)) {
      const relative = prefix + name;
      const component = componentOf(relative, exe);
      if (component === null) continue;
      resolveComponentPath(root, relative);
      const file = path.join(dir, name);
      const info = await fsp.lstat(file);
      if (info.isDirectory()) {
        await walk(file, `${relative}/`);
      } else if (info.isFile() && (exe === undefined || info.nlink === 1)) {
        addFile(groups[component], { path: relative, size: info.size, file });
      } else {
        throw new Error(`组件条目不是普通文件或目录：${relative}`);
      }
    }
  }
  await walk(root);
  for (const group of Object.values(groups)) {
    if (group.files.length === 0) throw new Error(`缺少组件 ${group.name}`);
    group.files.sort(comparePaths);
  }
  if (!groups.app.files.some(file => file.path === APP_ASAR)) throw new Error(`缺少 ${APP_ASAR}`);
  return groups;
}

async function hashStream(stream, expectedSize) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > expectedSize) throw new Error("组件内容长度不符");
    hash.update(chunk);
  }
  if (size !== expectedSize) throw new Error("组件内容长度不符");
  return hash.digest("hex");
}

async function* checkedContents(entry) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of fs.createReadStream(entry.file)) {
    size += chunk.length;
    if (size > entry.size) throw new Error(`构建期间文件发生变化：${entry.path}`);
    hash.update(chunk);
    yield chunk;
  }
  if (size !== entry.size || hash.digest("hex") !== entry.sha256) {
    throw new Error(`构建期间文件发生变化：${entry.path}`);
  }
}

async function splitArchive(file, archive, size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_COMPONENT_BYTES) {
    throw new Error("组件压缩大小超出限制");
  }
  const parts = [];
  for (let start = 0; start < size; start += PART_SIZE) {
    const partSize = Math.min(PART_SIZE, size - start);
    const name = `${archive}.${String(parts.length + 1).padStart(3, "0")}`;
    const hash = createHash("sha256");
    let written = 0;
    await pipeline(fs.createReadStream(file, { start, end: start + partSize - 1 }), async function* (chunks) {
      for await (const chunk of chunks) {
        written += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
      if (written !== partSize) throw new Error(`组件分片长度不符：${name}`);
    }, fs.createWriteStream(path.join(path.dirname(file), name), { flags: "wx" }));
    parts.push({ name, size: partSize, sha256: hash.digest("hex") });
  }
  return parts;
}

async function indexFiles(files) {
  const entries = [];
  for (const file of files) {
    const sha256 = await hashStream(fs.createReadStream(file.file), file.size);
    entries.push({ path: file.path, size: file.size, sha256 });
  }
  return entries;
}

async function indexPortableDirectory(directory, exe) {
  const groups = await collectUnpacked(directory, exe);
  const components = {};
  for (const group of Object.values(groups)) {
    const files = await indexFiles(group.files);
    components[group.name] = { treeSha256: treeSha256(files), files };
  }
  return { format: 1, components };
}

async function makeComponent({ name, files, size: unpackedSize }, version, out) {
  // Enforce the header limit before reading file contents. Hashes have fixed width.
  const placeholder = files.map(file => ({ path: file.path, size: file.size, sha256: "0".repeat(64) }));
  if (Buffer.byteLength(JSON.stringify({ format: 1, files: placeholder })) >= MAX_HEADER_BYTES) {
    throw new Error(`组件 ${name} 的头部超过 1 MiB`);
  }
  const entries = await indexFiles(files);
  async function* payload() {
    yield Buffer.from(`${JSON.stringify({ format: 1, files: entries })}\n`);
    for (const [index, entry] of entries.entries()) {
      yield* checkedContents({ ...entry, file: files[index].file });
    }
  }

  const temp = path.join(out, `${name}.tmp`);
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(payload(), createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > MAX_COMPONENT_BYTES) throw new Error(`组件 ${name} 压缩后超过 2 GiB`);
        hash.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(temp, { flags: "wx" }));

  const sha256 = hash.digest("hex");
  const archive = `${PRODUCT_NAME}-${version}-${name}-${sha256.slice(0, 8)}.jpk`;
  const parts = await splitArchive(temp, archive, size);
  await fsp.rename(temp, path.join(out, archive));
  return { name, archive, size, sha256, unpackedSize, files: entries.length, treeSha256: treeSha256(entries), parts };
}

async function buildPortableRelease({ unpacked, out, version, keyId, notes = "" }) {
  if (typeof version !== "string" || version.length > 200 || !VERSION.test(version)) {
    throw new Error("免安装发布需要 x.y.z 正式版本号");
  }
  if (typeof keyId !== "string" || !keyId.trim()) throw new Error("免安装发布需要 --key-id");
  if (typeof notes !== "string") throw new Error("发布说明必须为字符串");
  const metadata = {
    format: 1, product: APP_ID, channel: PORTABLE, version, publishedAt: new Date().toISOString(), keyId,
    minLauncher: 1, schemaVersion: 1, minSchema: 1, maxSchema: 1, raisesSchema: false, notes,
  };
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_MANIFEST_BYTES) throw new Error("发布清单超过 64 KiB");

  const source = await fsp.realpath(unpacked);
  const dest = path.resolve(out);
  assertOutsideSource(source, dest);
  const groups = await collectUnpacked(source);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const parent = await fsp.realpath(path.dirname(dest));
  const target = path.join(parent, path.basename(dest));
  assertOutsideSource(source, target);
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("免安装发布输出目录已存在");
  const stage = await fsp.mkdtemp(path.join(parent, ".juzi-release-"));
  try {
    const components = [];
    for (const group of Object.values(groups)) components.push(await makeComponent(group, version, stage));
    const manifest = { ...metadata, components };
    const bytes = `${JSON.stringify(manifest, null, 2)}\n`;
    if (Buffer.byteLength(bytes) > MAX_MANIFEST_BYTES) throw new Error("发布清单超过 64 KiB");
    await fsp.writeFile(path.join(stage, MANIFEST_NAME), bytes, { flag: "wx" });
    await fsp.rename(stage, target);
    return { manifest, file: path.join(target, MANIFEST_NAME) };
  } catch (error) {
    await fsp.rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function comparePortableZip(zipFile, manifest) {
  if (typeof manifest?.version !== "string" || !VERSION.test(manifest.version) || !Array.isArray(manifest.components)) {
    throw new Error("本地免安装发布清单无效");
  }
  const groups = groupsFor(COMPARED_COMPONENTS);
  const prefix = `app-${manifest.version}/`;
  const seen = new Set();
  const zip = await yauzl.openPromise(zipFile, { lazyEntries: true, autoClose: false, strictFileNames: true });
  try {
    for await (const entry of zip.eachEntry()) {
      if (!entry.fileName.startsWith(prefix) || entry.fileName.endsWith("/")) continue;
      const relative = entry.fileName.slice(prefix.length);
      const group = groups[componentOf(relative)];
      if (!group) continue;
      resolveComponentPath(__dirname, relative);
      const folded = relative.toLowerCase();
      if (seen.has(folded)) throw new Error(`CI ZIP 有重复的组件路径：${relative}`);
      seen.add(folded);
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (unixType && unixType !== 0o100000) throw new Error(`CI ZIP 组件条目不是普通文件：${relative}`);
      const member = { path: relative, size: entry.uncompressedSize };
      addFile(group, member);
      member.sha256 = await hashStream(await zip.openReadStreamPromise(entry), member.size);
    }
  } finally {
    zip.close();
  }

  const mismatches = [];
  for (const { name, files } of Object.values(groups)) {
    const local = manifest.components.filter(component => component?.name === name);
    if (local.length !== 1 || !/^[a-f0-9]{64}$/.test(local[0].treeSha256)) {
      throw new Error(`本地清单缺少有效的 ${name} 树哈希`);
    }
    if (files.length === 0 || treeSha256(files.sort(comparePaths)) !== local[0].treeSha256) mismatches.push(name);
  }
  if (mismatches.length) throw new Error(`CI ZIP 与本地组件的树哈希不一致：${mismatches.join(", ")}`);
}

module.exports = { MANIFEST_NAME, buildPortableRelease, comparePortableZip, indexPortableDirectory, splitArchive };
