"use strict";

const validity = new Map();

function validTimezone(zone) {
  if (typeof zone !== "string" || !zone) return undefined;
  if (!validity.has(zone)) {
    let valid = true;
    try {
      new Intl.DateTimeFormat(undefined, { timeZone: zone });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      valid = false;
    }
    if (validity.size >= 16) validity.delete(validity.keys().next().value);
    validity.set(zone, valid);
  }
  return validity.get(zone) ? zone : undefined;
}

function readSystemTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function resolveSystemTimezone(readTimezone = readSystemTimezone) {
  let zone;
  try {
    zone = readTimezone();
  } catch {
    return "UTC";
  }
  return validTimezone(zone) ?? "UTC";
}

module.exports = { validTimezone, resolveSystemTimezone };
