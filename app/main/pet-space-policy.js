"use strict";

const { defaultBehavior } = require("../lib/generic-scripts");
const MINUTE = 60_000;
const ROLL_MARK = "occlusionRoll";
const returnBlocked = { fact: "wallpaperReturnBlocked", equals: true };
const notBlocked = { not: returnBlocked };
const isNight = hour => hour >= 23 || hour < 7;

function supportsWindowNap(pack) {
  return pack?.behaviorTree === defaultBehavior && pack.id === "cat-niangao" && pack.kind === "pet" &&
    Boolean(pack.windowPerch?.jump?.frames?.length && pack.windowPerch.perch?.frames?.length &&
      pack.states?.sleep?.frames?.length);
}

function isWallpaperReturn(node) {
  return (node.type === "subtree" && node.name === "leave") ||
    (node.type === "action" && (
      (node.name === "switchSpace" && node.args?.to === "wallpaper") ||
      (node.name === "runScript" && node.args?.bucket === "leave")));
}

function guardRestDestinations(node) {
  if (isWallpaperReturn(node)) return { type: "guard", when: notBlocked, child: node };
  if (node.type === "weighted") {
    return { ...node, choices: node.choices.map(choice => isWallpaperReturn(choice.node)
      ? { ...choice, when: choice.when ? { all: [choice.when, notBlocked] } : notBlocked }
      : choice) };
  }
  return node.children ? { ...node, children: node.children.map(guardRestDestinations) } : node;
}

// Keep the original activity-level wait. Recheck the rest conditions when
// that wait expires, including when it straddles a policy tick.
function withWindowStroll(sequence, rest) {
  const due = rest.when.all.filter(condition => !condition.event);
  const stroll = { type: "guard", when: { all: [
    { fact: "space", equals: "desktop" }, { fact: "windowAvailable", equals: true },
    { fact: "canWalk", equals: true }, { not: { fact: "elapsed.windowStroll", lt: 5 * MINUTE } },
    { not: { any: ["inNest", "onWindow", "resting", "asleep"].map(fact => ({ fact, equals: true })) } },
    { not: { all: due } },
  ] }, child: { type: "action", name: "windowStroll" } };
  return { ...sequence, children: sequence.children.map(node =>
    node.type === "fallback" && node.children.some(child => child.name === "runScript" && child.args.bucket === "idle")
      ? { ...node, children: [stroll, ...node.children] } : node) };
}

// Apply the shared rules to the desktop runtime copy of the default tree.
function applySpacePolicy(pack) {
  const graph = pack?.behaviorTree;
  if (graph !== defaultBehavior) return graph;
  const blocked = graph?.root.children.find(node => node.id === "blocked-wall");
  const idle = graph?.root.children.find(node => node.id === "long-idle-rest");
  const rest = graph?.subtrees?.["rest-destination"];
  const waitForCover = blocked?.when.all?.find(condition => condition.fact === "occludedForMs");
  const draw = blocked?.child.children?.find(node => node.type === "weighted");
  const [restMark, ...destinations] = rest?.children ?? [];
  if (!waitForCover || draw?.choices.length !== 2 || !idle?.when.all ||
      restMark?.name !== "markTime" || restMark.args?.key !== "lastRest") return graph;

  const coveredRestMark = "lastCoveredRest";
  const updatedDraw = { ...draw,
    choices: [{ ...draw.choices[0], weight: 9 }, { ...draw.choices[1], weight: 1 }] };
  const comeOutBranch = { ...blocked,
    when: { all: blocked.when.all.map(condition => condition === waitForCover
      ? { ...condition, gte: MINUTE } : condition) },
    child: { ...blocked.child, children: blocked.child.children.map(child => child === draw ? updatedDraw : child) },
  };
  const recentlyRestedWhileCovered = { all: [
    returnBlocked, { fact: "elapsed." + coveredRestMark, lt: 20 * MINUTE },
  ] };
  const restBranch = { ...idle, when: { all: [...idle.when.all, { not: recentlyRestedWhileCovered }] } };
  const replacements = new Map([[blocked, comeOutBranch], [idle, restBranch]]);
  // Keep the bundled cadence, so a sleeping resident can select a wake-up
  // scene against the body's real asleep fact.
  const routine = graph.root.children.find(node => node.id === "idle");
  if (routine?.when.all) {
    const all = routine.when.all.map(condition => condition.not?.fact === "asleep"
      ? { any: [condition, { fact: "windowResident", equals: true }] } : condition);
    const child = supportsWindowNap(pack) && pack.states.walk?.frames?.length
      ? withWindowStroll(routine.child, restBranch) : routine.child;
    replacements.set(routine, { ...routine, when: { all }, child });
  }
  const children = graph.root.children.map(node => replacements.get(node) ?? node);
  const markRest = { type: "fallback", children: [
    { type: "guard", when: returnBlocked, child: { ...restMark, args: { key: coveredRestMark } } },
    restMark,
  ] };
  const usual = destinations.map(guardRestDestinations);
  // One opportunity per marked rest. A miss or a rejected ascent uses the
  // original destinations, including the daytime wallpaper guard.
  const choices = supportsWindowNap(pack) ? [{ type: "fallback", children: [
    { type: "action", name: "windowNap" }, { type: "sequence", children: usual },
  ] }] : usual;
  return { ...graph, root: { ...graph.root, children }, subtrees: { ...graph.subtrees,
    "rest-destination": { ...rest, children: [markRest, ...choices] },
  } };
}

function spacePolicyFacts(policy, observation, hour) {
  return [
    ["occludedForMs", policy.occluded === true ? policy.occludedForMs ?? 0 : 0],
    ["wallpaperReturnBlocked", observation.fullyOccluded === true && !isNight(hour)],
  ];
}

async function withNightReturn({ event, to, signal, space, readClock, marks }, run) {
  if (event !== "spacePolicy" || to !== "wallpaper" || !marks.has(ROLL_MARK) ||
      !space?.onChanged || !isNight(readClock().localHour)) return run();
  const { space: from, epoch, travel } = space.snapshot();
  if (from !== "desktop" || travel) return run();
  // A transition can commit even when the destination cannot paint a receipt.
  const unsubscribe = space.onChanged(({ before, after, reason }) => {
    if (!signal.aborted && reason === "tree" && before.travel?.from === from && before.travel.to === to &&
        !after.travel && after.space === to && after.epoch === epoch + 1) marks.delete(ROLL_MARK);
  });
  try {
    return await run();
  } finally {
    unsubscribe();
  }
}

module.exports = { applySpacePolicy, spacePolicyFacts, supportsWindowNap, withNightReturn };
