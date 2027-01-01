"use strict";

const { createHash, createPublicKey, verify } = require("node:crypto");
const { TextDecoder } = require("node:util");
const { isVersion } = require("./portable-state");
const { parsePrimaryBases } = require("./update-sources");

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_SIGNATURE_BYTES = 1024;
const MAX_COMPONENT_SIZE = 2 * 1024 ** 3;
const PART_SIZE = 50 * 1024 ** 2;
const MAX_PARTS = 41;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SHA256 = /^[a-f0-9]{64}$/;
const ARCHIVE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.jpk$/;
const COMPONENT_NAMES = new Set(["runtime", "exe", "app", "voice"]);

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isUnsignedInteger = value => Number.isSafeInteger(value) && value >= 0;
const isComponentSize = value => isUnsignedInteger(value) && value <= MAX_COMPONENT_SIZE;
const isSha256 = value => typeof value === "string" && SHA256.test(value);

function decodeBase64(value, size) {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(size / 3)) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === size && decoded.toString("base64") === value ? decoded : null;
}

function matchingKeyIds(bytes, signature, trustedKeys) {
  const matches = new Set();
  for (const entry of trustedKeys) {
    if (!isRecord(entry) || typeof entry.keyId !== "string" || entry.keyId.length === 0) continue;
    const raw = decodeBase64(entry.raw32Base64, 32);
    if (!raw) continue;
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
    if (verify(null, bytes, key, signature)) matches.add(entry.keyId);
  }
  return matches;
}

function validateComponent(component) {
  if (typeof component.archive !== "string" || !ARCHIVE.test(component.archive)) {
    throw new Error("Invalid portable manifest archive name");
  }
  if (!isComponentSize(component.size) || !isComponentSize(component.unpackedSize)) {
    throw new Error("Invalid portable manifest component size");
  }
  if (!isUnsignedInteger(component.files) || !isSha256(component.sha256) || !isSha256(component.treeSha256)) {
    throw new Error("Invalid portable manifest component metadata");
  }
  if (!Array.isArray(component.parts) || component.parts.length < 1 || component.parts.length > MAX_PARTS) {
    throw new Error("Invalid portable manifest part count");
  }

  let total = 0;
  for (const [index, part] of component.parts.entries()) {
    const expectedName = `${component.archive}.${String(index + 1).padStart(3, "0")}`;
    if (!isRecord(part) || part.name !== expectedName) {
      throw new Error("Invalid portable manifest part name");
    }
    if (!isUnsignedInteger(part.size) || part.size < 1 || part.size > PART_SIZE ||
        (index < component.parts.length - 1 && part.size !== PART_SIZE)) {
      throw new Error("Invalid portable manifest part size");
    }
    if (!isSha256(part.sha256)) throw new Error("Invalid portable manifest part hash");
    total += part.size;
  }
  if (total !== component.size) throw new Error("Portable manifest part sizes do not sum to component size");
}

function validateComponents(components) {
  if (!Array.isArray(components) || components.length === 0) {
    throw new Error("Invalid portable manifest components");
  }
  const names = new Set();
  const attachments = new Set();
  for (const component of components) {
    if (!isRecord(component) || !COMPONENT_NAMES.has(component.name)) {
      throw new Error("Unknown portable manifest component");
    }
    if (names.has(component.name)) throw new Error("Repeated portable manifest component");
    names.add(component.name);
    validateComponent(component);
    for (const part of component.parts) {
      if (attachments.has(part.name)) throw new Error("Repeated portable manifest attachment");
      attachments.add(part.name);
    }
  }
}

function verifySignedDocument(bytes, signatureBytes, trustedKeys) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error("Invalid portable manifest byte length");
  }
  if (!(signatureBytes instanceof Uint8Array) || signatureBytes.byteLength < 1 ||
      signatureBytes.byteLength > MAX_SIGNATURE_BYTES) {
    throw new Error("Invalid portable manifest signature byte length");
  }
  if (!Array.isArray(trustedKeys) || trustedKeys.length === 0) {
    throw new Error("No trusted portable manifest keys");
  }
  const original = Buffer.from(bytes);
  const signature = decodeBase64(Buffer.from(signatureBytes).toString("latin1"), 64);
  if (!signature) throw new Error("Invalid portable manifest signature encoding");
  const matches = matchingKeyIds(original, signature, trustedKeys);
  if (matches.size === 0) throw new Error("Invalid portable manifest signature");

  let manifest;
  try {
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original);
    manifest = JSON.parse(json);
  } catch (cause) {
    throw new Error("Invalid portable manifest UTF-8 or JSON", { cause });
  }
  if (!isRecord(manifest) || manifest.format !== 1) throw new Error("Unsupported portable manifest format");
  if (!matches.has(manifest.keyId)) throw new Error("Portable manifest keyId did not match the signing key");
  return { manifest, sha256: createHash("sha256").update(original).digest("hex") };
}

function verifyPortableManifest(bytes, signatureBytes, trustedKeys) {
  const { manifest, sha256 } = verifySignedDocument(bytes, signatureBytes, trustedKeys);
  if (manifest.product !== require("./brand").APP_ID || manifest.channel !== "portable" ||
      !isVersion(manifest.version)) {
    throw new Error("Invalid portable manifest product, channel, or version");
  }
  if (typeof manifest.publishedAt !== "string" || typeof manifest.notes !== "string" ||
      !isUnsignedInteger(manifest.minLauncher) || !isUnsignedInteger(manifest.schemaVersion) ||
      !isUnsignedInteger(manifest.minSchema) || !isUnsignedInteger(manifest.maxSchema) ||
      typeof manifest.raisesSchema !== "boolean") {
    throw new Error("Invalid portable manifest metadata");
  }
  if (manifest.minSchema > manifest.schemaVersion || manifest.maxSchema < manifest.schemaVersion) {
    throw new Error("Invalid portable manifest schema range");
  }
  if (Object.hasOwn(manifest, "sources") && !parsePrimaryBases(manifest.sources)) {
    throw new Error("Invalid portable manifest source list");
  }
  validateComponents(manifest.components);
  return { manifest, sha256 };
}

function canReadSchema(manifest, version) {
  return manifest.minSchema <= version && version <= manifest.maxSchema;
}

module.exports = { verifySignedDocument, verifyPortableManifest, canReadSchema };
