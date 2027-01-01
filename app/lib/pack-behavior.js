"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { compileBehaviorTree } = require("./behavior-tree");
const { t } = require("./i18n");

const BEHAVIOR_FILE = "behavior.json";
const MAX_BEHAVIOR_BYTES = 256 * 1024;

function readPackBehavior(manifest, readFile) {
  if (manifest.behavior === undefined) return undefined;
  if (manifest.behavior !== BEHAVIOR_FILE) {
    throw new Error(t("pack.behavior.reference"));
  }
  const data = readFile(BEHAVIOR_FILE, MAX_BEHAVIOR_BYTES);
  if (!data) throw new Error(t("pack.behavior.missing"));
  if (data.length > MAX_BEHAVIOR_BYTES) throw new Error(t("pack.behavior.too_large"));
  let source;
  try {
    source = JSON.parse(data.toString("utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(t("pack.behavior.invalid_json"), { cause: error });
  }
  return compileBehaviorTree(source);
}

function readFolderBehavior(manifest, dir) {
  return readPackFolderFile(dir, BEHAVIOR_FILE, readFile => readPackBehavior(manifest, readFile), {
    regular: () => t("pack.behavior.regular_file"), large: () => t("pack.behavior.too_large"),
  });
}

function readPackFolderFile(dir, filename, read, messages) {
  const file = path.join(dir, filename);
  try {
    return read((name, maxBytes) => {
      // The archive and the unpacked folder use the same canonical names,
      // even on a case-insensitive filesystem.
      const entries = fs.readdirSync(dir);
      if (!entries.includes("pack.json")) throw new Error(t("pack.behavior.manifest_name"));
      if (!entries.includes(name)) return undefined;
      const info = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!info) return undefined;
      if (!info.isFile()) throw new Error(messages.regular());
      if (info.size > maxBytes) throw new Error(messages.large());
      return fs.readFileSync(file);
    });
  } catch (error) {
    error.packDataFile = file;
    throw error;
  }
}

module.exports = { BEHAVIOR_FILE, MAX_BEHAVIOR_BYTES, readFolderBehavior, readPackBehavior, readPackFolderFile };
