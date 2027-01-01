"use strict";

function asSourceRefs(value) {
  if (Array.isArray(value)) return value;
  return typeof value === "string" && value.trim() ? [value] : [];
}

module.exports = { asSourceRefs };
