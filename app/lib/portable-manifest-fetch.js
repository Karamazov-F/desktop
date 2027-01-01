"use strict";

const { verifyPortableManifest } = require("./portable-manifest");
const { TRUSTED_UPDATE_KEYS } = require("./update-keys");
const { FETCH_TIMEOUT_MS, readUpdateBytes } = require("./update-response");
const { compareVersions } = require("./portable-state");
const { UPDATE_SOURCES, sourceHosts, trustedUpdateUrl } = require("./update-sources");

const MANIFEST_LIMIT = 64 * 1024;
const SIGNATURE_LIMIT = 1024;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchFromSource(url, options, fetchImpl, hosts) {
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (!trustedUpdateUrl(url, hosts)) throw new Error("Untrusted portable manifest URL");
    options.signal.throwIfAborted();
    const response = await fetchImpl(url, options);
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    void response.body?.cancel().catch(() => {});
    const location = response.headers.get("location");
    if (!location) throw new Error("Missing portable manifest redirect location");
    url = new URL(location, url).href;
  }
  throw new Error("Too many portable manifest redirects");
}

async function fetchSourceManifest(source, fetchImpl, trustedKeys, verify = verifyPortableManifest) {
  const { manifestUrl } = source;
  const hosts = sourceHosts(source);
  const fetchAsset = (url, options) => fetchFromSource(url, options, fetchImpl, hosts);
  const options = {
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  };
  const readAsset = (url, limit, label) => readUpdateBytes(url, fetchAsset, {
    limit, options,
    httpError: status => `Portable manifest ${label} request failed (HTTP ${status})`,
    missingBody: `Missing portable manifest ${label} body`,
    tooLarge: `Portable manifest ${label} exceeds ${limit} bytes`,
  });
  const bytes = await readAsset(manifestUrl, MANIFEST_LIMIT, "JSON");
  const signature = await readAsset(`${manifestUrl}.sig`, SIGNATURE_LIMIT, "signature");
  return verify(bytes, signature, trustedKeys);
}

async function fetchPortableManifests({ fetchImpl, trustedKeys = TRUSTED_UPDATE_KEYS, sources = UPDATE_SOURCES }) {
  const results = await Promise.allSettled(sources.map(source => fetchSourceManifest(source, fetchImpl, trustedKeys)));
  const verified = results.filter(result => result.status === "fulfilled").map(result => result.value);
  if (verified.length) {
    // Preserve source priority for ties, and keep every digest until the state is checked.
    return verified.sort((a, b) => compareVersions(b.manifest.version, a.manifest.version));
  }
  if (results.length === 1) throw results[0].reason;
  throw new AggregateError(results.map(result => result.reason), "No portable update source returned a valid manifest");
}

module.exports = { fetchSourceManifest, fetchPortableManifests };
