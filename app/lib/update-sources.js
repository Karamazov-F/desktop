"use strict";

const { product } = require("./independent");
const RELEASES_URL = product ? null : "https://github.com/Karamazov-F/desktop/releases";
const GITHUB_ASSET_HOSTS = Object.freeze(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const GITHUB_HOSTS = new Set(["github.com", ...GITHUB_ASSET_HOSTS]);
const MANIFEST_PATH = "latest/download/juzi-update.json";

function mochiSource(identity, config) {
  if (config === undefined) return null;
  const { repository, keyId, raw32Base64 } = config ?? {};
  const generic = require("./update-keys").TRUSTED_UPDATE_KEYS;
  if (identity?.id !== "app.covekin.mochi" || identity.roleId !== "cat-niangao" ||
      identity.exe !== "Mochi" || !identity.collection || Object.keys(config ?? {}).length !== 3 ||
      typeof repository !== "string" || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d][a-z\d_-]{0,99}$/i.test(repository) ||
      repository.toLowerCase() === "karamazov-f/desktop" ||
      typeof keyId !== "string" || !/^mochi-[a-z0-9-]{1,48}$/.test(keyId) ||
      typeof raw32Base64 !== "string" || !/^[a-zA-Z0-9+/]{43}=$/.test(raw32Base64) ||
      Buffer.from(raw32Base64, "base64").toString("base64") !== raw32Base64 ||
      generic.some(key => key.raw32Base64 === raw32Base64 || key.keyId === keyId)) {
    throw new Error("Invalid independent update identity");
  }
  const base = "https://github.com/" + repository + "/releases/";
  return Object.freeze({
    id: "github", redirectHosts: GITHUB_ASSET_HOSTS,
    manifestUrl: base + "latest/download/mochi-update.json",
    componentUrl: (version, name) => base + "download/v" + encodeURIComponent(version) + "/" + encodeURIComponent(name),
    key: Object.freeze({ keyId, raw32Base64 }),
  });
}

const MOCHI_SOURCE = product ? mochiSource(product, require("../package.json").mochiUpdates) : null;
const UPDATE_SOURCES = Object.freeze(product ? (MOCHI_SOURCE ? [MOCHI_SOURCE] : []) : [
  Object.freeze({
    id: "github",
    redirectHosts: GITHUB_ASSET_HOSTS,
    manifestUrl: `${RELEASES_URL}/${MANIFEST_PATH}`,
    componentUrl(version, name) {
      return `${RELEASES_URL}/download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
    },
  }),
]);

function parsePrimaryBases(values) {
  if (!Array.isArray(values) || values.length === 0 || values.length > 4) return null;
  const bases = new Set();
  for (const value of values) {
    if (typeof value !== "string" || value.length > 256 || !/^https:\/\/[^/@]+(?:\/|$)/i.test(value) || /[\s\p{Cc}\\?#]/u.test(value)) return null;
    const url = URL.parse(value);
    if (!url || url.username || url.password || url.port || GITHUB_HOSTS.has(url.hostname.replace(/\.$/, ""))) return null;
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    if (url.href.length > 256 || bases.has(url.href)) return null;
    bases.add(url.href);
  }
  return [...bases];
}

function sourcesForState(state) {
  // Never inherit alternate mirrors from another product.
  if (product) return UPDATE_SOURCES;
  const config = state.updateSources;
  const bases = config?.format === 1 ? parsePrimaryBases(config.bases) : null;
  if (!bases) return UPDATE_SOURCES;
  return [...bases.map(base => ({
    id: "bage-ai",
    redirectHosts: GITHUB_ASSET_HOSTS,
    manifestUrl: base + MANIFEST_PATH,
    componentUrl(version, name) {
      return `${base}download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
    },
  })), ...UPDATE_SOURCES];
}

function trustedUpdateUrl(raw, hosts) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && hosts.has(url.hostname);
  } catch {
    return false;
  }
}

function sourceHosts(source) {
  return new Set([new URL(source.manifestUrl).hostname, ...(source.redirectHosts ?? [])]);
}

module.exports = { mochiSource, MOCHI_SOURCE, UPDATE_SOURCES, RELEASES_URL, parsePrimaryBases, sourcesForState, sourceHosts, trustedUpdateUrl };
