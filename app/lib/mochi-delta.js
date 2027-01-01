"use strict";

const crypto = require("node:crypto");
const { inflateRawSync } = require("node:zlib");
const { verifySignedDocument } = require("./portable-manifest");
const { isVersion, compareVersions } = require("./portable-state");

const PRODUCT = "app.covekin.mochi";
const ROLE = "cat-niangao";
const PACK = "resources/independent/packs/" + ROLE + ".dpet";
const LIMIT = 32 * 1024 ** 2;
const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const hash = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const bounded = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
function check(ok) {
  if (!ok) throw Object.assign(new Error("Invalid Mochi update or original files"), { code: "MOCHI_DELTA_INVALID" });
}

function verifyDelta(bytes, signature, keys) {
  const result = verifySignedDocument(bytes, signature, keys);
  const m = result.manifest;
  check(m.channel === "mochi-delta" && m.product === PRODUCT && m.roleId === ROLE &&
    !Object.hasOwn(m, "sources") && !Object.hasOwn(m, "components") && isVersion(m.version) &&
    hash(m.indexSha256) && bounded(m.unpackedSize, 2 ** 31) && bounded(m.minLauncher, 65535) &&
    m.minSchema === 0 && m.schemaVersion === 1 && m.maxSchema === 1 && m.raisesSchema === false &&
    typeof m.notes === "string" && m.notes.length <= 4096 &&
    Array.isArray(m.patches));
  if (Object.hasOwn(m, "firstRelease")) {
    check(m.firstRelease === true && m.version === "1.0.0" && m.patches.length === 0);
  } else {
    check(m.version !== "1.0.0" && bounded(m.patches.length, 96));
  }
  const seen = new Set();
  for (const p of m.patches) {
    check(isVersion(p?.from) && compareVersions(p.from, m.version) < 0 && !seen.has(p.from) &&
      (compareVersions(m.version, "1.0.0") < 0 || compareVersions(p.from, "1.0.0") >= 0) &&
      hash(p.baseSha256) && hash(p.sha256) && bounded(p.size, LIMIT) && p.size > 60 &&
      p.size < m.unpackedSize && p.name === "mochi-" + p.from + "-" + m.version + ".delta");
    seen.add(p.from);
  }
  return result;
}

// The published component digest is never key material. Only the original
// high-entropy, privately distributed role archive unlocks this release pair.
function derive(pack, salt, m, p) {
  const info = [PRODUCT, ROLE, "delta-v1", p.from, p.baseSha256, m.version, m.indexSha256].join("\n");
  return crypto.hkdfSync("sha256", pack, salt, info, 32);
}

function openDelta(bytes, pack, m, p) {
  check(bytes.length === p.size && digest(bytes) === p.sha256);
  const key = derive(pack, bytes.subarray(0, 32), m, p);
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(32, 44));
  cipher.setAuthTag(bytes.subarray(44, 60));
  const compressed = Buffer.concat([cipher.update(bytes.subarray(60)), cipher.final()]);
  const frame = inflateRawSync(compressed, { maxOutputLength: LIMIT });
  const split = frame.indexOf(10);
  check(bounded(split, 4 << 20));
  const header = JSON.parse(frame.subarray(0, split).toString());
  check(hash(m.indexSha256) && typeof header.index === "string" && digest(header.index) === m.indexSha256 &&
    Array.isArray(header.changes) && header.changes.length <= 4096);
  return { ...header, data: frame.subarray(split + 1) };
}

module.exports = { PRODUCT, ROLE, PACK, LIMIT, digest, check, verifyDelta, derive, openDelta };
