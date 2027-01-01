"use strict";

const { fetchPortableManifests, fetchSourceManifest } = require("./portable-manifest-fetch");
const { canReadSchema } = require("./portable-manifest");
const { canOfferUpdate } = require("./portable-state");
const { createPortableStateStore } = require("./portable-state-store");
const { RELEASES_URL, sourcesForState, MOCHI_SOURCE } = require("./update-sources");

async function checkPortableUpdate({ exePath, fetchImpl, trustedKeys, readSchema, sources, independent = MOCHI_SOURCE,
  store = createPortableStateStore({ exePath }) }) {
  sources ??= sourcesForState(store.read());
  let candidates;
  try {
    candidates = independent
      ? [await fetchSourceManifest(independent, fetchImpl, [independent.key], require("./mochi-delta").verifyDelta)]
      : await fetchPortableManifests({ fetchImpl, trustedKeys, sources });
  }
  catch (cause) {
    throw Object.assign(new Error(cause.message, { cause }), { code: "PORTABLE_MANIFEST_UNAVAILABLE" });
  }
  let result = { kind: "unavailable" };
  await store.update(state => {
    // A signed launch notice only confirms the installed first release. It
    // must never advance P5, offer a download, or clear a newer release.
    if (independent && candidates[0].manifest.firstRelease === true) {
      const { version } = candidates[0].manifest;
      if (state.current !== version || (state.highestSeen && state.highestSeen !== version)) {
        throw Object.assign(new Error("Unexpected Mochi first release"), { code: "PORTABLE_MANIFEST_UNAVAILABLE" });
      }
      return null;
    }
    const verified = candidates.find(({ manifest, sha256 }) =>
      canOfferUpdate(state, { version: manifest.version, sha256 }));
    if (!verified) {
      if (independent && state.failedVersion && candidates[0].manifest.version === state.failedVersion) {
        result = { kind: "incompatible", reasonKey: "independent.full_update" };
      }
      return null;
    }
    const { manifest, sha256 } = verified;
    const { version, minLauncher } = manifest;
    if (independent && (!manifest.patches.some(p => p.from === state.current) ||
        minLauncher > state.launcherVersion || (readSchema && !canReadSchema(manifest, readSchema())))) {
      result = { kind: "incompatible", version, reasonKey: "independent.full_update" };
    } else if (minLauncher > state.launcherVersion) {
      result = {
        kind: "launcher-too-old", version,
        reasonKey: "updates.portable.launcher_too_old",
        pageUrl: `${RELEASES_URL}/tag/v${encodeURIComponent(version)}`,
      };
    } else if (readSchema && !canReadSchema(manifest, readSchema())) {
      result = { kind: "incompatible", version };
    } else {
      result = { kind: "available", manifest, sha256 };
    }
    // P5 applies the same eligibility guard and leaves an identical retry unchanged.
    // Launcher and schema constraints limit the offer, but the accepted manifest still sets the high-water mark.
    return { row: "P5", version, sha256, sources: manifest.sources };
  });
  return result;
}

module.exports = { checkPortableUpdate };
