const fs = require("node:fs");
const path = require("node:path");

const MARKER = ".dpet-session-owner.json";
const SCHEMA = "desktop-pet-derived-cache-v1";
const sessions = new Map();

function isOwnedSession(root, parent) {
  const match = path.basename(root).match(/^\.dpet-session-(\d+)-[a-zA-Z0-9]+$/);
  if (!match || path.dirname(root) !== parent) return null;
  const stat = fs.lstatSync(root), marker = path.join(root, MARKER);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(root) !== root) return null;
  const markerStat = fs.lstatSync(marker);
  if (!markerStat.isFile() || markerStat.isSymbolicLink() || markerStat.size > 4096) return null;
  const owner = JSON.parse(fs.readFileSync(marker, "utf8"));
  if (owner.schema !== SCHEMA || owner.root !== root || owner.parent !== parent ||
      !Number.isSafeInteger(owner.pid) || owner.pid < 1 || String(owner.pid) !== match[1]) return null;
  return owner;
}

function cleanExitedSessions(cacheDir) {
  if (!fs.existsSync(cacheDir)) return;
  const parent = fs.realpathSync(cacheDir);
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(".dpet-session-")) continue;
    const root = path.join(parent, entry.name);
    try {
      const owner = isOwnedSession(root, parent);
      if (!owner) continue;
      try { process.kill(owner.pid, 0); }
      catch (error) {
        // Permission and unknown process errors cannot prove the owner exited.
        if (error.code === "ESRCH") fs.rmSync(root, { recursive: true, force: true });
      }
    } catch (_) { /* Unknown or damaged ownership records are never reclaimed. */ }
  }
}

function sessionCacheDir(cacheDir, { deferCleanup = false } = {}) {
  const key = path.resolve(cacheDir);
  if (sessions.has(key)) return sessions.get(key);
  if ([...sessions.values()].includes(key)) return key;
  fs.mkdirSync(cacheDir, { recursive: true });
  const parent = fs.realpathSync(cacheDir);
  if (!deferCleanup) cleanExitedSessions(parent);
  const root = fs.mkdtempSync(path.join(parent, `.dpet-session-${process.pid}-`));
  try {
    fs.writeFileSync(path.join(root, MARKER), JSON.stringify({ schema: SCHEMA, pid: process.pid, root, parent }), { flag: "wx" });
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  sessions.set(key, root);
  return root;
}

function existingSessionCacheDir(cacheDir) {
  return sessions.get(path.resolve(cacheDir)) || cacheDir;
}

function releaseSessionCaches() {
  for (const [key, root] of sessions) {
    try {
      if (isOwnedSession(root, path.dirname(root))?.pid === process.pid) fs.rmSync(root, { recursive: true, force: true });
      sessions.delete(key);
    } catch (_) { /* A later process can reclaim this verified, exited owner. */ }
  }
}

// Electron has already closed the playback windows at will-quit. Keep the
// ownership marker until the contents are gone, even when a frame is locked.
async function drainSessionCaches() {
  for (const [key, root] of sessions) {
    try {
      if (isOwnedSession(root, path.dirname(root))?.pid !== process.pid) continue;
      const names = await fs.promises.readdir(root);
      for (const name of names) {
        if (name !== MARKER) await fs.promises.rm(path.join(root, name), { recursive: true, force: true });
      }
      await fs.promises.unlink(path.join(root, MARKER));
      await fs.promises.rmdir(root);
    } catch (_) { /* The next launch can reclaim verified leftovers. */ }
    finally { sessions.delete(key); }
  }
}

// Each process gets a separate root. Existing playback paths stay alive for
// that process's lifetime, and no other running instance shares its files.
process.once("exit", releaseSessionCaches);

module.exports = { sessionCacheDir, existingSessionCacheDir, cleanExitedSessions, releaseSessionCaches, drainSessionCaches };
