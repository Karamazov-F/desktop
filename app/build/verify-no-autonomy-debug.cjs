"use strict";
const fs = require("node:fs");
const path = require("node:path");
const samples = [
  "packer/index.html", "packer/future.json", "lib/prompt-hot-edit.private.js", "renderer/prompt-hot-edit.js", "lib/pack-build.js", "lib/ffmpeg-frames.js", "lib/dpet.js",
  "scripts/dev/autonomy-debug-entry.cjs", "scripts/dev/future-debug-tool.cjs",
  "scripts/dev/start-autonomy-debug.ps1", "start-autonomy-debug.ps1",
  "dev/autonomy-debug/example.js", "renderer/autonomy-debug.html",
  "renderer/autonomy-debug.js", "main/autonomy-debug-entry.cjs",
  "build/verify-no-autonomy-debug.cjs", "build/verify-packaged-autonomy-debug.cjs",
];
function verifyRules(config, appDir) {
  const mod = require(require.resolve("minimatch", { paths: [appDir] }));
  const match = mod.minimatch || mod;
  // electron-builder normalizes the root file patterns before beforePack.
  const files = config.files;
  const patterns = Array.isArray(files) && files.length === 1 &&
    files[0]?.from == null && files[0]?.to == null && Array.isArray(files[0]?.filter)
    ? files[0].filter : files;
  if (!Array.isArray(patterns) || !patterns.length || patterns.some(item => typeof item !== "string")) {
    throw new Error("Release file rules must be explicit string patterns for the debug exclusion gate");
  }
  for (const file of samples) {
    let included = false;
    for (const pattern of patterns) {
      const excluded = pattern.startsWith("!");
      if (match(file, excluded ? pattern.slice(1) : pattern, { dot: true })) included = !excluded;
    }
    if (included) throw new Error("Development autonomy tool may enter release: " + file);
  }
  return { ok: true, checkedCandidates: samples.length };
}
function verifyBuild(config, appDir) {
  const { TRUSTED_UPDATE_KEYS } = require(path.join(appDir, "lib", "update-keys.js"));
  if (TRUSTED_UPDATE_KEYS.some(({ keyId }) => keyId.startsWith("test-"))) {
    throw new Error("Test update keys must be removed from the production trust list before packaging");
  }
  return verifyRules(config, appDir);
}
module.exports = context => verifyBuild(context.packager.config, context.packager.info.appDir);
module.exports.verifyRules = verifyRules;
if (require.main === module) {
  const appDir = path.resolve(__dirname, "..");
  const config = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"))).build;
  process.stdout.write(JSON.stringify(verifyBuild(config, appDir)) + "\n");
}
