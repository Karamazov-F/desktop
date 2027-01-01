"use strict";
// Portable build only: the customer's character ships in resources/packs. On each start,
// every bundled pack (a folder or a .dpet) that data\user\imported-packs lacks is copied
// there, so the character stays with the data folder when the program folder is replaced
// or a newer zip is extracted over it. An entry that already exists is never overwritten,
// moved or removed (AGENTS 26, 54). Same-id packs collapse to one in packsFromEntries.
const fs = require("node:fs"), path = require("node:path");

// Staging names the pack scanner already cleans up after a crash (packs.cleanStagingDirs).
const FOLDER_STAGING = ".import-seed-", FILE_STAGING = ".partial";
const isSeedable = ent => !ent.name.startsWith(".") && ent.name !== "_author" && !ent.isSymbolicLink() &&
  (ent.isDirectory() || (ent.isFile() && /\.dpet$/i.test(ent.name)));

// Plain recursive copy that never overwrites and refuses links. Not fs.cpSync: Node 24.13
// crashes the whole process (0xC0000409) when the source path has non-ASCII characters.
function copyTree(src, dest, io = fs) {
  io.mkdirSync(dest, { recursive: true });
  for (const ent of io.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, ent.name), to = path.join(dest, ent.name);
    if (ent.isDirectory()) copyTree(from, to, io);
    else if (ent.isFile()) io.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    else throw Object.assign(new Error(`not a plain file: ${from}`), { code: "ENOTPLAIN" });
  }
}

function seedBundledPacks({ from, to, io = fs }) {
  const result = { copied: [], kept: [], failed: [] };
  let entries;
  try { entries = io.readdirSync(from, { withFileTypes: true }); }
  catch (error) {
    if (error.code !== "ENOENT") result.failed.push({ name: path.basename(from), code: error.code || error.message });
    return result;
  }
  for (const ent of entries.filter(isSeedable)) {
    const target = path.join(to, ent.name);
    let staging = null;
    try {
      if (io.existsSync(target)) { result.kept.push(ent.name); continue; }
      io.mkdirSync(to, { recursive: true });
      if (ent.isDirectory()) {
        staging = io.mkdtempSync(path.join(to, FOLDER_STAGING));
        copyTree(path.join(from, ent.name), staging, io);
      } else {
        staging = target + FILE_STAGING;
        io.rmSync(staging, { force: true }); // our own leftover from an interrupted start
        io.copyFileSync(path.join(from, ent.name), staging, fs.constants.COPYFILE_EXCL);
      }
      io.renameSync(staging, target);
      result.copied.push(ent.name);
    } catch (error) {
      if (staging) try { io.rmSync(staging, { recursive: true, force: true }); } catch { /* scanner cleans it later */ }
      result.failed.push({ name: ent.name, code: error.code || error.message });
    }
  }
  return result;
}

// A failed copy keeps the bundled copy in use and is retried at the next start. Every failure
// goes to the diagnostic log; the user is told once, through the startup notice queue.
function reportSeedFailures({ failed }, { dir, log, notify, t }) {
  if (!failed.length) return false;
  for (const { name, code } of failed) {
    log.report("pack-seed", { name: "PackSeedError", message: `seed ${name} failed` }, { level: "warn", context: { name, code } });
  }
  notify(t("portable.seed_failed", { dir }));
  return true;
}

module.exports = { seedBundledPacks, copyTree, reportSeedFailures };
