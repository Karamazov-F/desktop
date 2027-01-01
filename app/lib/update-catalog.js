"use strict";
const semver = require("semver");
const { portableZipName } = require("./brand");
const { UpdateError } = require("./update-message");
const { readUpdateBytes } = require("./update-response");
const { RELEASES_URL: RELEASES } = require("./update-sources");
const API = "https://api.github.com/repos/Karamazov-F/desktop/releases?per_page=30";
const LIMIT = 1024 * 1024;

async function readJson(url, fetchImpl) {
  const unreadable = "updates.catalog.unreadable";
  const bytes = await readUpdateBytes(url, fetchImpl, {
    limit: LIMIT,
    options: { headers: { accept: "application/vnd.github+json" } },
    httpError: () => "updates.catalog.unavailable",
    missingBody: unreadable,
    tooLarge: "updates.catalog.too_large",
    makeError: key => new UpdateError(key),
  });
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw new UpdateError(unreadable); }
}
function createReleaseCatalog({ fetchImpl = fetch, apiUrl = API, allowTestServer = false } = {}) {
  const local = allowTestServer && /^http:\/\/127\.0\.0\.1:\d+\//.test(apiUrl);
  if (apiUrl !== API && !local) throw new UpdateError("updates.catalog.url_invalid");
  return async function list(includeVersion = () => true) {
    const releases = await readJson(apiUrl, fetchImpl);
    if (!Array.isArray(releases)) throw new UpdateError("updates.catalog.format_invalid");
    const rows = [];
    for (const release of releases) {
      const version = typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
      if (release.draft || release.prerelease || !semver.valid(version) || semver.prerelease(version) || !includeVersion(version)) continue;
      const baseUrl = local ? new URL(`download/${release.tag_name}/`, apiUrl).href
        : `${RELEASES}/download/${encodeURIComponent(release.tag_name)}/`;
      const assets = Array.isArray(release.assets) ? release.assets : [];
      if (!assets.some(a => a.name === "desktop-pet-release.json") || !assets.some(a => a.name === "latest.yml")) continue;
      const meta = await readJson(baseUrl + "desktop-pet-release.json", fetchImpl);
      if (meta.version !== version || meta.updater !== true ||
          ![meta.schemaVersion, meta.minSchema, meta.maxSchema].every(n => Number.isSafeInteger(n) && n >= 0) ||
          meta.minSchema > meta.schemaVersion || meta.maxSchema < meta.schemaVersion ||
          typeof meta.installer !== "string" || !/^[^/\\]+\.exe$/.test(meta.installer) ||
          !assets.some(a => a.name === meta.installer)) continue;
      // The portable build has no installer step; it links this page for a manual download,
      // and only when the release carries the generic portable zip (portableZip).
      const pageUrl = local ? baseUrl : `${RELEASES}/tag/${encodeURIComponent(release.tag_name)}`;
      const zip = [portableZipName(version), `Juzi-${version}-win-x64.zip`]
        .find(name => assets.some(asset => asset.name === name)) ?? null;
      rows.push({ version, publishedAt: release.published_at || "", notes: String(release.body || ""),
        baseUrl, pageUrl, portableZip: zip, installer: meta.installer, schemaVersion: meta.schemaVersion,
        minSchema: meta.minSchema, maxSchema: meta.maxSchema });
    }
    return rows.sort((a, b) => semver.rcompare(a.version, b.version));
  };
}
module.exports = { createReleaseCatalog, RELEASES, readJson };
