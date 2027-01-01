"use strict";

const { stripModelProtocol } = require("./control-tags");

const PLAN_KINDS = Object.freeze(["none", "topic"]);
const MAX_LINE = 120;

function asString(v, max) {
  if (v == null) return "";
  const s = String(v).trim();
  return max != null ? s.slice(0, max) : s;
}

function speechTooLong(text, field) {
  return Array.from(text).length > MAX_LINE
    ? { ok: false, error: "speech-too-long", field, maxLength: MAX_LINE, plan: null } : null;
}

/**
 * @param {object} raw
 * @param {{ topicAllowed?: boolean }} opts
 */
function normalizePlan(raw, opts = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "illegal-plan", plan: null };
  }
  const kind = String(raw.kind || "").toLowerCase();
  if (!PLAN_KINDS.includes(kind)) {
    return { ok: false, error: "illegal-kind", plan: null };
  }

  if (kind === "none") return { ok: true, error: null, plan: { kind } };

  if (opts.topicAllowed === false) {
    return { ok: false, error: "topic-not-allowed", plan: null };
  }
  const text = stripModelProtocol(raw.text).trim();
  const invalid = speechTooLong(text, "text");
  if (invalid) return invalid;
  if (!text) return { ok: false, error: "missing-topic-text", plan: null };
  const basis_refs = Array.isArray(raw.basis_refs)
    ? raw.basis_refs.map((r) => asString(r, 120)).filter(Boolean).slice(0, 8)
    : [];
  const fiction = Boolean(raw.fiction);
  const topic_fingerprint = asString(raw.topic_fingerprint, 120) || null;
  return {
    ok: true,
    error: null,
    plan: { kind: "topic", text, basis_refs, fiction, topic_fingerprint },
  };
}

module.exports = { normalizePlan, PLAN_KINDS, MAX_LINE };
