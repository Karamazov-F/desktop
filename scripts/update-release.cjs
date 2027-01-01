"use strict";
// Release metadata generator for both NSIS installer (--dist) and portable (--portable/--compare).
// Intentionally imports installerFileName from app/lib/brand so release metadata and
// app packaging share a single source of truth for the installer filename format.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { parseArgs } = require("node:util");
const yaml = require("../app/node_modules/js-yaml");
const semver = require("../app/node_modules/semver");
const { installerFileName } = require("../app/lib/brand");

function makeReleaseMetadata(distDir, io = fs) {
  const dist = path.resolve(distDir);
  const latest = yaml.load(io.readFileSync(path.join(dist, "latest.yml"), "utf8"));
  const version = latest && latest.version;
  if (typeof version !== "string" || !semver.valid(version) || semver.prerelease(version)) {
    throw new Error("latest.yml 的正式版本号无效");
  }
  const packageVersion = JSON.parse(io.readFileSync(path.join(__dirname, "../app/package.json"), "utf8")).version;
  if (version !== packageVersion) throw new Error("latest.yml 版本与 app/package.json 不一致");
  const installer = installerFileName(version);
  const entry = Array.isArray(latest.files) && latest.files.find(row => {
    if (!row || typeof row.url !== "string") return false;
    let decoded;
    try { decoded = decodeURIComponent(row.url); } catch { return false; }
    return decoded === installer;
  });
  if (!entry || !/^[A-Za-z0-9+/]{86}==$/.test(entry.sha512 || "")) {
    throw new Error("latest.yml 缺少安装包或 SHA512");
  }
  let topLevelPath;
  try { topLevelPath = decodeURIComponent(latest.path); } catch { /* invalid path */ }
  if (topLevelPath !== installer) throw new Error("latest.yml 顶层安装包路径不一致");
  if (typeof latest.sha512 === "string" && latest.sha512 !== entry.sha512) {
    throw new Error("latest.yml 的 SHA512 字段不一致");
  }
  const file = path.join(dist, installer);
  const info = io.lstatSync(file);
  if (!info.isFile()) throw new Error("安装包不是普通文件");
  if (entry.size !== undefined && entry.size !== info.size) throw new Error("安装包大小与 latest.yml 不符");
  const hash = crypto.createHash("sha512"), buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = io.openSync(file, "r");
  try {
    for (;;) {
      const bytes = io.readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally { io.closeSync(fd); }
  const actual = hash.digest("base64");
  if (actual !== entry.sha512) throw new Error("安装包 SHA512 与 latest.yml 不符");
  const blockmap = `${installer}.blockmap`;
  if (!io.lstatSync(path.join(dist, blockmap)).isFile()) throw new Error("缺少安装包 blockmap");
  return { version, updater: true, schemaVersion: 1, minSchema: 1, maxSchema: 1, installer };
}

function writeReleaseMetadata(distDir, io = fs) {
  const meta = makeReleaseMetadata(distDir, io);
  const file = path.join(path.resolve(distDir), "desktop-pet-release.json");
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    io.writeFileSync(temp, `${JSON.stringify(meta, null, 2)}\n`, { flag: "wx" });
    io.renameSync(temp, file);
  } finally {
    if (io.existsSync(temp)) io.unlinkSync(temp);
  }
  return { meta, file };
}

const USAGE = "用法：node scripts/update-release.cjs --dist app/dist\n" +
  "      node scripts/update-release.cjs --portable <win-unpacked> --key-id <id> [--out <目录>] [--notes <说明>]\n" +
  "      node scripts/update-release.cjs --compare <CI zip> [--out <目录>]";

async function main(args, stdout) {
  if (args.length === 2 && args[0] === "--dist") {
    const { meta, file } = writeReleaseMetadata(args[1]);
    stdout.write(`已生成 ${file} (${meta.version})\n`);
    return;
  }

  const { values } = parseArgs({ args, options: {
    portable: { type: "string" }, compare: { type: "string" }, out: { type: "string" },
    "key-id": { type: "string" }, notes: { type: "string" },
  } });
  const out = values.out ?? path.join(__dirname, "../app/dist/portable-update");
  if (!out || (values.portable !== undefined) === (values.compare !== undefined) || !(values.portable || values.compare)) {
    throw new Error(USAGE);
  }

  const { MANIFEST_NAME, buildPortableRelease, comparePortableZip } = require("./portable-release.cjs");
  if (values.compare) {
    if (values["key-id"] !== undefined || values.notes !== undefined) throw new Error(USAGE);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, MANIFEST_NAME), "utf8"));
    await comparePortableZip(values.compare, manifest);
    stdout.write("CI ZIP 的 runtime 和 voice 树哈希与本地清单一致\n");
    return;
  }
  const { version } = require("../app/package.json");
  const { file } = await buildPortableRelease({
    unpacked: values.portable, out, version, keyId: values["key-id"], notes: values.notes,
  });
  stdout.write(`已生成 ${file} (${version})\n`);
}

async function runRelease(args, { stdout, stderr } = process) {
  try {
    await main(args, stdout);
    return 0;
  } catch (error) {
    stderr.write(`发布元数据生成失败：${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  runRelease(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { makeReleaseMetadata, writeReleaseMetadata, runRelease };
