/**
 * Optional helper: cache last-scanned pending-day fingerprints per role.
 * Rebuildable; never a second diary body.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { ensureDir } = require("./paths");
const { listPendingUserDays } = require("./diary-source");

function indexPath(userData, roleId) {
  return path.join(userData, "diaries", String(roleId || "unknown"), "source-index.json");
}

function load(userData, roleId) {
  const file = indexPath(userData, roleId);
  if (!fs.existsSync(file)) return { dates: [], updatedAt: null };
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { dates: [], updatedAt: null };
  }
}

/**
 * Refresh pending-day date list from the chat log (metadata-only scan).
 * Passes through cooperative cancel / maxBytes so huge rebuilds can yield.
 */
function refresh(
  userData,
  roleId,
  { todayYmd, timeZone, firstEnableFrom, shouldCancel, signal, maxBytes } = {}
) {
  const pending = listPendingUserDays(userData, roleId, {
    todayYmd,
    timeZone,
    firstEnableFrom,
    shouldCancel,
    signal,
    maxBytes,
  });
  const payload = {
    dates: pending.dates,
    bytesTouched: pending.bytesTouched,
    cancelled: Boolean(pending.cancelled),
    updatedAt: new Date().toISOString(),
  };
  // Only persist a complete scan; a cancelled partial must not overwrite good index.
  if (!pending.cancelled) {
    const file = indexPath(userData, roleId);
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
  }
  return payload;
}

module.exports = { indexPath, load, refresh };
