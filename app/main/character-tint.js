"use strict";
const fs = require("node:fs");
const { fileURLToPath } = require("node:url");
const { createTintCache } = require("../lib/character-tint");

// URLs originate only in validated installed pack metadata, never IPC input.
function localPath(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "file:") throw new Error("Unsupported preview URL");
  return fileURLToPath(parsed);
}
function createPreviewTints({ nativeImage, stat = fs.statSync }) {
  return createTintCache({
    revision: url => { const info = stat(localPath(url)); return `${info.size}:${info.mtimeMs}:${info.ctimeMs}`; },
    decode: url => {
      const image = nativeImage.createFromPath(localPath(url));
      if (image.isEmpty()) return null;
      return image.resize({ width: 48, height: 48, quality: "good" }).toBitmap({ scaleFactor: 1 });
    },
  });
}
let previewTints;
function forRows(rows, summaries) {
  if (!previewTints) previewTints = createPreviewTints({ nativeImage: require("electron").nativeImage });
  previewTints.retain(rows.map(row => row.id));
  return rows.map((row, index) => previewTints.get(row.id, row.resourcePackId, summaries[index]?.preview?.url));
}
module.exports = { createPreviewTints, forRows };
