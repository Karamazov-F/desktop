"use strict";
const spaces = ["desktop", "wallpaper"];
function destinationSchema(space) {
  return { anyOf: [
    { type: "number", minimum: 0, maximum: 1 },
    { type: "string", enum: ["left", "center", "right", ...(space === "wallpaper" ? [] : ["cursor"])] },
  ] };
}
function destination(args) {
  const to = args?.to;
  if (!(Number.isFinite(to) && to >= 0 && to <= 1) && !["left", "center", "right", "cursor"].includes(to)) return null;
  if (args.run != null && typeof args.run !== "boolean") return null;
  return { to, run: args.run === true };
}
function positionPrompt(fact) {
  if (!spaces.includes(fact?.space)) return "";
  const place = fact.space === "desktop" ? "the desktop" : "the wallpaper";
  const position = Number.isFinite(fact.position) ? `, x=${fact.position.toFixed(2)} (left 0, right 1)` : ", x unavailable";
  return `Current location: ${place}${position}.${fact.space === "wallpaper" ? " No cursor destination in the wallpaper." : ""}${fact.wallpaperOccluded ? " A window covers the wallpaper." : ""}`;
}
// A refused move must end the model's attempts: the text says so and asks for a spoken line.
const MOVE_REFUSED = "Cannot move this turn. Don't retry. Say a line to the user.";
function refusedText(result, fallback) {
  const detail = result?.reason === "behavior-tree-rejected" ? "" : String(result?.error || fallback || "").trim();
  return detail ? `${detail} ${MOVE_REFUSED}` : MOVE_REFUSED;
}
function resultText(result) {
  if (result?.ok) return Number.isFinite(result.position) ? `Arrived at x=${result.position.toFixed(2)}.` : "Arrived.";
  const position = Number.isFinite(result?.position) ? ` Stopped at x=${result.position.toFixed(2)}.` : "";
  return refusedText(result) + position;
}
module.exports = { destinationSchema, destination, positionPrompt, resultText, refusedText, MOVE_REFUSED };
