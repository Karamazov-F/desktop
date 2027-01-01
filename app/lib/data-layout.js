"use strict";
// Where this copy keeps its data. The build channel is a field the portable build writes
// into the packaged package.json ("channel": "portable"); source runs and the installer
// have no such field. The channel is never guessed from app.isPackaged or the program
// path (AGENTS 35).
const fs = require("node:fs"), path = require("node:path");
const { USER_DATA_DIR_NAME, SESSION_DATA_DIR_NAME } = require("./brand");
const { product } = require("./independent");

const PORTABLE = "portable";
const PORTABLE_LAYOUT_VERSIONED = "versioned";
const ROOT_MARKER = "covekin-root.json";
const channelOf = manifest => (manifest && manifest.channel === PORTABLE ? PORTABLE : "default");
const isPortable = (manifest = require("../package.json")) => channelOf(manifest) === PORTABLE;

const VERSIONED_DIR = /^app-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const INVALID_LAYOUT = "INVALID_PORTABLE_LAYOUT";

function invalidLayout(reason = "unknown") {
  const error = Object.assign(new Error(`Invalid versioned portable layout (${reason})`), { code: INVALID_LAYOUT, reason });
  console.warn("[data-layout]", error.message);
  return { portable: true, error };
}

// Portable userData is data\user, with update backups alongside it at data\user-backups.
function dataLayout({ portable, portableLayout, appData, exePath, io = fs }) {
  if (product && (!portable || portableLayout !== PORTABLE_LAYOUT_VERSIONED)) return invalidLayout("product-requires-launcher");
  if (!portable) {
    const sessionData = path.join(appData, SESSION_DATA_DIR_NAME);
    return { portable: false, userData: path.join(appData, USER_DATA_DIR_NAME), sessionData,
      logs: path.join(sessionData, "logs"), crashDumps: null };
  }
  if (portableLayout !== undefined && portableLayout !== PORTABLE_LAYOUT_VERSIONED) return invalidLayout("unsupported-layout");
  const exeDir = path.dirname(exePath);
  let dataParent = exeDir;
  let market;
  if (portableLayout === PORTABLE_LAYOUT_VERSIONED) {
    if (!VERSIONED_DIR.test(path.basename(exeDir))) return invalidLayout("invalid-version-dir");
    dataParent = path.dirname(exeDir);
    let raw;
    try {
      raw = io.readFileSync(path.join(dataParent, ROOT_MARKER), "utf8").replace(/^\uFEFF/, "");
    } catch {
      return invalidLayout("root-marker-unreadable");
    }
    let marker;
    try {
      marker = JSON.parse(raw);
    } catch {
      return invalidLayout("root-marker-invalid-json");
    }
    if (marker?.format !== 1) return invalidLayout("root-marker-invalid-format");
    if (marker.product !== product?.id || marker.roleId !== product?.roleId ||
        (product && (marker.market !== "overseas" || marker.exe !== product.exe ||
          path.basename(exePath).toLowerCase() !== product.exe.toLowerCase() + ".exe"))) {
      return invalidLayout("root-marker-product");
    }
    market = marker.market;
  }
  const root = path.join(dataParent, product ? "data-" + product.id : "data"), sessionData = path.join(root, "session");
  return { portable: true, root, ...(market !== undefined && { market }), userData: path.join(root, "user"), sessionData,
    logs: path.join(sessionData, "logs"), crashDumps: path.join(sessionData, "crashes") };
}
const layoutFor = (app, manifest = require("../package.json"), { io = fs } = {}) => dataLayout({
  portable: isPortable(manifest), portableLayout: manifest?.portableLayout,
  appData: app.getPath("appData"), exePath: app.getPath("exe"), io });

// Returns null when a file can be created and removed in dir, else the error.
function probeWritable(dir, { io = fs, pid = process.pid } = {}) {
  const probe = path.join(dir, `.write-test-${pid}`);
  try {
    io.mkdirSync(dir, { recursive: true });
    io.writeFileSync(probe, "");
    io.unlinkSync(probe);
    return null;
  } catch (error) { return error; }
}
// Text key of the reason shown in the "can't save data" dialog.
const PERMISSION = "portable.unwritable.reason_permission";
const REASONS = { EACCES: PERMISSION, EPERM: PERMISSION, EROFS: "portable.unwritable.reason_readonly", ENOSPC: "portable.unwritable.reason_space",
  [INVALID_LAYOUT]: "portable.unwritable.reason_layout" };
const unwritableReason = error => REASONS[error && error.code] || "portable.unwritable.reason_other";

module.exports = { PORTABLE, PORTABLE_LAYOUT_VERSIONED, ROOT_MARKER, channelOf, isPortable, dataLayout, layoutFor, probeWritable, unwritableReason };
