"use strict";

const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { COMPONENTS, EXE } = require("./portable-component-layout");
const { joinComponentParts, unpackComponent, validateFiles } = require("./portable-component-archive");
const { downloadPart, hasSignedBytes } = require("./portable-download");
const { canReadSchema } = require("./portable-manifest");
const { canOfferUpdate } = require("./portable-state");
const { createPortableStateStore } = require("./portable-state-store");
const { sourcesForState, MOCHI_SOURCE } = require("./update-sources");

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CACHED_PART = /^[a-f0-9]{64}(?:\.part)?$/;
const STAGING_DIR = /^app-[0-9.]+-[a-f0-9-]{36}\.partial$/;
const KEEP_PARTIAL_MS = 7 * 24 * 60 * 60 * 1000;
const RESERVED_DISK_BYTES = 200 * 1024 ** 2;

function unavailable() {
  return Object.assign(new Error("This portable update is no longer available"), { code: "PORTABLE_UPDATE_UNAVAILABLE" });
}

async function existingIndex(io, dir) {
  try {
    const file = path.join(dir, "components.json");
    const info = await io.promises.lstat(file);
    if (!info.isFile() || info.size > 5 * 1024 ** 2) return null;
    const parsed = JSON.parse(await io.promises.readFile(file, "utf8"));
    return parsed?.format === 1 ? parsed : null;
  } catch {
    return null;
  }
}

async function reusableFiles(io, dir, component, saved, signal) {
  if (saved?.treeSha256 !== component.treeSha256) return null;
  try {
    const files = validateFiles(saved.files, component, dir);
    for (const file of files) {
      signal?.throwIfAborted();
      if (!await hasSignedBytes(io, file.target, file)) return null;
    }
    return files;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function copyComponent(io, stage, files, signal) {
  for (const file of files) {
    signal?.throwIfAborted();
    const target = path.join(stage, file.path);
    await io.promises.mkdir(path.dirname(target), { recursive: true });
    try {
      await io.promises.link(file.target, target);
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS", "EOPNOTSUPP", "ENOTSUP", "EXDEV", "EMLINK", "EISDIR"].includes(error.code)) throw error;
      await io.promises.copyFile(file.target, target, io.constants.COPYFILE_EXCL);
    }
  }
}

async function discardTemporary(io, directory, predicate, cutoff) {
  let entries;
  try {
    entries = await io.promises.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!predicate(entry)) continue;
    const item = path.join(directory, entry.name);
    try {
      if (cutoff !== undefined && (await io.promises.lstat(item)).mtimeMs > cutoff) continue;
      await io.promises.rm(item, { force: true, recursive: entry.isDirectory() });
    } catch {
      // Locked temporary transfers can be retried on the next startup.
    }
  }
}

function createPortableDownloadService({ exePath, io, request, sources, independent = MOCHI_SOURCE, readSchema, beforeReady = () => {}, store = createPortableStateStore({ exePath }) }) {
  const root = path.dirname(path.dirname(path.resolve(exePath)));
  const update = path.join(root, ".update");
  const staging = path.join(update, "staging");
  const downloads = path.join(update, "downloads");
  let active = null;
  let cleaning;

  async function stageUpdate({ manifest, sha256 }, onProgress, signal) {
    await cleaning;
    const { version, components } = manifest;
    const delta = manifest.channel === "mochi-delta";
    const exe = delta ? "Mochi.exe" : EXE;
    if (!VERSION.test(version) || delta !== Boolean(independent)) throw unavailable();
    if (!delta && (components.length !== COMPONENTS.length ||
        new Set(components.map(component => component.name)).size !== COMPONENTS.length)) throw unavailable();
    const event = { row: "P3", version, sha256 };
    const target = path.join(root, "app-" + version);
    const state = store.read();
    const patch = delta && manifest.patches.find(part => part.from === state.current);
    if (delta && !patch) throw unavailable();
    const downloadSources = delta ? [independent] : sources ?? sourcesForState(state);
    const eligible = latest => (!delta || latest.current === patch.from) && latest.pendingKind !== "manual" && canOfferUpdate(latest, event) &&
      manifest.minLauncher <= latest.launcherVersion && (!readSchema || canReadSchema(manifest, readSchema()));
    if (!eligible(state)) throw unavailable();

    if (await statIfPresent(target)) {
      // A power loss between promotion and the state write can leave a
      // complete program behind. Recheck it before reserving disk or downloading.
      onProgress({ verifying: true });
      const result = await store.update(async latest => {
        signal?.throwIfAborted();
        if (!eligible(latest) || !(await statIfPresent(target))?.isDirectory()) throw unavailable();
        if (delta) {
          await require("./mochi-stage").checkTree(io, target, version, manifest.indexSha256, signal);
          await beforeReady(signal);
          signal?.throwIfAborted();
          return event;
        }
        const saved = await existingIndex(io, target);
        if (saved?.manifestSha256 !== sha256) throw unavailable();
        for (const component of components) {
          if (!await reusableFiles(io, target, component, saved.components?.[component.name], signal)) throw unavailable();
        }
        await beforeReady(signal);
        signal?.throwIfAborted();
        const marker = path.join(target, ".complete");
        const existingMarker = await statIfPresent(marker);
        if (existingMarker) {
          if (!existingMarker.isFile() || existingMarker.size !== sha256.length ||
              await io.promises.readFile(marker, "utf8") !== sha256) throw unavailable();
        } else {
          await io.promises.writeFile(marker, sha256, { flag: "wx" });
        }
        return event;
      });
      if (result.pending !== version || result.pendingKind !== "update") throw unavailable();
      return [path.join(target, exe)];
    }

    const working = path.join(root, "app-" + state.current);
    const reusable = new Map();
    const local = !delta && await existingIndex(io, working);
    for (const component of components ?? []) {
      const files = await reusableFiles(io, working, component, local?.components?.[component.name], signal);
      if (files) reusable.set(component.name, files);
    }
    const downloadBytes = delta ? patch.size : components.reduce((sum, component) => sum + (reusable.has(component.name) ? 0 : component.size), 0);
    const unpackedBytes = delta ? manifest.unpackedSize : components.reduce((sum, component) => sum + component.unpackedSize, 0);
    const largestArchive = delta ? 0 : Math.max(0, ...components.filter(component => !reusable.has(component.name)).map(component => component.size));
    const { bavail, bsize } = await io.promises.statfs(root);
    if (bavail * bsize < downloadBytes + unpackedBytes + largestArchive + RESERVED_DISK_BYTES) {
      throw Object.assign(new Error("Insufficient disk space for the portable update"), { code: "PORTABLE_UPDATE_DISK_SPACE" });
    }
    for (const dir of [staging, downloads]) await io.promises.mkdir(dir, { recursive: true });
    const temporary = path.join(staging, "app-" + version + "-" + randomUUID() + ".partial");
    await io.promises.mkdir(temporary);
    const program = path.join(temporary, "program");
    const archive = path.join(temporary, "component.jpk");
    let completed = 0;
    const completedParts = new Set();
    let moved = false;
    try {
      await io.promises.mkdir(program);
      const index = { format: 1, manifestSha256: sha256, components: {} };
      const start = Date.now();
      let transferredBytes = 0;
      async function fetchPart(part) {
        const file = await downloadPart({
          part, version, directory: downloads, io, request, sources: downloadSources, signal,
          onProgress({ source, received, transferred }) {
            transferredBytes += transferred;
            const total = downloadBytes;
            onProgress({
              percent: total ? (completed + received) / total * 100 : 100,
              transferred: completed + received,
              total,
              bytesPerSecond: transferredBytes * 1000 / Math.max(Date.now() - start, 1),
              source,
            });
          },
        });
        completedParts.add(file);
        completed += part.size;
        return file;
      }
      if (delta) {
        const file = await fetchPart(patch);
        onProgress({ verifying: true });
        await require("./mochi-stage").stageDelta({ io, working, program, manifest, patch, archive: file, signal });
      } else {
        for (const component of components) {
          signal?.throwIfAborted();
          let files = reusable.get(component.name);
          if (files) {
            await copyComponent(io, program, files, signal);
          } else {
            const parts = [];
            for (const part of component.parts) {
              parts.push(await fetchPart(part));
            }
            await joinComponentParts({ component, files: parts, archive, io, signal });
            files = await unpackComponent({ component, archive, staging: program, io, signal });
            await io.promises.unlink(archive);
          }
          index.components[component.name] = {
            treeSha256: component.treeSha256,
            files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
          };
        }
        if (!(await io.promises.lstat(path.join(program, EXE))).isFile()) throw unavailable();
        await io.promises.writeFile(path.join(program, "components.json"), JSON.stringify(index), { flag: "wx" });

        await io.promises.writeFile(path.join(program, ".complete"), sha256, { flag: "wx" });
        onProgress({ verifying: true });
      }
      const result = await store.update(async latest => {
        signal?.throwIfAborted();
        if (!eligible(latest)) throw unavailable();
        if (await statIfPresent(target)) throw unavailable();
        await beforeReady(signal);
        signal?.throwIfAborted();
        await io.promises.rename(program, target);
        moved = true;
        return event;
      });
      if (result.pending !== version || result.pendingKind !== "update") throw unavailable();
      for (const part of completedParts) await io.promises.rm(part, { force: true }).catch(() => {});
      return [path.join(target, exe)];
    } catch (error) {
      // In ordinary failures roll back an unpublished program into staging. If
      // the process crashes, the signed files can be reverified and registered.
      if (moved) await io.promises.rename(target, program).catch(() => {});
      throw error;
    } finally {
      await io.promises.rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }

  function download(candidate, onProgress = () => {}) {
    if (active) throw unavailable();
    const controller = new AbortController();
    const done = stageUpdate(candidate, onProgress, controller.signal).finally(() => { active = null; });
    active = { controller, done };
    return done;
  }

  async function cancel() {
    if (!active) return;
    const { controller, done } = active;
    controller.abort();
    await done.catch(() => {});
  }

  async function statIfPresent(file) {
    try {
      return await io.promises.lstat(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }

  function cleanTemporary() {
    if (active) return cleaning;
    if (!cleaning) {
      cleaning = (async () => {
        await discardTemporary(io, staging, item => item.isDirectory() && STAGING_DIR.test(item.name));
        await discardTemporary(io, downloads, item => item.isFile() && CACHED_PART.test(item.name), Date.now() - KEEP_PARTIAL_MS);
      })().finally(() => { cleaning = null; });
    }
    return cleaning;
  }

  async function estimatedBytes({ manifest }) {
    if (independent) {
      const part = manifest.patches?.find(p => p.from === store.read().current);
      if (!part) throw unavailable();
      return part.size;
    }
    const dir = path.join(root, "app-" + store.read().current);
    const index = await existingIndex(io, dir);
    return manifest.components.reduce((sum, component) =>
      sum + (index?.components?.[component.name]?.treeSha256 === component.treeSha256 ? 0 : component.size), 0);
  }

  return { download, cancel, isDownloading: () => active !== null, cleanTemporary, estimatedBytes };
}

module.exports = { createPortableDownloadService };
