/**
 * Download and stage the pinned Windows voice runtime.
 * Extraction uses the pinned Node packages in the repo-root lockfile
 * (unbzip2-stream, tar, yauzl). Nothing here runs inside the end-user app.
 *
 * unbzip2-stream 1.4.3 is unmaintained. It stays because the model archive is a
 * large tar.bz2 and this package is a streaming pure-JS decoder. seek-bzip and
 * compressjs are also unmaintained and buffer the decoded stream. Maintained
 * alternatives found on npm are WebAssembly, not pure JavaScript.
 *
 *   npm ci
 *   node scripts/fetch-vendor.js
 */
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { PassThrough } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const bz2 = require("unbzip2-stream");
const tar = require("tar");
const yauzl = require("yauzl");
const { SENSEVOICE, sha256File, verifyPinned } = require("../app/lib/sensevoice-model");

const ROOT = path.join(__dirname, "..");
const CACHE = path.join(ROOT, "app", "vendor", ".cache");
const VOICE = path.join(ROOT, "app", "vendor", "voice");
// Small license texts are committed here byte for byte. A single upstream URL
// can disappear (github.com/microsoft/onnxruntime returned 404 from 2026-11-17),
// and a clean CI checkout has no cache to fall back on. `url` stays as provenance.
const REPO_COPIES = path.join(__dirname, "vendor-licenses");

const ASSETS = {
  nodeZip: {
    file: "node-v22.19.0-win-x64.zip",
    url: "https://nodejs.org/dist/v22.19.0/node-v22.19.0-win-x64.zip",
    sha256: "ea3fad0e67a991d8477d8c01344b56e69c676ccb733f065b22436994b1253f86",
  },
  modelArchive: {
    file: SENSEVOICE.archive.file,
    url: SENSEVOICE.archive.url,
    sha256: SENSEVOICE.archive.sha256,
  },
  sherpaNode: {
    file: "sherpa-onnx-node-1.13.4.tgz",
    url: "https://registry.npmjs.org/sherpa-onnx-node/-/sherpa-onnx-node-1.13.4.tgz",
    sha256: "3611dc2e25a2da394459c58346f8f428916f9fd93ab48f5ef12ba674370775f8",
  },
  sherpaWin: {
    file: "sherpa-onnx-win-x64-1.13.4.tgz",
    url: "https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-1.13.4.tgz",
    sha256: "c180199ee4ed16a25b8ed50e2706a2d3dbe1aaa8b0699ea7d249288290c7998e",
  },
  sherpaLicense: {
    file: "sherpa-onnx-1.13.4-LICENSE",
    repoCopy: true,
    url: "https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v1.13.4/LICENSE",
    sha256: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  },
  onnxruntimeLicense: {
    file: "onnxruntime-v1.22.1-LICENSE",
    repoCopy: true,
    url: "https://raw.githubusercontent.com/microsoft/onnxruntime/v1.22.1/LICENSE",
    sha256: "2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c",
  },
  sensevoiceLicense: {
    file: "sensevoice-apache-2.0-LICENSE",
    repoCopy: true,
    url: "https://www.apache.org/licenses/LICENSE-2.0.txt",
    sha256: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  },
  funasrModelLicense: {
    file: "funasr-MODEL_LICENSE-58830eca",
    repoCopy: true,
    url: "https://raw.githubusercontent.com/modelscope/FunASR/58830eca4012644aac0c3218c3ccc7d98f003fda/MODEL_LICENSE",
    sha256: "7dba975a2069691db4992b0592d70828b330d2f8a30a71450f4e152a554e84f8",
  },
};

function download(url, dest, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error("too many redirects: " + url));
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("http://") ? http : https;
    const req = lib.get(url, { headers: { "User-Agent": "desktop-pet-build" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).href;
        download(next, dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("download " + res.statusCode + " " + url));
        return;
      }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on("finish", () => out.close(resolve));
      out.on("error", reject);
    });
    req.on("error", reject);
  });
}

// Model archives other than the pinned one (e.g. the replaced 2025-09-09
// build) are build cache only; drop them so the cache does not keep ~160 MB.
const MODEL_ARCHIVE_RE = /^sherpa-onnx-sense-voice-.+\.tar\.bz2(\.partial)?$/i;

function pruneStaleModelArchives(cacheDir, keep) {
  let names = [];
  try {
    names = fs.readdirSync(cacheDir);
  } catch (_) {
    return [];
  }
  const removed = names.filter((name) => MODEL_ARCHIVE_RE.test(name) && name !== keep);
  for (const name of removed) fs.rmSync(path.join(cacheDir, name), { force: true });
  return removed;
}

async function ensureAsset(asset, { cacheDir = CACHE, fetch = download, repoDir = REPO_COPIES } = {}) {
  if (asset.repoCopy) {
    // Never download these: a changed upstream file must not slip in, and a
    // committed copy with the wrong bytes is a repository error, not a cache miss.
    const src = path.join(repoDir, asset.file);
    const got = fs.existsSync(src) ? await sha256File(src) : "missing";
    if (got !== asset.sha256) {
      throw new Error(`${asset.file} committed copy sha256 mismatch
  expected ${asset.sha256}
  got      ${got}`);
    }
    console.log("repo copy", asset.file);
    return src;
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const dest = path.join(cacheDir, asset.file);
  if (fs.existsSync(dest) && (await sha256File(dest)) === asset.sha256) {
    console.log("cached", asset.file);
    return dest;
  }
  const partial = dest + ".partial";
  console.log("download", asset.url);
  await fetch(asset.url, partial);
  const got = await sha256File(partial);
  if (got !== asset.sha256) {
    fs.rmSync(partial, { force: true });
    throw new Error(`${asset.file} sha256 mismatch\n  expected ${asset.sha256}\n  got      ${got}`);
  }
  fs.renameSync(partial, dest);
  return dest;
}

function isSafeArchivePath(name) {
  const rel = String(name || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  if (!rel || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split("/");
  return parts.length > 0 && parts.every((part) => part && part !== "." && part !== "..");
}

function readZipFiles(zipPath, want) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      let failed = false;
      const fail = (error) => {
        if (failed) return;
        failed = true;
        try {
          zip.close();
        } catch (_) {}
        reject(error);
      };
      zip.on("error", fail);
      zip.on("entry", (entry) => {
        if (failed) return;
        const name = String(entry.fileName || "");
        const stripped = name.replace(/\/+$/, "");
        if (stripped && !isSafeArchivePath(stripped)) {
          fail(new Error("unsafe path in zip: " + name));
          return;
        }
        if (name.endsWith("/")) {
          zip.readEntry();
          return;
        }
        let dest = null;
        try {
          dest = want(name);
        } catch (error) {
          fail(error);
          return;
        }
        if (!dest) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return fail(streamErr);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const out = fs.createWriteStream(dest);
          stream.on("error", fail);
          out.on("error", fail);
          out.on("finish", () => {
            if (!failed) zip.readEntry();
          });
          stream.pipe(out);
        });
      });
      zip.on("end", () => {
        if (!failed) resolve();
      });
      zip.readEntry();
    });
  });
}

async function extractBz2Files(archive, pick) {
  // Bridge the legacy unbzip2 stream to an async iterable with backpressure.
  // tar 8 skips unread bodies on advance. Finish each selected file before moving on.
  await pipeline(fs.createReadStream(archive), bz2(), new PassThrough(), async (input) => {
    for await (const entry of tar.entries(input, { strict: true })) {
      const name = String(entry.path || "");
      if (!isSafeArchivePath(name)) throw new Error("unsafe path in archive: " + name);
      if (!["File", "OldFile", "ContiguousFile"].includes(entry.type)) continue;
      const base = name.replace(/\\/g, "/").split("/").pop();
      const dest = pick(base, name);
      if (!dest) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await pipeline(entry.body, fs.createWriteStream(dest));
    }
  });
}

async function extractPackage(archive, dest) {
  fs.mkdirSync(dest, { recursive: true });
  await tar.extract({
    file: archive,
    cwd: dest,
    strip: 1,
    strict: true,
    filter(entryPath) {
      const rel = String(entryPath || "");
      if (!isSafeArchivePath(rel)) {
        throw new Error("unsafe path in archive: " + rel);
      }
      return true;
    },
  });
}

/**
 * Map the pinned archive's own entries (exact paths under its top folder) to
 * the staged layout. Another build's archive has a different top folder, so it
 * stages nothing and extractModel fails instead of installing the wrong model.
 */
function modelEntryTarget(name, modelDir, licDir, spec = SENSEVOICE) {
  const norm = String(name || "").replace(/\\/g, "/");
  const top = spec.archive.dir + "/";
  if (!norm.startsWith(top)) return null;
  const rel = norm.slice(top.length);
  if (rel === spec.model.name || rel === spec.tokens.name) return path.join(modelDir, rel);
  if (rel.toLowerCase() === "readme.md") return path.join(licDir, "sensevoice-README.md");
  return null;
}

async function extractModel(archive, modelDir, licDir, spec = SENSEVOICE) {
  await extractBz2Files(archive, (_base, name) => modelEntryTarget(name, modelDir, licDir, spec));
  for (const want of [spec.model, spec.tokens]) {
    const file = path.join(modelDir, want.name);
    if (!fs.existsSync(file)) {
      throw new Error(`${path.basename(archive)} has no ${spec.archive.dir}/${want.name}`);
    }
    await verifyPinned(file, want);
  }
}

// Always rebuilds app/vendor/voice from scratch: an existing runtime (for
// example one holding the 2025-09-09 model) is replaced, never kept because
// its files already exist.
async function stage(paths) {
  fs.rmSync(VOICE, { recursive: true, force: true });
  fs.mkdirSync(VOICE, { recursive: true });
  const modules = path.join(VOICE, "node_modules");
  const lic = path.join(VOICE, "licenses");
  const modelDir = path.join(VOICE, "models", "sensevoice-small");
  fs.mkdirSync(modules, { recursive: true });
  fs.mkdirSync(lic, { recursive: true });
  fs.mkdirSync(modelDir, { recursive: true });

  await readZipFiles(paths.nodeZip, (name) => {
    const norm = name.replace(/\\/g, "/");
    if (norm.endsWith("/node.exe")) return path.join(VOICE, "node.exe");
    const parts = norm.split("/");
    if (parts.length === 2 && parts[1] === "LICENSE") return path.join(lic, "nodejs-LICENSE");
    return null;
  });

  await extractModel(paths.modelArchive, modelDir, lic);

  await extractPackage(paths.sherpaNode, path.join(modules, "sherpa-onnx-node"));
  await extractPackage(paths.sherpaWin, path.join(modules, "sherpa-onnx-win-x64"));

  const dllDir = path.join(modules, "sherpa-onnx-win-x64");
  for (const name of fs.readdirSync(dllDir)) {
    if (name.toLowerCase().endsWith(".dll")) {
      fs.copyFileSync(path.join(dllDir, name), path.join(VOICE, name));
    }
  }
  fs.copyFileSync(path.join(ROOT, "app", "workers", "sherpa-stt-worker.js"), path.join(VOICE, "sherpa-stt-worker.js"));

  const needed = [
    path.join(VOICE, "node.exe"),
    path.join(VOICE, "sherpa-stt-worker.js"),
    path.join(modelDir, "model.int8.onnx"),
    path.join(modelDir, "tokens.txt"),
    path.join(modules, "sherpa-onnx-node", "sherpa-onnx.js"),
    path.join(dllDir, "sherpa-onnx.node"),
    path.join(VOICE, "onnxruntime.dll"),
    path.join(lic, "nodejs-LICENSE"),
    path.join(lic, "sensevoice-README.md"),
  ];
  const missing = needed.filter((file) => !fs.existsSync(file));
  if (missing.length) {
    throw new Error("voice runtime incomplete:\n" + missing.join("\n"));
  }
  console.log("staged", VOICE);
}

function installDownloadedLicenses(paths) {
  const dir = path.join(VOICE, "licenses");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(paths.sherpaLicense, path.join(dir, "sherpa-onnx-LICENSE"));
  fs.copyFileSync(paths.onnxruntimeLicense, path.join(dir, "onnxruntime-LICENSE"));
  fs.copyFileSync(paths.sensevoiceLicense, path.join(dir, "sensevoice-LICENSE"));
  fs.copyFileSync(paths.funasrModelLicense, path.join(dir, "funasr-MODEL_LICENSE"));
  for (const name of [
    "nodejs-LICENSE",
    "sensevoice-README.md",
    "sensevoice-LICENSE",
    "funasr-MODEL_LICENSE",
    "sherpa-onnx-LICENSE",
    "onnxruntime-LICENSE",
  ]) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file) || fs.statSync(file).size < 20) {
      throw new Error("missing license " + name);
    }
  }
}

async function main() {
  const paths = {};
  for (const [key, asset] of Object.entries(ASSETS)) {
    paths[key] = await ensureAsset(asset);
  }
  for (const name of pruneStaleModelArchives(CACHE, ASSETS.modelArchive.file)) console.log("pruned", name);
  await stage(paths);
  installDownloadedLicenses(paths);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = {
  ASSETS,
  ensureAsset,
  pruneStaleModelArchives,
  modelEntryTarget,
  extractModel,
  isSafeArchivePath,
  readZipFiles,
  extractBz2Files,
  extractPackage,
  stage,
};
