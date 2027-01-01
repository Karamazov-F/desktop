"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { writeAtomic } = require("./durable-json");
const paths = require("./paths");
const promptSnapshot = new (require("node:async_hooks").AsyncLocalStorage)();

const BUNDLED_PROMPTS = path.join(__dirname, "..", "prompts");
const FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(?:md|json)$/i;
const LAYERS = new Set(["", "config", "layer-mid", "skills"]);

function userPromptDir(userData) {
  return path.join(userData, "prompt-overrides");
}

function currentPromptDir() {
  if (paths.isPackaged()) return null;
  if (process.versions.electron && process.type === "browser") {
    return userPromptDir(require("electron").app.getPath("userData"));
  }
  return process.env.PET_USER_DATA ? userPromptDir(process.env.PET_USER_DATA) : null;
}

function layerPath(dir, layer) {
  if (!LAYERS.has(layer)) throw new Error("Invalid prompt layer");
  return layer ? path.join(dir, layer) : dir;
}

function promptPath(dir, layer, name) {
  if (typeof name !== "string" || !FILENAME.test(name)) throw new Error("Invalid prompt filename");
  return path.join(layerPath(dir, layer), name);
}

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function plainFile(file) {
  const info = stat(file);
  if (info && !info.isFile()) throw new Error("Invalid prompt file");
  return Boolean(info);
}

function plainDirectory(dir) {
  const info = stat(dir);
  if (info && !info.isDirectory()) throw new Error("Invalid prompt directory");
  return Boolean(info);
}

function overrideFile(layer, name, overrideDir = currentPromptDir()) {
  if (!overrideDir) return null;
  const file = promptPath(overrideDir, layer, name);
  plainDirectory(overrideDir);
  if (layer) plainDirectory(path.dirname(file));
  return file;
}

function resolvePrompt(layer, name, { dir, overrideDir = dir ? null : currentPromptDir() } = {}) {
  const bundled = promptPath(BUNDLED_PROMPTS, layer, name);
  const override = overrideFile(layer, name, overrideDir);
  if (override && plainFile(override)) return override;
  const file = dir ? path.join(dir, name) : bundled;
  plainFile(file);
  return file;
}

function readPrompt(layer, name, options) {
  const snapshot = promptSnapshot.getStore();
  if (snapshot && !options?.dir && options?.overrideDir === undefined) {
    promptPath(BUNDLED_PROMPTS, layer, name);
    const value = snapshot.text.get(`${layer}/${name}`);
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error("Missing prompt: " + name);
    return value;
  }
  return fs.readFileSync(resolvePrompt(layer, name, options), "utf8");
}

function fileNames(dir) {
  if (!plainDirectory(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(entry =>
    entry.isFile() && FILENAME.test(entry.name)).map(entry => entry.name);
}

function listPromptNames(layer, { dir, overrideDir } = {}) {
  const snapshot = promptSnapshot.getStore();
  if (overrideDir === undefined) overrideDir = dir ? null : snapshot ? snapshot.overrideDir : currentPromptDir();
  if (snapshot && !dir && overrideDir === snapshot.overrideDir) return [...snapshot.names.get(layer)];
  const names = fileNames(dir || layerPath(BUNDLED_PROMPTS, layer));
  // Mid overrides replace existing modules. A retired module may still be on disk.
  if (layer !== "layer-mid" && overrideDir && plainDirectory(overrideDir)) {
    names.push(...fileNames(layerPath(overrideDir, layer)));
  }
  return [...new Set(names)].sort();
}

// Per-turn async reads preserve author edits on the next turn without sync IO
// during prompt assembly. AsyncLocalStorage keeps concurrent turns isolated.
async function withPromptSnapshot(invoke, { overrideDir = currentPromptDir() } = {}) {
  const text = new Map(), names = new Map();
  async function entries(dir) {
    try {
      const info = await fs.promises.lstat(dir);
      if (!info.isDirectory()) throw new Error("Invalid prompt directory");
      return await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  }
  await Promise.all([...LAYERS].map(async layer => {
    const base = layerPath(BUNDLED_PROMPTS, layer), custom = overrideDir && layerPath(overrideDir, layer);
    const [bundled, overrides] = await Promise.all([entries(base), custom ? entries(custom) : []]);
    const files = new Map(bundled.filter(e => e.isFile() && FILENAME.test(e.name)).map(e => [e.name, path.join(base, e.name)]));
    for (const entry of overrides) {
      if (FILENAME.test(entry.name) && (layer !== "layer-mid" || files.has(entry.name))) {
        files.set(entry.name, path.join(custom, entry.name));
      }
    }
    names.set(layer, [...files.keys()].sort());
    await Promise.all([...files].map(async ([name, file]) => {
      try {
        if (!(await fs.promises.lstat(file)).isFile()) throw new Error("Invalid prompt file");
        text.set(`${layer}/${name}`, await fs.promises.readFile(file, "utf8"));
      } catch (error) { text.set(`${layer}/${name}`, error); }
    }));
  }));
  return promptSnapshot.run({ text, names, overrideDir }, invoke);
}

function savePrompt(layer, name, bytes, overrideDir) {
  const file = overrideFile(layer, name, overrideDir);
  if (!file) throw new Error("Prompt override directory is unavailable");
  plainFile(file);
  writeAtomic(file, bytes);
}

function resetPrompt(layer, name, overrideDir) {
  const file = overrideFile(layer, name, overrideDir);
  if (file && plainFile(file)) fs.unlinkSync(file);
}

module.exports = {
  BUNDLED_PROMPTS, LAYERS, userPromptDir, currentPromptDir, layerPath, promptPath,
  plainFile, plainDirectory, fileNames, readPrompt, listPromptNames, savePrompt, resetPrompt,
  withPromptSnapshot,
};
