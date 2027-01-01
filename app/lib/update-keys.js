"use strict";

// Production Ed25519 public keys only. Test keys are injected by the caller.
const TRUSTED_UPDATE_KEYS = Object.freeze([
  // Entries have the shape { keyId, raw32Base64 }.
  { keyId: "covekin-2026-12", raw32Base64: "diQlmR4UKx2g1XGH3C724aAVdIMnwm3xrGaMh8mMhEg=" },
].map(key => Object.freeze(key)));

module.exports = Object.freeze({ TRUSTED_UPDATE_KEYS });
