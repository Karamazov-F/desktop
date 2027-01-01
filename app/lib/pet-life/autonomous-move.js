(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetAutonomousMove = factory();
})(typeof window !== "undefined" ? window : globalThis, function () {
"use strict";
const minWalkRatio = 0.35;
const minVisibleStepRatio = 0.1;

// Width and distances must share units: stage CSS px or scene canvas units.
const isAutonomousMove = source => source === "autonomy" || source === "model";
function reachableWalks(stageWidth, walkTargets) {
  const min = stageWidth * minWalkRatio;
  const valid = Number.isFinite(stageWidth) && stageWidth > 0 ? walkTargets.filter(t =>
    Number.isFinite(t.maxDistance) && t.maxDistance > 0 && t.maxDistance >= stageWidth * minVisibleStepRatio) : [];
  let targets = valid.filter(t => t.maxDistance >= min);
  const fallback = !targets.length;
  // If neither side can fit a normal walk, use the farther reachable edge.
  if (fallback && valid.length) targets = [valid.reduce((a, b) => b.maxDistance > a.maxDistance ? b : a)];
  return { targets, fallback, min };
}
function resolveWalkMove({ source, move, width, targets, facing }) {
  if (!isAutonomousMove(source)) return move;
  const space = reachableWalks(width, targets);
  const direction = move.direction === "current" ? facing : move.direction;
  const wanted = Math.max(space.min, Number.isFinite(move.distance) ? move.distance : 0);
  const full = space.targets.filter(t => t.maxDistance >= wanted);
  const choices = full.length ? full : space.targets;
  const target = choices.find(t => t.direction === direction) || choices[0];
  if (!target) return null;
  return { ...move, direction: target.direction, distance: space.fallback ? target.maxDistance
    : Math.min(target.maxDistance, wanted) };
}

return { isAutonomousMove, resolveWalkMove, minVisibleStepRatio };
});
