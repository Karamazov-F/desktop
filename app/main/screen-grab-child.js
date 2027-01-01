"use strict";
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

function captureInChild(options, { executable = process.execPath, defaultApp = process.defaultApp, spawnProcess = spawn } = {}) {
  const id = crypto.randomBytes(16).toString("hex");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pet-screen-grab-"));
  const env = {};
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "PATH", "LOCALAPPDATA", "APPDATA", "USERPROFILE"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  env.PET_CAPTURE_PROFILE = profile;
  const args = [...(defaultApp ? [path.resolve(__dirname, "..")] : []), "--pet-screen-grab-helper", "--pet-screen-grab-request=" + Buffer.from(JSON.stringify({id, ...options})).toString("base64url")];
  return new Promise((resolve, reject) => {
    let child, timer, settled = false, size = 0, chunks = [];
    function finish(error, frame) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(frame);
    }
    function clean() {
      // Only the exact freshly-created temp directory may be removed.
      if (path.dirname(profile) === os.tmpdir() && path.basename(profile).startsWith("pet-screen-grab-")) {
        fs.rm(profile, {recursive: true, force: true, maxRetries: 3, retryDelay: 100}, () => {});
      }
    }
    try {
      child = spawnProcess(executable, args, {windowsHide: true, shell: false,
        stdio: ["ignore", "pipe", "ignore"], env});
      child.once("error", () => { finish(new Error("capture helper failed to start")); clean(); });
      child.stdout.on("data", chunk => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { child.kill(); finish(new Error("capture helper frame too large")); }
        else chunks.push(chunk);
      });
      child.once("close", code => {
        clean();
        if (settled) return;
        try {
          const prefix = "PET_SCREEN_FRAME:" + id + ":";
          const line = Buffer.concat(chunks).toString("ascii").trim(); chunks = [];
          if (code !== 0 || !line.startsWith(prefix)) throw Error();
          const frame = Buffer.from(line.slice(prefix.length), "base64");
          if (frame[0] !== 0xff || frame[1] !== 0xd8 || frame.length > 2 * 1024 * 1024) throw Error();
          finish(null, frame);
        } catch (_) { finish(new Error("invalid capture helper result (exit=" + code + ", bytes=" + size + ")")); }
      });
      timer = setTimeout(() => { child.kill(); finish(new Error("capture helper timeout")); }, 15_000);
    } catch (_) { clean(); finish(new Error("capture helper failed to start")); }
  });
}
module.exports = { captureInChild };
