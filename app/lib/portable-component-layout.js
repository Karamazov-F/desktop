"use strict";

const { createHash } = require("node:crypto");
const { resolveInside } = require("./safe-path");

const COMPONENTS = ["runtime", "exe", "app", "voice"];
const MAX_HEADER_BYTES = 1024 ** 2;
const APP_ASAR = "resources/app.asar";
// The root launcher and the program inside each version directory share this name.
const EXE = (require("./independent").product?.exe ?? "Covekin") + ".exe";

function componentOf(file, exe = EXE) {
  const name = file.toLowerCase();
  if (name === ".complete" || name === "components.json" ||
      name === "resources/packs" || name.startsWith("resources/packs/")) return null;
  if (name === "resources/characters" || name.startsWith("resources/characters/")) {
    throw new Error("Portable build contains resources/characters");
  }
  if (name === exe.toLowerCase()) return "exe";
  if (name.startsWith("resources/independent/")) return "app";
  if (name === APP_ASAR || name.startsWith(`${APP_ASAR}.unpacked/`)) return "app";
  if (name.startsWith("resources/voice/")) return "voice";
  return "runtime";
}

function comparePaths(left, right) {
  if (left.path === right.path) return 0;
  return left.path < right.path ? -1 : 1;
}

function treeSha256(sortedFiles) {
  // Portable archive paths are sorted by UTF-16 code units, independently of locale.
  const pathHashes = sortedFiles.map(file => [file.path, file.sha256]);
  return createHash("sha256").update(JSON.stringify(pathHashes)).digest("hex");
}

function resolveComponentPath(root, file) {
  if (typeof file !== "string" || /[\\<>"|?*\u0000-\u001f]/.test(file) ||
      /(?:^|\/)(?:com|lpt)[\u00b9\u00b2\u00b3](?:[./]|$)/i.test(file)) {
    throw new Error(`Invalid component path: ${file}`);
  }
  return resolveInside(root, file);
}

module.exports = { APP_ASAR, COMPONENTS, EXE, MAX_HEADER_BYTES, comparePaths, componentOf, resolveComponentPath, treeSha256 };
