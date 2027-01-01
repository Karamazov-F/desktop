"use strict";

// Process-local and bounded. Export neither identifiers nor caller-provided text.
const stages = new Set(["omitted", "retry", "unavailable", "not-saved", "clarify", "rejected",
  "duplicate", "created", "due", "generation-failed", "committed", "sent", "confirmed", "delivery-failed"]);
const recent = [];

function record(role, stage, id) {
  if (!role || !stages.has(stage)) return;
  recent.push({ role, stage, id, at: Date.now() });
  if (recent.length > 128) recent.shift();
}

function snapshot(role) {
  const ordinals = new Map();
  return recent.filter(row => row.role === role).map(({ stage, at, id }) => {
    if (id && !ordinals.has(id)) ordinals.set(id, ordinals.size + 1);
    return { stage, at, ...(id && { event: ordinals.get(id) }) };
  });
}

module.exports = { record, snapshot };
