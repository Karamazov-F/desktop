"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { isPortable, layoutFor, PORTABLE_LAYOUT_VERSIONED } = require("../lib/data-layout");
const { launcherPath } = require("./portable-startup");

const { product } = require("../lib/independent");
const SHARED = (product?.id ?? "Covekin") + ".AutoStart";
const supportedExe = exe => path.isAbsolute(exe) && (product
  ? path.basename(exe).toLowerCase() === product.exe.toLowerCase() + ".exe"
  : /^(?:Covekin|Juzi)\.exe$/i.test(path.basename(exe)));

function legacyName(exe) {
  const original = path.join(path.dirname(exe), "Juzi.exe");
  return "Juzi-" + createHash("sha256").update(path.resolve(original).toLowerCase()).digest("hex").slice(0, 16);
}

function knownItem({ name, command }) {
  const match = /^"([^"\0]+)"$/.exec(command);
  if (!match || !supportedExe(match[1])) return false;
  return name === SHARED || (!product && name === legacyName(match[1]));
}

function createLoginStartup({ app, registry, platform = process.platform, env = process.env,
  manifest = require("../package.json"), io = fs } = {}) {
  let options;
  if (platform === "win32" && app.isPackaged && !env.PET_USER_DATA) {
    let exe = app.getPath("exe");
    if (isPortable(manifest) && manifest.portableLayout !== undefined) {
      const layout = layoutFor(app, manifest, { io });
      exe = !layout.error && manifest.portableLayout === PORTABLE_LAYOUT_VERSIONED
        ? launcherPath(layout) : null;
      if (exe && !io.statSync(exe, { throwIfNoEntry: false })?.isFile()) exe = null;
    }
    if (exe && supportedExe(exe)) {
      options = { name: SHARED, path: exe, args: [] };
    }
  }

  function read() {
    const entries = app.getLoginItemSettings({ path: '"' + options.path + '"', args: [] }).launchItems || [];
    const own = name => entries.find(item => item.name === name && item.scope === "user" &&
      Array.isArray(item.args) && item.args.length === 0);
    return own(SHARED) || (!product && own(legacyName(options.path)));
  }

  function snapshot() {
    if (!options) return { available: false, enabled: false };
    return { available: true, enabled: read()?.enabled === true };
  }

  function remove(name) {
    app.setLoginItemSettings({ ...options, name, openAtLogin: false, enabled: false });
  }

  function failed() {
    throw new Error("Windows did not apply the login startup setting");
  }

  function change(action) {
    registry ??= require("./login-startup-win32").createRegistry();
    return registry.exclusive(() => {
      const current = read();
      if (action === "migrate" && !current?.enabled) return snapshot();
      if (action === "default" && current && !current.enabled) return snapshot();
      const rows = registry.list();
      const shared = rows.find(row => row.name.toLowerCase() === SHARED.toLowerCase());
      const old = rows.filter(row => row !== shared && knownItem(row));
      if (shared && !knownItem(shared)) failed();
      if (action === "off") {
        // An out-of-date settings window must never unregister a newer owner.
        if (!current) return snapshot();
        const legacy = legacyName(options.path);
        if (old.some(row => row.name === legacy)) remove(legacy);
        if (current.name === SHARED) remove(SHARED);
        if (read()) failed();
        return snapshot();
      }

      // Ordinary upgrades may adopt an active old registration, never take the shared slot back.
      if (!shared || action === "on" || (action === "default" && !current)) {
        app.setLoginItemSettings({ ...options, openAtLogin: true, enabled: true });
        const owner = read();
        if (owner?.name !== SHARED || !owner.enabled) failed();
      }
      for (const row of old) remove(row.name);
      if (old.length && registry.list().some(row => row.name !== SHARED && knownItem(row))) failed();
      return snapshot();
    });
  }

  function set(enabled) {
    if (typeof enabled !== "boolean" || !options) throw new Error("Invalid login startup setting");
    return change(enabled ? "on" : "off");
  }

  function initializeDefault() {
    if (options && !product) change("default");
  }

  function migrate() {
    if (!product && options && read()?.enabled) change("migrate");
  }

  return { snapshot, set, initializeDefault, migrate };
}

let instance;
function loginStartup() {
  instance ??= createLoginStartup({ app: require("electron").app });
  return instance;
}

module.exports = { createLoginStartup, loginStartup };
