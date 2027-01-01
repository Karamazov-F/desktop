(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetNestGeometry = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  // Coordinates belong to assets/props/nest.png, including its transparent margin.
  // The foreground uses the same image and exact doorway as pointer hit testing.
  const opening = { left: .221, right: .773, top: .416, bottom: .915, shoulder: .673, center: .498 };
  const { left, right, top, bottom, shoulder, center } = opening;
  const NEST_ART = Object.freeze({ width: 1536, height: 1024, seatX: center, seatY: .895,
    doorway: `M ${left} ${bottom} L ${left} ${shoulder} C ${left} .527 .346 ${top} ${center} ${top}
      C .649 ${top} ${right} .527 ${right} ${shoulder} L ${right} ${bottom} Z` });

  function nestTarget(bounds, origin) {
    const x = bounds.x - origin.x, y = bounds.y - origin.y;
    const artwork = { x, y, width: bounds.width, height: bounds.height };
    const rect = nestArtworkRect(artwork, NEST_ART.width, NEST_ART.height);
    const anchorX = rect.x + rect.width * NEST_ART.seatX, anchorY = rect.y + rect.height * NEST_ART.seatY;
    if (anchorX < 0 || anchorX > origin.width || anchorY < 0 || anchorY > origin.height) return null;
    return { x: rect.x + rect.width * left, y: rect.y + rect.height * top,
      width: rect.width * (right - left), height: rect.height * (bottom - top), anchorX, anchorY, artwork };
  }

  // Match the nest window's object-fit: contain and centered alignment.
  function nestArtworkRect(box, imageWidth, imageHeight) {
    if (!box || imageWidth <= 0 || imageHeight <= 0) return null;
    const scale = Math.min(box.width / imageWidth, box.height / imageHeight);
    const width = imageWidth * scale, height = imageHeight * scale;
    return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
  }

  function nestContains(target, point) {
    return Boolean(target && !target.moving && point && Number.isFinite(point.x) && Number.isFinite(point.y) &&
      point.x >= target.x && point.x <= target.x + target.width &&
      point.y >= target.y && point.y <= target.y + target.height);
  }

  return { nestTarget, nestContains, nestArtworkRect, NEST_ART };
});
