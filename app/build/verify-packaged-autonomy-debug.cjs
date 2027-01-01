"use strict";
const fs = require("node:fs");
const path = require("node:path");
function banned(file) {
  const name = file.replaceAll("\\", "/").replace(/^\/+/, "");
  return /(^|\/)(packer\/|renderer\/prompt-hot-edit\.|lib\/prompt-hot-edit\.private\.js$|lib\/(pack-build|ffmpeg-frames|dpet)\.js$)/i.test(name) ||
    /(^|\/)(scripts\/dev|dev\/autonomy-debug)(\/|$)/.test(name) ||
    /(^|\/)autonomy-debug[^/]*\.(cjs|js|html|css)$/.test(name) ||
    /(^|\/)(start-autonomy-debug\.ps1|启动自主行动调试\.(ps1|lnk))$/.test(name) ||
    /(^|\/)verify-(no|packaged)-autonomy-debug\.cjs$/.test(name);
}
function verifyEntry(file, read) {
  if (banned(file)) throw new Error("Forbidden development file in release: " + file);
  const normalized = file.replaceAll("\\", "/");
  if (!/(^|\/)node_modules\//.test(normalized) && /\.(js|cjs|html|ps1)$/.test(file)) {
    if (/dev-autonomy-debug|createDebugState|autonomy-debug-entry/.test(read().toString("utf8"))) {
      throw new Error("Forbidden autonomy debug API or injection in release: " + file);
    }
  }
}
function verifyArtifact(resources, appDir) {
  const asar = require(require.resolve("@electron/asar", { paths: [appDir] }));
  const archive = path.join(resources, "app.asar");
  let checked = 0;
  if (fs.existsSync(archive)) {
    asar.uncache(archive);
    for (const name of asar.listPackage(archive)) {
      // ASAR lookup expects the platform separators returned by listPackage.
      const relative = name.replace(/^[/\\]+/, "");
      if (!relative || asar.statFile(archive, relative).files) continue;
      verifyEntry(relative, () => asar.extractFile(archive, relative)); checked++;
    }
  }
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Release debug scan refuses symbolic links");
      if (entry.isDirectory()) walk(file);
      else if (file !== archive) {
        verifyEntry(path.relative(resources, file), () => fs.readFileSync(file)); checked++;
      }
    }
  }
  if (!fs.existsSync(resources)) throw new Error("Release resources missing");
  walk(resources);
  if (!checked) throw new Error("Release artifact is empty");
  return { ok: true, filesChecked: checked };
}
module.exports = context => verifyArtifact(path.join(context.appOutDir, "resources"), context.packager.info.appDir);
module.exports.verifyArtifact = verifyArtifact;
module.exports.verifyEntry = verifyEntry;
