const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/**
 * The one pinned SenseVoice-Small build. scripts/fetch-vendor.js (installer
 * voice runtime) and app/lib/deps/items/voice.js (user deps folder) both read
 * it, so every source installs the same model file.
 *
 * 2024-07-17 int8 keeps case and punctuation in English and Chinese with
 * language "auto"; 2025-09-09 int8 returned upper-case English without
 * punctuation and dropped leading Chinese characters.
 *
 * Only model.int8.onnx differs between builds (tokens.txt is identical), so
 * the model's byte size tells an installed build apart without hashing
 * 239 MB on every scan. Downloads are still checked by sha256.
 */
const ARCHIVE_DIR = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";

const SENSEVOICE = Object.freeze({
  version: "2024-07-17",
  archive: Object.freeze({
    dir: ARCHIVE_DIR,
    file: ARCHIVE_DIR + ".tar.bz2",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/" + ARCHIVE_DIR + ".tar.bz2",
    sha256: "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
    size: 163002883,
  }),
  model: Object.freeze({
    name: "model.int8.onnx",
    sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
    size: 239233841,
  }),
  tokens: Object.freeze({
    name: "tokens.txt",
    sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc",
    size: 315894,
  }),
});

function fileSize(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st.size : -1;
  } catch (_) {
    return -1;
  }
}

/** "current" | "outdated" (another build is installed) | "missing". */
function modelState(dir, spec = SENSEVOICE) {
  const model = fileSize(path.join(dir, spec.model.name));
  const tokens = fileSize(path.join(dir, spec.tokens.name));
  if (model < 0 || tokens < 0) return "missing";
  return model === spec.model.size && tokens === spec.tokens.size ? "current" : "outdated";
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(file);
    input.on("error", reject);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

/** Rejects unless `file` has the pinned size and sha256 of `want`. */
async function verifyPinned(file, want) {
  const size = fileSize(file);
  if (size !== want.size) {
    throw new Error(`${want.name || path.basename(file)} size mismatch: expected ${want.size}, got ${size}`);
  }
  const got = await sha256File(file);
  if (got !== want.sha256) {
    throw new Error(`${want.name || path.basename(file)} sha256 mismatch\n  expected ${want.sha256}\n  got      ${got}`);
  }
}

/**
 * Verify model + tokens in `srcDir`, then replace the ones in `destDir`.
 * Each file is copied to a temporary name in `destDir` and renamed over the
 * old one, so a failed check or copy leaves the installed model untouched.
 */
async function adoptModelFiles(srcDir, destDir, spec = SENSEVOICE) {
  const parts = [spec.tokens, spec.model];
  for (const want of parts) await verifyPinned(path.join(srcDir, want.name), want);
  fs.mkdirSync(destDir, { recursive: true });
  const staged = [];
  try {
    for (const want of parts) {
      const tmp = path.join(destDir, want.name + ".new");
      fs.copyFileSync(path.join(srcDir, want.name), tmp);
      staged.push([tmp, path.join(destDir, want.name)]);
    }
    for (const [tmp, final] of staged) fs.renameSync(tmp, final);
  } finally {
    for (const [tmp] of staged) fs.rmSync(tmp, { force: true });
  }
}

module.exports = { SENSEVOICE, modelState, sha256File, verifyPinned, adoptModelFiles };
