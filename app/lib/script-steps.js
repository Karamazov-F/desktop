"use strict";

const { capabilityTable, fieldsFor, factsFor, opAllowed, DIRECTIONS, string, enumeration, number, integer, boolean, array, object } = require("./capability-table");

const controls = ["branch", "choose", "together", "repeat"];
const CONDITION_POLL_MS = 1000;
const issue = (path, code, message) => ({ path, code, message });
const defineIssues = codes => Object.freeze(Object.fromEntries(codes.map(code =>
  [code, (path, message) => issue(path, code, message)])));
const stepIssues = defineIssues([
  "capability-not-ready", "unknown-fact", "fact-comparison", "unknown-tag", "nested-control", "capability-caller",
  "step-fields", "together-space", "together-two-body", "together-two-say", "unknown-op", "user-only-capability",
  "range", "unknown-place", "space-unreachable", "not-on-ground", "static-step-limit", "execution-step-limit",
  "repeat-too-short", "bucket-contract", "silent-greet", "interaction-order", "together-interaction", "not-on-window",
]);
const spaceVocabulary = ["spaces", "directions", "places"];
const unknownWordCode = field => `unknown-${field}`;
function stepWordIssues(table) {
  return Object.fromEntries(Object.values(table.capabilities).filter(row => row.callers.includes("script"))
    .flatMap(row => Object.entries(row.fields ?? {}))
    .filter(([, field]) => field.vocabulary && !spaceVocabulary.includes(field.vocabulary))
    .map(([field, rule]) => [unknownWordCode(field), { field, vocabulary: rule.vocabulary }]));
}
const unique = values => [...new Set(values)];
const own = Object.hasOwn;

function conditionShape(table, generation = false, branch = true) {
  const facts = Object.keys(table.facts).filter(name => table.facts[name].ready !== false && (branch || name !== "interaction"));
  return object({
    fact: generation ? enumeration(facts) : string(),
    is: facts.includes("interaction") ? { type: ["boolean", "string"] } : boolean,
    in: array(string(), 7, 1), min: number(), max: number(), not: boolean,
  }, ["fact"]);
}

function fieldShape(field, table, generation) {
  if (field.conditionList) return array(conditionShape(table, generation, false), 3, 1);
  const { vocabulary, exclusiveMinimum, ...schema } = field;
  return schema;
}

function controlShape(op, primitive, table, generation) {
  const sequence = array(primitive, 6, 1);
  switch (op) {
    case "branch": return object({ if: array(conditionShape(table, generation), 3, 1), then: sequence, else: sequence }, ["if", "then"]);
    case "choose": return object({ options: array(object({ weight: integer(1, 100), steps: sequence }, ["weight", "steps"]), 4, 2) }, ["options"]);
    case "together": return object({ steps: array(primitive, 3, 2) }, ["steps"]);
    case "repeat": return { ...object({ steps: sequence, times: integer(2, 5), timesMax: integer(2, 5) }, ["steps", "times"]),
      upperBounds: { timesMax: "times" } };
  }
}

function destinations(vocabulary, starts, caller, table) {
  const travel = table.capabilities.space;
  if (caller === "react" || !travel?.callers.includes(caller) || travel.ready === false ||
      !starts.some(space => opAllowed("space", travel, vocabulary.surfaces[space], space, vocabulary))) return starts;
  return unique([...starts, ...Object.keys(vocabulary.surfaces).filter(space =>
    opAllowed("space", travel, vocabulary.surfaces[space], space, vocabulary))]);
}

function fieldWords(field, vocabulary, spaces, table) {
  if (field === "expressions") return vocabulary.expressions;
  if (field === "spaces") return Object.keys(vocabulary.surfaces);
  return unique(spaces.flatMap(space => {
    const surface = vocabulary.surfaces[space];
    const values = surface[field] ?? (field === "directions" && surface.canWalk ? DIRECTIONS[space] : []);
    return field === "places" ? values.filter(place => own(table.places, place) && table.places[place].ready !== false) : values;
  }));
}

function primitiveSchema(vocabulary, spaces, caller, table, pools) {
  const properties = {};
  const ops = [];
  for (const [op, row] of Object.entries(table.capabilities)) {
    if (!row.fields || !row.callers.includes(caller) || row.ready === false) continue;
    const allowed = spaces.filter(space => opAllowed(op, row, vocabulary.surfaces[space], space, vocabulary));
    if (!allowed.length) continue;
    const fields = Object.entries(fieldsFor(row, caller)).flatMap(([key, field]) => {
      const values = field.vocabulary ? fieldWords(field.vocabulary, vocabulary, allowed, table) : key === "pool" ? pools : undefined;
      if (values && !values.length) return [];
      const schema = fieldShape(field, table, true);
      if (values) schema.enum = values;
      return [[key, schema]];
    });
    if ((row.modelRequired && caller !== "script" ? row.modelRequired : row.required)?.some(key => !fields.some(([name]) => name === key))) continue;
    ops.push(op);
    for (const [key, schema] of fields) properties[key] = schema;
  }
  return object({ op: enumeration(ops), ...properties, onFail: enumeration(["stop", "skip"]) }, ["op"]);
}

const narratedOps = ["act", "pose", "walk"];

function stepsSchema(vocabulary, spaces, caller, table, pools, selected, narration) {
  const primitive = primitiveSchema(vocabulary, spaces, caller, table, pools);
  if (narration && primitive.properties.op.enum.some(op => narratedOps.includes(op))) primitive.properties.narration = narration;
  const properties = { ...primitive.properties, op: enumeration([...primitive.properties.op.enum, ...selected]) };
  for (const op of selected) {
    const fields = controlShape(op, primitive, table, true).properties;
    if (op === "together" && selected.includes("repeat")) fields.steps = array(primitive, 6, 1);
    Object.assign(properties, fields);
  }
  if (caller === "script" && selected.includes("repeat") && selected.includes("branch")) {
    // The flattened schema shares steps between repeat and together. checkSteps enforces placement.
    const branch = controlShape("branch", primitive, table, true);
    properties.steps.items = object({ ...primitive.properties, ...branch.properties,
      op: enumeration([...primitive.properties.op.enum, "branch"]) }, ["op"]);
  }
  return array(object(properties, ["op"]), 12, 1);
}

function lanes(step) {
  switch (step.op) {
    case "branch": return [["then", step.then], ["else", step.else ?? []]];
    case "choose": return step.options.map(({ steps }, index) => [`options[${index}].steps`, steps]);
    case "repeat":
    case "together": return [["steps", step.steps]];
    default: return [];
  }
}

function* primitives(steps, path = "") {
  for (const [index, step] of steps.entries()) {
    const key = `${path}[${index}]`;
    const children = lanes(step);
    if (!children.length) yield [step, key];
    else for (const [field, list] of children) yield* primitives(list, `${key}.${field}`);
  }
}

function checkSteps(steps, { caller, bucket, table, path, checkShape, errors, unsupported, textCheck, tagExists, author, narration }) {
  const report = (where, makeIssue, message, target = errors) => target.push(makeIssue(where, message));
  if (bucket === "grabbed") {
    const op = steps[0]?.op;
    // Unknown steps are disabled by stepCheck, not a library-wide error.
    const known = typeof op === "string" && (controls.includes(op) || own(table.capabilities, op));
    if (steps.length !== 1 || (known && op !== "say") || author === "model") {
      report(path, stepIssues["bucket-contract"], "Only a single local say is allowed while held");
    }
  }
  let allowedFacts;
  function conditions(items, where, hasInteraction = false) {
    allowedFacts ??= factsFor(table, caller, bucket);
    for (const [index, condition] of items.entries()) {
      const key = `${where}[${index}]`;
      const fact = own(allowedFacts, condition.fact) ? allowedFacts[condition.fact] : undefined;
      if (!fact || fact.ready === false) {
        report(key, fact ? stepIssues["capability-not-ready"] : stepIssues["unknown-fact"], `Unavailable fact: ${condition.fact}`, unsupported);
        continue;
      }
      const { is, in: values, min, max } = condition;
      if (condition.fact === "interaction" && (!hasInteraction || author === "model")) {
        report(key, stepIssues["interaction-order"], "Only a local branch after waitInteraction can test interaction");
      }
      const actual = [is !== undefined && "is", values !== undefined && "in", (min !== undefined || max !== undefined) && "range"].filter(Boolean);
      if (actual.length !== 1 || actual[0] !== fact.comparison || min >= max ||
          (is !== undefined && (fact.values ? !fact.values.includes(is) : typeof is !== "boolean")) ||
          [min, max].some(value => value !== undefined && (value < fact.min || value > fact.max)) ||
          values?.some(value => fact.values ? !fact.values.includes(value) : !new RegExp(fact.pattern).test(value))) {
        report(key, stepIssues["fact-comparison"], `Invalid comparison for ${condition.fact}`);
      }
      if (condition.fact === "playedToday" && tagExists && values?.some(tag => !tagExists(tag))) {
        report(key, stepIssues["unknown-tag"], "No script writes a referenced tag");
      }
    }
  }

  function sequence(list, prefix, parent) {
    let hasInteraction = false;
    for (const [index, step] of list.entries()) {
      stepCheck(step, `${prefix}[${index}]`, parent, hasInteraction);
      if (step?.op === "waitInteraction" || (step?.op === "repeat" && Array.isArray(step.steps) &&
          step.steps.some(child => child?.op === "waitInteraction"))) hasInteraction = true;
    }
  }

  function stepCheck(step, where, parent, hasInteraction) {
    if (!step || typeof step !== "object" || Array.isArray(step) || typeof step.op !== "string") {
      checkShape(step, object({ op: string() }, ["op"]), where, errors);
      return;
    }
    if (controls.includes(step.op)) {
      const roundBranch = parent === "repeat" && hasInteraction && step.op === "branch" &&
        Array.isArray(step.if) && step.if.some(item => item?.fact === "interaction");
      if (parent && !roundBranch) { report(where, stepIssues["nested-control"], "Only interaction branches after a wait may nest in repeat"); return; }
      if (caller === "react") { report(where, stepIssues["capability-caller"], "React only supports basic steps"); return; }
      const { op, ...fields } = step;
      const count = errors.length;
      const shape = controlShape(op, { type: "deferred-step" }, table, false);
      checkShape(fields, shape, where, errors);
      if (errors.length !== count) return;
      if (op === "branch") conditions(step.if, `${where}.if`, hasInteraction);
      for (const [upper, lower] of Object.entries(shape.upperBounds ?? {})) {
        if (step[upper] < step[lower]) report(where, stepIssues["step-fields"], `${upper} must be at least ${lower}`);
      }
      for (const [field, list] of lanes(step)) sequence(list, `${where}.${field}`, op);
      if (op === "together") {
        const rows = step.steps.map(child => child && own(table.capabilities, child.op) ? table.capabilities[child.op] : null);
        if (rows.some(row => row?.playerOnly)) report(where, stepIssues["together-interaction"], "Wait for an interaction separately");
        if (rows.some(row => row?.transition === "space")) report(where, stepIssues["together-space"], "Together cannot switch space");
        if (rows.filter(row => row?.channel === "body").length > 1) report(where, stepIssues["together-two-body"], "Together can use the body once");
        if (rows.filter(row => row?.channel === "speech").length > 1) report(where, stepIssues["together-two-say"], "Together can speak once");
      }
      return;
    }
    const row = own(table.capabilities, step.op) ? table.capabilities[step.op] : null;
    if (!row) { report(where, stepIssues["unknown-op"], `Unknown capability: ${step.op}`, unsupported); return; }
    if (!row.callers.includes(caller) || (row.playerOnly && author === "model")) {
      report(where, row.callers.length === 1 && row.callers[0] === "user" ? stepIssues["user-only-capability"] : stepIssues["capability-caller"],
        `${step.op} cannot be called by ${author === "model" ? author : caller}`);
      return;
    }
    const fields = fieldsFor(row, caller);
    const schema = object({ op: string(), onFail: enumeration(["stop", "skip"]),
      ...(narration && author !== "model" && narratedOps.includes(step.op) && { narration }),
      ...Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, fieldShape(field, table, false)])) }, ["op"]);
    const count = errors.length;
    checkShape(step, schema, where, errors);
    if (errors.length !== count) return;
    const required = caller === "script" ? row.required : row.modelRequired ?? row.required;
    const choices = caller === "script" || !row.modelFields ? row.oneOfFields : undefined;
    if (required?.some(key => !own(step, key)) || (choices && choices.filter(key => own(step, key)).length !== 1) ||
        (row.playerOnly && step.onFail === "skip") ||
        (step.op === "waitInteraction" && (unique(step.accept).length !== step.accept.length ||
          (own(step, "grabLine") && !step.accept.includes("grab")))) ||
        Object.entries(row.requiresField ?? {}).some(([field, needs]) => own(step, field) && !own(step, needs)) ||
        Object.entries(row.upperBounds ?? {}).some(([upper, lower]) => own(step, upper) && step[upper] < step[lower])) {
      report(where, stepIssues["step-fields"], `Invalid argument combination for ${step.op}`);
    }
    for (const [key, field] of Object.entries(fields)) {
      if (!own(step, key)) continue;
      if (step[key] <= field.exclusiveMinimum) report(`${where}.${key}`, stepIssues["range"], `Expected above ${field.exclusiveMinimum}`);
      if (field.conditionList) conditions(step[key], `${where}.${key}`);
      if (field.vocabulary === "places") {
        const place = own(table.places, step[key]) ? table.places[step[key]] : undefined;
        if (!place || place.ready === false) report(`${where}.${key}`, place ? stepIssues["capability-not-ready"] : stepIssues["unknown-place"],
          `Unavailable place: ${step[key]}`, unsupported);
      }
    }
    if (row.ready === false) report(where, stepIssues["capability-not-ready"], `${step.op} is awaiting its host`, unsupported);
    if (own(step, "text")) textCheck?.(step.text, `${where}.text`);
  }
  sequence(steps, path);
}

function sizeOf(steps) {
  let staticSize = 0, executionSize = 0;
  for (const step of steps) {
    const children = lanes(step).map(([, list]) => sizeOf(list));
    if (!children.length) { staticSize++; executionSize++; continue; }
    staticSize += children.reduce((sum, child) => sum + child.staticSize, 0);
    executionSize += step.op === "repeat" ? children[0].executionSize * (step.timesMax ?? step.times)
      : step.op === "together" ? children[0].executionSize : Math.max(...children.map(child => child.executionSize));
  }
  return { staticSize, executionSize };
}

function stepProblem(step, state, vocabulary, table, path) {
  const { space, onWindow } = state, surface = vocabulary.surfaces[space];
  const row = table.capabilities[step.op];
  if (!row?.fields || row.ready === false) return stepIssues["unknown-op"](path, `Unavailable capability: ${step.op}`);
  const fields = row.fields;
  for (const [key, field] of Object.entries(fields)) {
    if (!own(step, key) || !field.vocabulary) continue;
    const values = fieldWords(field.vocabulary, vocabulary, [space], table);
    if (values.includes(step[key])) continue;
    const unavailableSpace = spaceVocabulary.includes(field.vocabulary) ||
      fieldWords(field.vocabulary, vocabulary, Object.keys(vocabulary.surfaces), table).includes(step[key]);
    const message = `${step[key]} is unavailable in ${space}`;
    return unavailableSpace ? stepIssues["space-unreachable"](`${path}.${key}`, message) : issue(`${path}.${key}`, unknownWordCode(key), message);
  }
  if (!opAllowed(step.op, row, surface, space, vocabulary) || (row.transition === "space" &&
      !opAllowed(step.op, row, vocabulary.surfaces[step.toSpace], step.toSpace, vocabulary))) {
    return stepIssues["space-unreachable"](path, `${step.op} cannot run from ${space}`);
  }
  if (step.op === "waitWindowClose" && !onWindow) return stepIssues["not-on-window"](path, "Wait for closure on the bound window");
  if (onWindow && (row.ground || (row.needs === "canWalk" && (step.to && !["left", "center", "right"].includes(step.to) ||
      ["up", "down"].includes(step.dir))))) {
    return stepIssues["not-on-ground"](path, `${step.op} needs the ground`);
  }
  return null;
}

const bucketOutcomes = Object.freeze({
  food: Object.freeze({ meals: 1 }),
  comeOut: Object.freeze({ cameOut: true, wentBack: false }),
  leave: Object.freeze({ left: true }),
});
const hasBucketContract = bucket => own(bucketOutcomes, bucket);
const repeatCount = (step, random) => step.times + (step.timesMax === undefined ? 0 :
  Math.floor(random() * (step.timesMax - step.times + 1)));

function fulfills(bucket, state) {
  return !hasBucketContract(bucket) || Object.entries(bucketOutcomes[bucket]).every(([fact, expected]) =>
    (typeof expected === "boolean" ? Boolean(state[fact]) : state[fact]) === expected);
}

function nextState(step, state, row) {
  const next = { ...state };
  if (row.transition === "space") {
    next.space = step.toSpace;
    next.cameOut ||= step.toSpace === "desktop";
    next.wentBack ||= state.cameOut && step.toSpace === "wallpaper";
  }
  if (row.transition === "perch") next.onWindow = step.toPerch === "window";
  if (step.op === "eat") next.meals = Math.min(2, state.meals + 1);
  if (row.channel === "body") next.left = step.op === "space" && step.toSpace === "wallpaper" ||
    step.op === "nest" && step.toNest === "inside";
  if (row.channel === "speech") next.said = true;
  return next;
}

function bounds(step, timings, texts, table = capabilityTable) {
  const row = table.capabilities[step.op];
  const estimates = row.timing?.(step, timings, texts) ?? [0, 0];
  return [step.onFail === "skip" ? 0 : estimates[0], estimates[1]];
}

function analyzeSteps(steps, { vocabulary, space, table = capabilityTable, path = "steps", bucket, durations, texts, onWindow = false, caller,
  checkRepeatTiming = true, startSpaces = [space], checkWindowJump = onWindow }) {
  const issues = new Map();
  const add = problem => issues.set(`${problem.path}:${problem.code}`, problem);
  const keyOf = state => [state.space, state.onWindow, state.meals, state.cameOut, state.wentBack, state.left, state.said].join("/");
  const merge = states => {
    const byState = new Map();
    for (const state of states) {
      const key = keyOf(state), prior = byState.get(key);
      byState.set(key, prior ? { ...state, min: Math.min(prior.min, state.min), max: Math.max(prior.max, state.max) } : state);
    }
    return [...byState.values()];
  };
  const initial = { space, onWindow, meals: 0, cameOut: false, wentBack: false, left: false, said: false, min: 0, max: 0 };
  const size = sizeOf(steps);
  if (size.staticSize > 32) add(stepIssues["static-step-limit"](path, "At most 32 basic steps across all branches"));
  if (size.executionSize > 96) add(stepIssues["execution-step-limit"](path, "At most 96 basic steps per execution path"));
  if (issues.size) return { problems: [...issues.values()], seconds: 0, guaranteed: 0, endSpaces: [] };

  function primitive(step, state, where) {
    const location = caller === "react" ? initial : state;
    const problem = stepProblem(step, location, vocabulary, table, where);
    if (problem) { add(problem); return []; }
    // An existing binding prevents takeoff. A skipped failure keeps that binding.
    if (checkWindowJump && location.onWindow && step.op === "perch" && step.toPerch === "window") {
      if (step.onFail === "skip") return [state];
      add(stepIssues["not-on-ground"](where, "Land before jumping onto another window"));
      return [];
    }
    const changed = nextState(step, state, table.capabilities[step.op]);
    const [min, max] = bounds(step, durations?.[location.space], texts?.(step) ?? [], table);
    const succeeded = { ...changed, min: state.min + min, max: state.max + max };
    return step.onFail === "skip" ? [succeeded, { ...state, max: state.max + max }] : [succeeded];
  }

  function sequence(list, states, where) {
    for (const [index, step] of list.entries()) {
      const key = `${where}[${index}]`;
      states = merge(states.flatMap(state => advance(step, state, key)));
    }
    return states;
  }

  function advance(step, state, where) {
    const children = lanes(step);
    if (!children.length) return primitive(step, state, where);
    if (step.op === "together") {
      let outcomes = [state];
      for (const [index, child] of step.steps.entries()) {
        const variants = primitive(child, { ...state, min: 0, max: 0 }, `${where}.steps[${index}]`);
        const row = table.capabilities[child.op];
        outcomes = merge(outcomes.flatMap(before => variants.map(after => ({
          ...(row.channel === "body" ? { ...after, said: before.said || after.said } : { ...before, said: before.said || after.said }),
          min: Math.max(before.min, state.min + after.min), max: Math.max(before.max, state.max + after.max),
        }))));
      }
      return outcomes;
    }
    if (step.op === "repeat") {
      let current = [state];
      const results = [];
      for (let times = 1; times <= (step.timesMax ?? step.times); times++) {
        current = merge(current.flatMap(before => sequence(step.steps, [{ ...before, min: 0, max: 0 }], `${where}.steps`).map(after => {
          if (checkRepeatTiming && after.min < 1) add(stepIssues["repeat-too-short"](where, "Each repetition must guarantee at least one second"));
          return { ...after, min: before.min + after.min, max: before.max + after.max };
        })));
        if (times >= step.times) results.push(...current);
      }
      return results;
    }
    return children.flatMap(([field, list]) => sequence(list, [state], `${where}.${field}`));
  }

  const states = sequence(steps, startSpaces.map(space => ({ ...initial, space })), path);
  if (states.some(state => !fulfills(bucket, state))) add(stepIssues["bucket-contract"](path, `Every path must complete ${bucket}`));
  if (bucket === "greet" && states.some(state => !state.said)) add(stepIssues["silent-greet"](path, "Every greet path must speak"));
  return { problems: [...issues.values()], seconds: Math.max(0, ...states.map(state => state.max)),
    canEndOnWindow: states.some(state => state.onWindow),
    guaranteed: states.length ? Math.min(...states.map(state => state.min)) : 0, endSpaces: unique(states.map(state => state.space)) };
}

function conditionsMatch(conditions, facts) {
  return conditions.every(condition => {
    const value = facts[condition.fact];
    if (value == null && capabilityTable.facts[condition.fact]?.localOnly) return false;
    const matched = condition.in ? condition.in.some(entry => Array.isArray(value) ? value.includes(entry) : value === entry)
      : own(condition, "is") ? value === condition.is
        : Number.isFinite(value) && value >= (condition.min ?? -Infinity) && value < (condition.max ?? Infinity);
    return condition.not ? !matched : matched;
  });
}

module.exports = { controls, destinations, stepsSchema, primitiveSchema, lanes, primitives, conditionShape, controlShape, defineIssues, stepIssues, stepWordIssues,
  checkSteps, analyzeSteps, conditionsMatch, bucketOutcomes, hasBucketContract, fulfills, nextState, bounds, stepProblem, repeatCount,
  CONDITION_POLL_MS };
