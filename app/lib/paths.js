const fs = require("fs");
const path = require("path");

function repoRoot() {
  return path.join(__dirname, "..", "..");
}

function appDir() {
  return path.join(__dirname, "..");
}

function isPackaged() {
  return Boolean(process.versions && process.versions.electron) && !process.defaultApp;
}

function resolveBundledPacksDir(packaged, resourcesPath, root) {
  return path.join(packaged && resourcesPath ? resourcesPath : root, "packs");
}

function bundledPacksDir() {
  return resolveBundledPacksDir(isPackaged(), process.resourcesPath, repoRoot());
}

// Character cards ship beside packs via extraResources (resources/characters).
// Dev uses the repo directory that extraResources copies. Never userData.
function resolveBundledCharacterCardsDir(packaged, resourcesPath, root) {
  if (packaged && resourcesPath) return path.join(resourcesPath, "characters");
  return path.join(root, "characters");
}

function bundledCharacterCardsDir() {
  return resolveBundledCharacterCardsDir(isPackaged(), process.resourcesPath, repoRoot());
}

function voiceRuntimeDir() {
  if (isPackaged() && process.resourcesPath) {
    return path.join(process.resourcesPath, "voice");
  }
  return path.join(appDir(), "vendor", "voice");
}

function userDataDir(electronApp) {
  if (electronApp && typeof electronApp.getPath === "function") {
    return electronApp.getPath("userData");
  }
  if (process.env.PET_USER_DATA) return process.env.PET_USER_DATA;
  return path.join(repoRoot(), ".user-data");
}

function importedPacksDir(userData) {
  return path.join(userData, "imported-packs");
}

function packCacheDir(sessionData) {
  return path.join(sessionData, "pack-cache");
}

function memoryDir(userData) {
  return path.join(userData, "memory");
}

function diariesDir(userData) {
  return path.join(userData, "diaries");
}

function schedulesDir(userData) {
  return path.join(userData, "schedules");
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  repoRoot,
  appDir,
  isPackaged,
  bundledPacksDir,
  resolveBundledPacksDir,
  resolveBundledCharacterCardsDir,
  bundledCharacterCardsDir,
  voiceRuntimeDir,
  userDataDir,
  importedPacksDir,
  packCacheDir,
  memoryDir,
  diariesDir,
  schedulesDir,
  ensureDir,
};
