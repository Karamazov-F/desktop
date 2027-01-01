"use strict";

const { createHash } = require("node:crypto");
const { clipTiming } = require("./animation-transitions");
const { surfaceCapabilities } = require("./capability-catalog");
const { expressions } = require("./expression-catalog");
const { stripModelProtocol, stripControlTags } = require("./control-tags");
const { capabilityTable, fieldsFor, factsFor, placesFor, v1to, DIRECTIONS, SURFACES, ACTIVITIES,
  ID, LINE, TAG, CLIP, string, enumeration, number, integer, boolean, array, object } = require("./capability-table");
const { controls, destinations, stepsSchema, primitiveSchema, primitives, checkSteps, analyzeSteps, bounds, defineIssues } = require("./script-steps");

// P3 will derive the defaults from the built-in behavior tree.
const BUCKETS = Object.freeze(["idle", "poke", "petted", "fed", "dropped", "greet"]);
const WINDOW_BUCKETS = Object.freeze(["idle", "poke", "petted"]);
const OPTIONAL_BUCKETS = Object.freeze(["food", "nestDrop", "calledOut", "leave", "comeOut", "grabbed"]);
const ALL_BUCKETS = [...BUCKETS, ...OPTIONAL_BUCKETS];
const LOCALES = { zh: 40, en: 90, ja: 40 };
const DATE = "^(\\d{4}-)?\\d{2}-\\d{2}$";
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_SCRIPTS = 10_000;
const MAX_LINES = 50_000;
const MAX_VOCABULARY_ITEMS = 256 * 1024;

// Decide before v1 migration or disabling unsupported scripts changes the
// library's size. The runtime flag is never written back to scripts.json.
function usesExpandedHistory(library, bytes = 0) {
  return library?.expandedHistory === true || bytes > 256 * 1024 ||
    library?.scripts?.length > 500 || library?.lines?.length > 2000;
}
const own = Object.hasOwn;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const issue = (path, code, message) => ({ path, code, message });
const libraryIssues = defineIssues([
  "type", "enum", "pattern", "date-time", "range", "item-count",
  "required", "unknown-field", "unknown-space", "unknown-performance", "unknown-posture", "unknown-place",
  "unknown-expression", "cannot-walk", "missing-fallback", "missing-silent-idle", "step-fields", "condition-fields",
  "invalid-text", "text-length", "model-protocol", "text-markup", "duplicate", "duration-limit",
  "unknown-bucket", "space-unreachable", "mode", "invalid-json", "too-large", "unknown-script",
  "vocabulary-hash", "surface-places", "surface-directions", "unknown-pool", "author-fields", "unknown-tag",
  "silent-greet", "unknown-line", "empty-pool", "fallback-capability", "window-contract",
]);
const unique = values => [...new Set(values)];
const formatPath = (path, key) => path ? `${path}.${key}` : key;

function checkShape(value, schema, path, errors) {
  const report = (makeIssue, message) => errors.push(makeIssue(path || "$", message));
  const { type } = schema;
  if (type === "deferred-step") return;
  const matches = Array.isArray(type) ? type.includes(typeof value) :
    type === "object" ? isObject(value) :
    type === "array" ? Array.isArray(value) :
    type === "integer" ? Number.isInteger(value) :
    type === "number" ? Number.isFinite(value) : typeof value === type;
  if (!matches) return report(libraryIssues["type"], `Expected ${type}`);
  if (schema.enum && !schema.enum.includes(value)) report(libraryIssues["enum"], `Expected one of ${schema.enum.join(", ")}`);
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) report(libraryIssues["pattern"], `Expected ${schema.pattern}`);
  if (schema.format === "date-time" && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !validDate(value.slice(0, 10)) || !Number.isFinite(Date.parse(value)))) report(libraryIssues["date-time"], "Expected an ISO date and time");
  if (schema.minimum !== undefined && (value < schema.minimum || value > schema.maximum)) report(libraryIssues["range"], `Expected ${schema.minimum}–${schema.maximum}`);
  if (type === "array") {
    if (value.length < schema.minItems || value.length > schema.maxItems) return report(libraryIssues["item-count"], `Expected ${schema.minItems}–${schema.maxItems} items`);
    for (const [index, entry] of value.entries()) checkShape(entry, schema.items, `${path}[${index}]`, errors);
  }
  if (type === "object") {
    for (const key of schema.required) {
      if (!own(value, key)) errors.push(libraryIssues["required"](formatPath(path, key), "Missing required field"));
    }
    for (const [key, entry] of Object.entries(value)) {
      const child = formatPath(path, key);
      if (!own(schema.properties, key)) errors.push(libraryIssues["unknown-field"](child, "Unknown field"));
      else checkShape(entry, schema.properties[key], child, errors);
    }
  }
}

function validDate(value) {
  if (!new RegExp(DATE).test(value) || value.startsWith("0000")) return false;
  const full = value.length === 5 ? `2000-${value}` : value;
  const date = new Date(`${full}T00:00:00Z`);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === full;
}

function vocabularyOf(pack, { pools = [], behavior = pack.behaviorTree?.version === 2 ? pack.behaviorTree : null,
  version = 2, table = capabilityTable } = {}) {
  const surfaces = {};
  const pet = pack.kind === "pet";
  const wallpaper = Boolean(pack.wallpaper);
  const travel = wallpaper;
  for (const space of SURFACES) {
    const data = space === "desktop" ? pack : pack.wallpaper;
    if (!data) continue;
    const capabilities = surfaceCapabilities(pack, { surface: space === "desktop" ? "pet" : space });
    const canWalk = capabilities.directions.length > 0;
    const surface = {
      performances: data.performances === undefined ? [] : capabilities.performances,
      postures: capabilities.rests,
      places: placesFor(table, space, { canWalk, pet, wallpaper, ground: Boolean(data.ground) }),
      canWalk,
    };
    if (version === 1) surface.places = v1to(surface.places);
    else {
      surface.directions = capabilities.directions;
      surface.ops = Object.entries(table.capabilities).filter(([, row]) => !row.playerOnly && row.callers.includes("script") &&
        row.ready !== false && row.spaces.includes(space) && (!row.pet || pet) &&
        (!row.needs || (row.needs === "travel" ? travel
          : row.needs === "canWalk" ? canWalk : surface[row.needs]?.length))).map(([op]) => op);
    }
    surfaces[space] = surface;
  }
  const buckets = new Set();
  function visit(node) {
    if (node?.type === "action" && node.name === "runScript") {
      const bucket = node.args?.bucket;
      if (!ALL_BUCKETS.includes(bucket)) throw new Error(`Unknown runScript bucket: ${bucket}`);
      buckets.add(bucket);
    }
    for (const child of node?.children || []) visit(child);
    if (node?.child) visit(node.child);
    for (const choice of node?.choices || []) visit(choice.node);
  }
  if (behavior) {
    visit(behavior.root);
    for (const tree of Object.values(behavior.subtrees || {})) visit(tree);
  }
  return { surfaces, expressions: expressions.filter(item => item.modelAllowed).map(item => item.id),
    pools: [...pools], buckets: behavior ? [...buckets] : [...BUCKETS] };
}

function vocabularyHash(vocabulary) {
  const canonical = JSON.stringify(vocabulary, (_, value) => {
    if (Array.isArray(value)) return [...value].sort();
    if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    return value;
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function clipDurations(pack, vocabulary) {
  return Object.fromEntries(Object.entries(vocabulary.surfaces).map(([space, surface]) => {
    const states = (space === "desktop" ? pack : pack.wallpaper).states;
    function timing(ids, guaranteed = false) {
      return Object.fromEntries(ids.map(id => {
        const clip = states[id];
        const seconds = (clip.variants ?? [clip]).map(value =>
          guaranteed && (value.loop ?? clip.loop) ? 0 : clipTiming(value).durationMs / 1000);
        return [id, guaranteed ? Math.min(...seconds) : Math.max(...seconds)];
      }));
    }
    return [space, { performances: timing(surface.performances), guaranteedPerformances: timing(surface.performances, true),
      postures: timing(surface.postures) }];
  }));
}

const surfaceShape = object({
  performances: array(string({ pattern: CLIP }), MAX_VOCABULARY_ITEMS),
  postures: array(enumeration(["idle", "sleep", "sit", "lie", "stand"]), 5),
  places: array(enumeration(["left", "center", "right", "cursor"]), 4),
  canWalk: boolean,
}, ["performances", "postures", "places", "canWalk"]);
const v2SurfaceShape = object({ ...surfaceShape.properties,
  places: array(string({ pattern: ID }), MAX_VOCABULARY_ITEMS),
  ops: array(string({ pattern: ID }), MAX_VOCABULARY_ITEMS),
  directions: array(enumeration(DIRECTIONS.wallpaper), 4),
}, [...surfaceShape.required, "ops", "directions"]);
const vocabularyShape = (version) => object({
  surfaces: object(Object.fromEntries(SURFACES.map(space => [space, version === 1 ? surfaceShape : v2SurfaceShape])), ["desktop"]),
  expressions: array(string({ pattern: ID }), MAX_VOCABULARY_ITEMS),
  pools: array(string({ pattern: ID }), MAX_VOCABULARY_ITEMS),
  buckets: array(enumeration(version === 1 ? BUCKETS : ALL_BUCKETS), ALL_BUCKETS.length, 1),
}, ["surfaces", "expressions", "pools", "buckets"]);
const header = version => ({
  schemaVersion: integer(1, 2), libraryId: string({ pattern: ID }),
  locales: version === 1 ? array(enumeration(["zh", "en"]), 2, 1)
    : array(enumeration(Object.keys(LOCALES)), Object.keys(LOCALES).length, 1),
  vocabulary: vocabularyShape(version), vocabularyHash: string({ pattern: "^sha256:[0-9a-f]{64}$" }),
});

const legacyRows = Object.entries(capabilityTable.capabilities).filter(([, row]) => row.v1);
const words = { performance: "performances", posture: "postures", to: "places", expression: "expressions" };

function stepShape() {
  return object({ op: enumeration(legacyRows.map(([op]) => op)),
    ...Object.assign({}, ...legacyRows.map(([, row]) => fieldsFor(row, "script", 1))) }, ["op"]);
}

const deferredSteps = array({ type: "deferred-step" }, 12, 1);
function narrationShape(locales) {
  const fields = (locales ?? Object.keys(LOCALES)).map(locale => [locale, string({ minLength: 1, maxLength: LOCALES[locale] })]);
  return { ...object(Object.fromEntries(fields), locales ?? []),
    description: "Optional story narration on a successful act, pose or walk. May convey the character's thoughts or motives. Never invent a user response or reveal another branch." };
}
function bodyShape(locales, version = 2) {
  const when = object({
    ...(version === 2 && { onWindow: { ...boolean, description: "Desktop idle, poke or petted only. True starts on a window, false on the ground." } }),
    event: enumeration(version === 1 ? BUCKETS : ALL_BUCKETS), space: array(enumeration(SURFACES), 2, version === 1 ? 0 : 1),
    weekdays: array(integer(1, 7), 7), hourFrom: integer(0, 23), hourTo: integer(1, 24),
    dates: array(string({ pattern: DATE }), 16),
    companionDaysMin: integer(1, Number.MAX_SAFE_INTEGER),
    idleMinutesMin: integer(0, 10080), idleMinutesMax: integer(0, 10080),
    systemIdleMinutesMin: integer(0, 10080), systemIdleMinutesMax: integer(0, 10080),
    previousIdleMinutesMin: integer(0, 10080), previousIdleMinutesMax: integer(0, 10080),
    returned: boolean,
    mealAgoMinutesMin: integer(0, 10080), mealAgoMinutesMax: integer(0, 10080),
    asleep: boolean, activity: array(enumeration(ACTIVITIES), 3),
    playedToday: array(string({ pattern: TAG }), 4), notPlayedToday: array(string({ pattern: TAG }), 4),
  }, ["event"]);
  const texts = Object.fromEntries(locales.map(locale => [locale, string()]));
  return object({
    lines: array(object({ id: string({ pattern: LINE }), pool: string({ pattern: ID }), ...texts }, ["id", ...locales]), MAX_LINES, 1),
    scripts: array(object({
      id: string({ pattern: ID }), when, steps: version === 1 ? array(stepShape(), 12, 1) : deferredSteps, weight: integer(1, 100),
      cooldownMinutes: integer(0, 10080), once: enumeration(["none", "day", "forever"]),
      tags: array(string({ pattern: TAG }), 8), author: enumeration(["pack", "model", "user"]),
      ...(version === 2 && { stayOnWindow: { ...boolean, enum: [true],
        description: "Desktop idle, poke or petted only. Keep the perch if still supported at completion. Otherwise omit." } }),
      expiresAt: string({ format: "date-time" }),
    }, ["id", "when", "steps", "weight", "cooldownMinutes", "once", "tags", "author"]), MAX_SCRIPTS, 1),
  }, ["lines", "scripts"]);
}

function stepProblem(step, vocabulary, space, path) {
  const surface = vocabulary.surfaces[space];
  if (!surface) return libraryIssues["unknown-space"](path, `Unknown space: ${space}`);
  for (const [field, category] of Object.entries(words)) {
    if (!own(step, field)) continue;
    const entries = field === "expression" ? vocabulary.expressions : surface[category];
    if (!entries.includes(step[field])) return libraryIssues[field === "to" ? "unknown-place" : `unknown-${field}`](`${path}.${field}`, `${step[field]} is unavailable in ${space}`);
  }
  if (step.op === "walk" && !surface.canWalk) return libraryIssues["cannot-walk"](path, `Walking is unavailable in ${space}`);
  return null;
}

function windowScriptAllowed({ when, author }) {
  return WINDOW_BUCKETS.includes(when.event) && when.space?.length === 1 && when.space[0] === "desktop" &&
    (author === "pack" || author === "user");
}

function canRunScript(script, vocabulary, space, options = {}) {
  if (!vocabulary.surfaces[space]) return false;
  const version = options.version ?? (vocabulary.surfaces[space].ops ? 2 : 1);
  if (script.when.onWindow !== undefined || script.stayOnWindow !== undefined) {
    if (version !== 2 || space !== "desktop" || !windowScriptAllowed(script)) return false;
    if (script.when.onWindow !== undefined && options.onWindow !== undefined &&
        script.when.onWindow !== Boolean(options.onWindow)) return false;
  }
  if (version === 1) {
    return script.steps.every(step => !stepProblem(step, vocabulary, space, ""));
  }
  return !v2PreflightProblems(script, vocabulary, space, options).length;
}

function v2PreflightProblems(script, vocabulary, space, options) {
  // Timing was checked when the library was validated. Preflight uses the current location and words.
  const available = availableVocabulary(vocabulary, options.reachable, space);
  return analyzeSteps(script.steps, { ...options, onWindow: options.onWindow ?? script.when.onWindow,
    checkWindowJump: script.when.onWindow !== undefined || Boolean(script.stayOnWindow),
    vocabulary: available, space, bucket: script.when.event,
    checkRepeatTiming: false }).problems;
}

function bucketSpaces(vocabulary, bucket) {
  if (["calledOut", "comeOut"].includes(bucket)) return vocabulary.surfaces.wallpaper ? ["wallpaper"] : [];
  return ["petted", "fed", "dropped", "grabbed", "food", "nestDrop", "leave"].includes(bucket) ? ["desktop"] : Object.keys(vocabulary.surfaces);
}

const fallbackRules = Object.freeze({ whenFields: Object.freeze(["event", "space"]), cooldownMinutes: 0, once: "none" });
const extraFallbackConditions = when => Object.keys(when).filter(key => !fallbackRules.whenFields.includes(key));

function isFallback(script) {
  return !script.stayOnWindow && Object.keys(script.when).every(key => fallbackRules.whenFields.includes(key)) &&
    script.cooldownMinutes === fallbackRules.cooldownMinutes &&
    script.once === fallbackRules.once && !script.expiresAt;
}

const hasSay = script => [...primitives(script.steps)].some(([step]) => step.op === "say");
const dependsOnLiveTarget = (step, table) => table.capabilities[step.op].transient || table.places[step.to]?.transient;

function shardFallbackCandidates(scripts, bucket, table, diagnose) {
  const shape = bodyShape([], 2).properties.scripts.items;
  return scripts.map((script, scriptIndex) => {
    const errors = [];
    checkShape(script, shape, "", errors);
    const baseline = !errors.length && isFallback(script);
    const blocked = [];
    if (!errors.length && (diagnose || baseline)) {
      checkSteps(script.steps, { caller: "script", bucket, table, path: "steps", checkShape, errors, unsupported: errors,
        author: script.author, narration: narrationShape() });
      if (!errors.length) {
        for (const [step, path] of primitives(script.steps)) {
          if (!dependsOnLiveTarget(step, table) || (bucket === "food" && step.op === "eat") ||
              (bucket === "leave" && (step.toSpace === "wallpaper" || step.toNest === "inside")) ||
              (bucket === "comeOut" && step.toSpace === "desktop")) continue;
          blocked.push({ op: step.op, to: step.to, path });
        }
      }
    }
    return { script, scriptIndex, errors, blocked, eligible: baseline && !errors.length && !blocked.length };
  });
}

function fallbackFindings(rows, vocabulary, space, table, silent) {
  const includesSpace = script => !Array.isArray(script.when?.space) || script.when.space.includes(space);
  const relevant = rows.filter(({ script }) => includesSpace(script));
  return (relevant.length ? relevant : rows).map(({ script, scriptIndex, errors, blocked }) => ({
    id: script.id,
    scriptIndex,
    extraConditions: extraFallbackConditions(script.when ?? {}),
    cooldown: script.cooldownMinutes !== fallbackRules.cooldownMinutes,
    once: script.once !== fallbackRules.once,
    expires: Boolean(script.expiresAt),
    excludedSpace: !includesSpace(script),
    invalid: errors[0],
    blocked,
    unreachable: !errors.length && includesSpace(script) ? v2PreflightProblems(script, vocabulary, space, { version: 2, table })[0] : undefined,
    speaks: silent && !errors.length && hasSay(script),
  }));
}

function checkFallbacks(scripts, vocabulary, issues, missingFallbacks, { version = 1, table = capabilityTable,
  v1Ids = new Set(), disabled = [], warnings = issues, requiredBucket, diagnose = false } = {}) {
  const buckets = requiredBucket === undefined ? vocabulary.buckets.filter(bucket => !OPTIONAL_BUCKETS.includes(bucket)) : [requiredBucket];
  const rows = requiredBucket === undefined ? null : shardFallbackCandidates(scripts, requiredBucket, table, diagnose);
  const eligible = rows ? rows.filter(row => row.eligible).map(row => row.script) : scripts;
  for (const bucket of buckets) {
    for (const space of bucketSpaces(vocabulary, bucket)) {
      const baseline = script => script.when.event === bucket && isFallback(script) && (!script.when.space || script.when.space.includes(space));
      const runnable = script => baseline(script) &&
        canRunScript(script, vocabulary, space, { version: v1Ids.has(script.id) ? 1 : version, table });
      const silentIdle = bucket === "idle" && eligible.some(script => !hasSay(script) && runnable(script));
      const output = disabled.some(baseline) ? warnings : issues;
      const add = (makeIssue, message, silent) => {
        const problem = makeIssue("scripts", message);
        if (diagnose && rows) Object.assign(problem, { bucket, space, silent, candidates: fallbackFindings(rows, vocabulary, space, table, silent) });
        output.push(problem);
      };
      if (!silentIdle && !eligible.some(runnable)) {
        add(libraryIssues["missing-fallback"], `No fallback for ${bucket} in ${space}`, false);
        missingFallbacks?.push({ bucket, space });
      }
      if (bucket === "idle" && !silentIdle) {
        add(libraryIssues["missing-silent-idle"], `No silent idle fallback in ${space}`, true);
      }
    }
  }
}

const isCoverageIssue = ({ code }) => code === "missing-fallback" || code === "missing-silent-idle";

function locateIssue(problem, library) {
  const [root, index] = problem.path.match(/^(lines|scripts)\[(\d+)\](?=\.|$)/)?.slice(1) ?? [];
  const id = library?.[root]?.[index]?.id;
  if (typeof id !== "string") return problem;
  if (root === "lines") return { ...problem, lineId: id };
  const [, step, child] = problem.path.match(
    /^scripts\[\d+\]\.steps\[(\d+)\](?:\.(?:then|else|steps|options\[\d+\]\.steps)\[(\d+)\])?/,
  ) ?? [];
  return { ...problem, scriptId: id, ...(step === undefined ? {} : { stepIndex: Number(step) }),
    ...(child === undefined ? {} : { childIndex: Number(child) }) };
}

function checkStep(step, path, errors) {
  const row = capabilityTable.capabilities[step.op];
  const fields = Object.keys(fieldsFor(row, "script", 1));
  const report = message => errors.push(libraryIssues["step-fields"](path, message));
  if (Object.keys(step).some(key => key !== "op" && !fields.includes(key))) report(`Unexpected field for ${step.op}`);
  if (step.op === "walk" || step.op === "say") {
    if (own(step, fields[0]) === own(step, fields[1])) report(`Expected exactly one of ${fields[0]}, ${fields[1]}`);
  } else if (!own(step, fields[0])) report(`Missing ${fields[0]} for ${step.op}`);
  if (step.op === "wait" && step.secondsMax < step.seconds) report("secondsMax must be at least seconds");
}

function checkWhen(when, path, errors) {
  const report = message => errors.push(libraryIssues["condition-fields"](path, message));
  if (own(when, "hourFrom") !== own(when, "hourTo") || (own(when, "hourFrom") && when.hourFrom === when.hourTo)) {
    report("Expected distinct hourFrom and hourTo together");
  }
  for (const fact of ["idleMinutes", "mealAgoMinutes"]) {
    if (when[`${fact}Min`] > when[`${fact}Max`]) report(`${fact}Min exceeds ${fact}Max`);
  }
  const previous = own(when, "previousIdleMinutesMin") || own(when, "previousIdleMinutesMax");
  if ((previous || own(when, "returned")) && when.event !== "idle") report("Return conditions require the idle bucket");
  if (previous && when.returned === false) report("Previous idle duration requires a return");
  if ((previous || when.returned) && when.systemIdleMinutesMin >= 1) report("A return expires at one minute idle");
  if ((when.systemIdleMinutesMin ?? 0) >= (when.systemIdleMinutesMax ?? Infinity) ||
      Math.max(1, when.previousIdleMinutesMin ?? 0) >= (when.previousIdleMinutesMax ?? Infinity)) {
    report("Expected a nonempty system or previous idle range");
  }
  if (when.dates?.some(date => !validDate(date))) report("Expected real calendar dates");
  if (when.playedToday?.some(tag => when.notPlayedToday?.includes(tag))) report("playedToday overlaps notPlayedToday");
}

function checkText(value, locale, path, errors) {
  const text = value.trim();
  const report = (makeIssue, message) => errors.push(makeIssue(path, message));
  if (!text || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) report(libraryIssues["invalid-text"], "Expected nonempty text on one line without control characters");
  if (text.length > 2 * LOCALES[locale] || [...text].length > LOCALES[locale]) return report(libraryIssues["text-length"], `Expected at most ${LOCALES[locale]} Unicode code points`);
  if (stripModelProtocol(text) !== text || stripControlTags(text) !== text || /<<\s*(?:act|emo|expr|cue)\s*[:：]|\[(?:act|emo|expr|cue)\s*[:：][^\]]*\]|【[^】]*】/iu.test(text)) {
    report(libraryIssues["model-protocol"], "Model protocol markers are not allowed");
  }
  if (/(?:\b[a-z][a-z0-9+.-]*:\/\/|\b(?:https?|mailto|data):\S|\bwww\.|\b(?:[a-z0-9-]+\.)+(?:com|net|org|gov|edu|io|cn|jp|dev|app|ai)\b|[@＠][\p{L}\p{N}_])/iu.test(text) ||
      /[`]|!?\[[^\]]+\]\s*(?:\(|\[|:)|^\s*(?:#{1,6}\s|>\s?|[-+*]\s|\d+[.)]\s)|!\[[^\]]*\]|\*{2}|_{2}|~~|\*[^*]+\*|(?:^|[^\p{L}\p{N}_])_[^_]+_(?=$|[^\p{L}\p{N}_])/u.test(text)) {
    report(libraryIssues["text-markup"], "URLs, mentions and Markdown are not allowed");
  }
}

function checkUnique(values, path, errors, idField) {
  const seen = new Set(values);
  if (seen.size === values.length) return;
  if (!idField) { errors.push(libraryIssues["duplicate"](path, "Duplicate values")); return; }
  for (const [index, id] of values.entries()) {
    if (!seen.delete(id)) errors.push({ ...libraryIssues["duplicate"](`${path}[${index}].id`, "Duplicate values"), [idField]: id });
  }
}

function lineIndex(library) {
  const lines = new Map(), pools = new Map();
  for (const line of library.lines) {
    lines.set(line.id, line);
    if (line.pool) {
      if (!pools.has(line.pool)) pools.set(line.pool, []);
      pools.get(line.pool).push(line);
    }
  }
  return { lines, pools };
}

// Scan each shared pool once. V1 picks the first longest original string
// before trimming for timing. V2 bounds use the trimmed lengths instead.
function timingTexts({ lines, pools }, locales) {
  const ranges = new Map();
  return (step, version = 2) => {
    if (step.op !== "say" || step.text !== undefined) return [];
    if (step.line) {
      const line = lines.get(step.line);
      return line ? locales.map(locale => line[locale]) : [];
    }
    if (!ranges.has(step.pool)) {
      let min, max, longestRaw;
      for (const line of pools.get(step.pool) ?? []) {
        for (const locale of locales) {
          const raw = line[locale];
          if (longestRaw === undefined || raw.length > longestRaw.length) longestRaw = raw;
          const text = raw.trim();
          if (min === undefined || text.length < min.length) min = text;
          if (max === undefined || text.length > max.length) max = text;
        }
      }
      ranges.set(step.pool, {
        legacy: longestRaw === undefined ? [] : [longestRaw],
        trimmed: min === undefined ? [] : [min, max],
      });
    }
    const range = ranges.get(step.pool);
    return version === 1 ? range.legacy : range.trimmed;
  };
}

function stepSeconds(step, durations, text) {
  return bounds(step, durations, text === undefined ? [] : [text])[1];
}

function durationCheck(seconds, path, errors, warnings) {
  if (seconds > 300) errors.push(libraryIssues["duration-limit"](path, "Script duration exceeds 300 seconds"));
  else if (seconds > 120) warnings.push(issue(path, "long-script", "Script duration exceeds 120 seconds"));
}

function missingDurations(warnings) {
  warnings.push(issue("durations", "missing-durations", "Duration checks skipped without clip timings"));
}

function libraryPaths(script, vocabulary, path, { version = 1, table = capabilityTable, durations, texts, checkRepeatTiming } = {}) {
  const { event, space } = script.when;
  if (!vocabulary.buckets.includes(event)) return { problems: [libraryIssues["unknown-bucket"](`${path}.when.event`, `Unavailable bucket: ${event}`)] };
  const allowed = bucketSpaces(vocabulary, event);
  const spaces = space?.length ? space : allowed;
  if (version === 2) {
    const paths = spaces.map(here => allowed.includes(here) && own(vocabulary.surfaces, here)
      ? analyzeSteps(script.steps, { vocabulary, space: here, onWindow: script.when.onWindow, table, bucket: event,
        checkWindowJump: script.when.onWindow !== undefined || Boolean(script.stayOnWindow),
        path: `${path}.steps`, durations, texts, checkRepeatTiming })
      : { problems: [libraryIssues["space-unreachable"](`${path}.when.space`, `Unavailable starting space: ${here}`)] });
    if (!paths.length) return { problems: [libraryIssues["space-unreachable"](`${path}.when.space`, `No starting space for ${event}`)] };
    const valid = paths.filter(row => !row.problems.length);
    if (script.stayOnWindow && valid.length && !valid.some(row => row.canEndOnWindow)) {
      return { problems: [libraryIssues["window-contract"](`${path}.stayOnWindow`, "At least one path must end on a window")] };
    }
    return { problems: !space && valid.length ? [] : paths.flatMap(row => row.problems),
      seconds: Math.max(0, ...valid.map(row => row.seconds)) };
  }
  const problems = spaces.map(here => {
    if (!own(vocabulary.surfaces, here)) return [libraryIssues["unknown-space"](`${path}.when.space`, `Unavailable space: ${here}`)];
    return script.steps.map((step, index) => stepProblem(step, vocabulary, here, `${path}.steps[${index}]`)).filter(Boolean);
  });
  // A script with no explicit space is playable anywhere its whole sequence fits.
  return { problems: !space?.length && problems.some(list => !list.length) ? [] : problems.flat() };
}

function libraryStepProblems(script, vocabulary, path, options) {
  return libraryPaths(script, vocabulary, path, options).problems;
}

function upgradeVocabulary(snapshot, table) {
  return { ...snapshot, surfaces: Object.fromEntries(Object.entries(snapshot.surfaces).map(([space, surface]) => [space, {
    ...surface, directions: surface.canWalk ? DIRECTIONS[space] : [],
    ops: Object.entries(table.capabilities).filter(([, row]) => row.v1 &&
      (row.needs === "canWalk" ? surface.canWalk : !row.needs || surface[row.needs].length)).map(([op]) => op),
  }])) };
}

function validateLibrary(json, vocabulary, { bytes, mode = "build", durations, table = capabilityTable, checkRepeatTiming, locate } = {}) {
  const errors = [], warnings = [], missingFallbacks = [];
  let accepted;
  const result = () => ({ ok: errors.length === 0, library: errors.length ? null : accepted ?? json,
    errors: locate ? errors.map(problem => locateIssue(problem, json)) : errors,
    warnings: locate ? warnings.map(problem => locateIssue(problem, json)) : warnings, missingFallbacks });
  if (!["build", "runtime"].includes(mode)) {
    errors.push(libraryIssues["mode"]("mode", "Expected build or runtime"));
    return result();
  }
  if (typeof json === "string") {
    bytes = Buffer.byteLength(json);
    if (bytes <= MAX_BYTES) {
      try { json = JSON.parse(json.replace(/^\uFEFF/, "")); }
      catch { errors.push(libraryIssues["invalid-json"]("$", "Invalid JSON")); return result(); }
    }
  }
  bytes ??= Buffer.byteLength(JSON.stringify(json) ?? "");
  if (bytes > MAX_BYTES) {
    errors.push(libraryIssues["too-large"]("$", `Library must be at most ${MAX_BYTES / 1024 / 1024} MiB`));
    return result();
  }
  const locales = Array.isArray(json?.locales) ? json.locales.filter(locale => typeof locale === "string" && own(LOCALES, locale)) : [];
  const version = json?.schemaVersion === 2 ? 2 : 1;
  const schema = bodyShape(unique(locales), version);
  const fields = header(version);
  Object.assign(schema.properties, fields);
  schema.required.push(...Object.keys(fields));
  const nativeScriptShape = schema.properties.scripts.items;
  const hasLegacyScripts = version === 2 && Array.isArray(json.v1ScriptIds) && json.v1ScriptIds.length > 0;
  if (version === 2) schema.properties.v1ScriptIds = array(string({ pattern: ID }), MAX_SCRIPTS, 1);
  if (hasLegacyScripts) schema.properties.scripts.items = { type: "deferred-step" };
  checkShape(json, schema, "", errors);
  if (errors.length) return result();
  const v1Ids = new Set(json.v1ScriptIds);
  if (hasLegacyScripts) {
    if (locate) {
      // The id also chooses the v1 schema, so report collisions before checking the step shape.
      const legacyIds = new Set(v1Ids);
      for (const [index, script] of json.scripts.entries()) {
        if (v1Ids.has(script?.id) && !legacyIds.delete(script.id)) {
          errors.push(libraryIssues["duplicate"](`scripts[${index}].id`, "Duplicate values"));
        }
      }
      if (errors.length) return result();
    }
    const v1ScriptShape = bodyShape([], 1).properties.scripts.items;
    v1ScriptShape.properties.steps.items.properties.to = surfaceShape.properties.places.items;
    for (const [index, script] of json.scripts.entries()) {
      checkShape(script, v1Ids.has(script?.id) ? v1ScriptShape : nativeScriptShape, `scripts[${index}]`, errors);
    }
    if (errors.length) return result();
    checkUnique(json.v1ScriptIds, "v1ScriptIds", errors);
    const ids = new Set(json.scripts.map(script => script.id));
    for (const [index, id] of json.v1ScriptIds.entries()) {
      if (!ids.has(id)) errors.push(libraryIssues["unknown-script"](`v1ScriptIds[${index}]`, `No script with ID: ${id}`));
    }
  }

  const snapshot = json.vocabulary;
  vocabulary ??= snapshot;
  if (json.vocabularyHash !== vocabularyHash(snapshot)) {
    errors.push(libraryIssues["vocabulary-hash"]("vocabularyHash", "Vocabulary hash does not match the snapshot"));
  }
  checkUnique(json.locales, "locales", errors);
  for (const key of ["expressions", "pools", "buckets"]) checkUnique(snapshot[key], `vocabulary.${key}`, errors);
  for (const [space, surface] of Object.entries(snapshot.surfaces)) {
    for (const key of Object.keys(surface).filter(key => Array.isArray(surface[key]))) {
      checkUnique(surface[key], `vocabulary.surfaces.${space}.${key}`, errors);
    }
    if ((space === "wallpaper" && surface.places.includes("cursor")) || (!surface.canWalk && surface.places.length)) {
      errors.push(libraryIssues["surface-places"](`vocabulary.surfaces.${space}.places`, "Places must be reachable in this space"));
    }
    if (version === 2 && (surface.canWalk !== Boolean(surface.directions.length) ||
        surface.directions.some(dir => !DIRECTIONS[space].includes(dir)))) {
      errors.push(libraryIssues["surface-directions"](`vocabulary.surfaces.${space}.directions`, "Directions must be reachable in this space"));
    }
  }
  const { lines, pools } = lineIndex(json);
  const texts = timingTexts({ lines, pools }, locales);
  const declaredPools = new Set(snapshot.pools);
  checkUnique(json.lines.map(line => line.id), "lines", errors, locate ? "lineId" : undefined);
  checkUnique(json.scripts.map(script => script.id), "scripts", errors, locate ? "scriptId" : undefined);
  const usedLines = new Set(), usedPools = new Set();
  for (const [index, line] of json.lines.entries()) {
    if (line.pool && !declaredPools.has(line.pool)) errors.push(libraryIssues["unknown-pool"](`lines[${index}].pool`, `Undeclared pool: ${line.pool}`));
    for (const locale of locales) checkText(line[locale], locale, `lines[${index}].${locale}`, errors);
  }
  if (!durations) missingDurations(warnings);
  const tags = new Set(json.scripts.flatMap(script => script.tags));
  const narration = narrationShape(locales);
  const enabled = [], disabled = [], snapshotEnabled = [];
  for (const [index, script] of json.scripts.entries()) {
    const path = `scripts[${index}]`;
    const scriptVersion = v1Ids.has(script.id) ? 1 : version;
    const { when } = script;
    checkUnique(script.tags, `${path}.tags`, errors);
    for (const [key, value] of Object.entries(when)) if (Array.isArray(value)) checkUnique(value, `${path}.when.${key}`, errors);
    checkWhen(when, `${path}.when`, errors);
    if ((own(when, "onWindow") || script.stayOnWindow) && !windowScriptAllowed(script)) {
      const field = own(when, "onWindow") ? "when.onWindow" : "stayOnWindow";
      errors.push(libraryIssues["window-contract"](`${path}.${field}`, "Expected desktop-only pack or user idle, poke or petted"));
    }
    if ((script.author === "model" && script.weight > 10) || (script.author !== "model" && own(script, "expiresAt"))) {
      errors.push(libraryIssues["author-fields"](path, "Authors other than model cannot expire, and model weights are at most 10"));
    }
    for (const field of ["playedToday", "notPlayedToday"]) {
      for (const tag of when[field] || []) {
        if (!tags.has(tag)) errors.push(libraryIssues["unknown-tag"](`${path}.when.${field}`, `No script writes tag: ${tag}`));
      }
    }
    const beforeSteps = errors.length, unsupported = [];
    if (scriptVersion === 2) checkSteps(script.steps, { caller: "script", bucket: when.event, table, path: `${path}.steps`, checkShape,
      errors, unsupported, author: script.author, narration, tagExists: tag => tags.has(tag) });
    else script.steps.forEach((step, index) => checkStep(step, `${path}.steps[${index}]`, errors));
    if (errors.length !== beforeSteps) continue;
    if (scriptVersion === 1 && when.event === "greet" && !hasSay(script)) {
      errors.push(libraryIssues["silent-greet"](`${path}.steps`, "A greet script must say a line"));
    }
    for (const [step, draw] of primitives(script.steps, `${path}.steps`)) {
      if (step.narration && own(table.capabilities, step.op)) {
        for (const locale of locales) checkText(step.narration[locale], locale, `${draw}.narration.${locale}`, errors);
      }
      // A future operation can use these field names for unrelated data.
      if (step.op !== "say" && step.op !== "waitInteraction") continue;
      const field = step.op === "say" ? "line" : "grabLine";
      if (step[field]) {
        if (!lines.has(step[field])) errors.push(libraryIssues["unknown-line"](`${draw}.${field}`, `Unknown line: ${step[field]}`));
        usedLines.add(step[field]);
      }
      if (step.op === "say" && step.pool) {
        if (!pools.has(step.pool)) errors.push(libraryIssues["empty-pool"](`${draw}.pool`, `Missing or empty pool: ${step.pool}`));
        usedPools.add(step.pool);
      }
    }
    if (unsupported.length) {
      (mode === "runtime" ? warnings : errors).push(...unsupported);
      disabled.push(script);
      continue;
    }
    if (scriptVersion === 2 && isFallback(script) && !OPTIONAL_BUCKETS.includes(when.event)) {
      for (const [step, key] of primitives(script.steps, `${path}.steps`)) {
        if (dependsOnLiveTarget(step, table)) {
          errors.push(libraryIssues["fallback-capability"](key, `${step.op} depends on a live target or transition`));
        }
      }
    }
    const pathOptions = { version: scriptVersion, table, durations, texts, checkRepeatTiming };
    const livePath = vocabulary === snapshot ? null : libraryPaths(script, vocabulary, path, pathOptions);
    const liveProblems = livePath?.problems ?? [];
    // The live pack cannot prove the old clip's duration if that clip or space is gone.
    const missingLiveWords = mode === "runtime" && liveProblems.some(problem =>
      problem.code === "space-unreachable" || problem.code.startsWith("unknown-"));
    const { problems: snapshotProblems, seconds } = libraryPaths(script, snapshot, path,
      missingLiveWords ? { ...pathOptions, checkRepeatTiming: false } : pathOptions);
    errors.push(...snapshotProblems);
    if (!snapshotProblems.length) snapshotEnabled.push(script);
    if (liveProblems.length) {
      (mode === "runtime" ? warnings : errors).push(...liveProblems);
    } else enabled.push(script);
    if (durations && scriptVersion === 2 && !snapshotProblems.length && !liveProblems.length) {
      durationCheck(livePath?.seconds ?? seconds, path, errors, warnings);
    } else if (durations && !snapshotProblems.length && !liveProblems.length) {
      const spaces = (when.space ?? bucketSpaces(vocabulary, when.event)).filter(space => canRunScript(script, vocabulary, space, pathOptions));
      const estimates = spaces.map(space => script.steps.reduce((sum, step) => sum +
        stepSeconds(step, durations[space], step.op === "say" ? texts(step, scriptVersion).reduce((a, b) => a.length >= b.length ? a : b, "") : undefined), 0));
      durationCheck(Math.max(...estimates), path, errors, warnings);
    }
  }
  for (const [index, line] of json.lines.entries()) {
    if (!usedLines.has(line.id) && !usedPools.has(line.pool)) warnings.push(issue(`lines[${index}]`, "unused-line", `Unused line: ${line.id}`));
  }
  for (const [index, pool] of snapshot.pools.entries()) {
    if (!usedPools.has(pool)) warnings.push(issue(`vocabulary.pools[${index}]`, "unused-pool", `Unused pool: ${pool}`));
  }
  if (!errors.length) checkFallbacks(snapshotEnabled, snapshot, errors, undefined,
    { version, table, v1Ids, disabled: mode === "runtime" ? disabled : [] });
  if (mode === "runtime" && !errors.length) {
    if (vocabulary !== snapshot || disabled.length) checkFallbacks(enabled, vocabulary, warnings, missingFallbacks, { version, table, v1Ids });
    const migrated = version === 1 ? upgradeVocabulary(snapshot, table) : snapshot;
    const enabledV1Ids = enabled.filter(script => version === 1 || v1Ids.has(script.id)).map(script => script.id);
    accepted = { ...json, schemaVersion: 2, vocabulary: migrated, vocabularyHash: vocabularyHash(migrated), scripts: enabled,
      liveVocabulary: vocabulary === snapshot ? migrated : vocabulary };
    if (usesExpandedHistory(json, bytes)) accepted.expandedHistory = true;
    if (enabledV1Ids.length) accepted.v1ScriptIds = enabledV1Ids;
    else delete accepted.v1ScriptIds;
  } else if (vocabulary !== snapshot && !errors.length) checkFallbacks(enabled, vocabulary, errors, undefined, { version, table, v1Ids });
  return result();
}

function scheduleShape(windowMinutes, steps = deferredSteps) {
  return object({
    entries: array(object({
      startMinute: number(0, windowMinutes),
      kind: enumeration(["greet"]),
      steps,
    }, ["startMinute", "steps"]), 40, 1),
  }, ["entries"]);
}

function modelOptions(vocabulary, { space, locale }, errors) {
  if (typeof space !== "string" || !own(vocabulary.surfaces, space)) {
    errors.push(libraryIssues["unknown-space"]("space", "Choose a space from the vocabulary"));
  }
  if (typeof locale !== "string" || !own(LOCALES, locale)) errors.push(issue("locale", "locale", "Expected zh, en or ja"));
}

function availableVocabulary(vocabulary, reachable, space) {
  if (reachable === undefined) return vocabulary;
  if (!Array.isArray(reachable) || reachable.some(key => !own(vocabulary.surfaces, key))) {
    throw new Error("Expected available spaces in reachable");
  }
  return { ...vocabulary, surfaces: Object.fromEntries(unique([space, ...reachable]).map(key => [key, vocabulary.surfaces[key]])) };
}

function checkModelSteps(steps, path, vocabulary, { space, startSpaces, locale, table = capabilityTable, durations, caller, bucket }, errors) {
  const before = errors.length;
  checkSteps(steps, { caller, table, path, checkShape, errors, unsupported: errors,
    textCheck: (text, key) => checkText(text, locale, key, errors) });
  if (errors.length !== before) return { seconds: 0, endSpaces: [] };
  const checked = analyzeSteps(steps, { space, startSpaces, vocabulary, table, path, durations, bucket, caller });
  errors.push(...checked.problems.map(problem => problem.code === "silent-greet" && caller === "schedule"
    ? { ...problem, code: "initial-greet" } : problem));
  return checked;
}

function validateSchedule(json, vocabulary, options = {}) {
  // Model lines are free text, not new language columns in an authored pack.
  // Reuse the two length limits without changing the requested or spoken language.
  if (typeof options.locale === "string" && !own(LOCALES, options.locale) &&
      require("./i18n").languages().includes(options.locale)) {
    options = { ...options, locale: options.locale === "zh-Hant" ? "zh" : "en" };
  }
  const { windowMinutes = 120, kind = "renewal", durations, space } = options;
  const errors = [], warnings = [];
  const result = schedule => ({ ok: errors.length === 0, schedule: errors.length ? null : schedule, errors, warnings });
  modelOptions(vocabulary, options, errors);
  if (!["initial", "renewal"].includes(kind)) errors.push(issue("kind", "schedule-kind", "Expected initial or renewal"));
  if (!Number.isFinite(windowMinutes) || windowMinutes <= 0 || windowMinutes > 120) {
    errors.push(issue("windowMinutes", "range", "Expected a positive window of at most 120 minutes"));
  }
  checkShape(json, scheduleShape(windowMinutes), "", errors);
  if (errors.length) return result();
  let available;
  try { available = availableVocabulary(vocabulary, options.reachable, space); }
  catch (error) { errors.push(issue("reachable", "space-unreachable", error.message)); return result(); }
  if (!durations) missingDurations(warnings);
  let previousEnd = 0;
  let startSpaces = [space];
  const entries = [];
  for (const [index, entry] of json.entries.entries()) {
    const path = `entries[${index}]`;
    let { startMinute } = entry;
    if (index > 0 && startMinute <= json.entries[index - 1].startMinute) {
      errors.push(issue(`${path}.startMinute`, "schedule-order", "Start times must strictly increase"));
    }
    if (kind === "initial" && index === 0) {
      if (entry.kind !== "greet" || startMinute !== 0) errors.push(issue(path, "initial-greet", "First entry must greet at minute 0"));
    } else if (entry.kind === "greet") errors.push(issue(path, "unexpected-greet", "Only the first entry of an initial schedule may greet"));
    const errorCount = errors.length;
    const { seconds, endSpaces } = checkModelSteps(entry.steps, `${path}.steps`, available,
      { ...options, startSpaces, caller: "schedule", bucket: entry.kind }, errors);
    if (durations) {
      durationCheck(seconds, path, errors, warnings);
      startMinute = Math.max(startMinute, previousEnd);
      if (startMinute - entry.startMinute > 10 || startMinute > windowMinutes) {
        warnings.push(issue(path, "schedule-dropped", "Entry would start outside the window or over 10 minutes late"));
        continue;
      }
      if (startMinute !== entry.startMinute) warnings.push(issue(path, "schedule-delayed", `Entry moved to minute ${startMinute}`));
      previousEnd = startMinute + Math.max(seconds, 0.001) / 60;
    }
    entries.push({ ...entry, startMinute });
    if (errors.length === errorCount) startSpaces = endSpaces;
  }
  return result({ entries });
}

function reactRows(table, allowSay, reactNow, space) {
  return Object.entries(table.capabilities).filter(([, row]) =>
    row.react && row.ready !== false && row.callers.includes("react") && (allowSay || row.channel !== "speech") &&
    (!reactNow || (row.reactNow && row.spaces.includes(space))))
    .sort(([, a], [, b]) => Number(b.channel === "face") - Number(a.channel === "face"));
}

function reactShape(rows, fields) {
  const properties = {};
  for (const [, row] of rows) {
    const source = fields ?? fieldsFor(row, "react");
    for (const [key, field] of Object.entries(row.react)) {
      if (own(source, field)) properties[key] = source[field];
    }
  }
  return object(properties);
}

function validateReact(json, vocabulary, options = {}) {
  const { allowSay = true, durations, space, table = capabilityTable, reactNow, legacy } = options;
  const errors = [], warnings = [], steps = [];
  const result = () => ({ ok: !errors.length, script: errors.length ? null : { author: "model", steps },
    error: errors[0]?.message, errors, warnings });
  modelOptions(vocabulary, options, errors);
  const rows = reactRows(table, allowSay, reactNow, space);
  if (json?.op && own(table.capabilities, json.op) && table.capabilities[json.op].callers.join() === "user") {
    errors.push(issue("op", "user-only-capability", "This capability can only be started by the user"));
    return result();
  }
  checkShape(json, reactShape(rows), "", errors);
  if (errors.length) return result();
  if (!Object.keys(json).length || (own(json, "performance") && own(json, "posture"))) {
    errors.push(issue("$", "react-fields", "Expected an action, expression, line or destination with no conflicting choices"));
    return result();
  }
  for (const [op, row] of rows) {
    const parameters = Object.entries(row.react).filter(([key]) => own(json, key)).map(([key, field]) => [field, json[key]]);
    if (parameters.length) steps.push({ op, ...Object.fromEntries(parameters) });
  }
  // Legacy chat tools already normalized these values. Site-specific checks
  // belong to their existing hosts, whose failures are part of the contract.
  if (legacy) return result();
  let available;
  try { available = availableVocabulary(vocabulary, options.reachable, space); }
  catch (error) { errors.push(issue("reachable", "space-unreachable", error.message)); return result(); }
  const { seconds } = checkModelSteps(steps, "steps", available, { ...options, startSpaces: [space], caller: "react" }, errors);
  if (!durations) missingDurations(warnings);
  else durationCheck(seconds, "steps", errors, warnings);
  return result();
}

const localeValid = locales => Array.isArray(locales) && locales.length > 0 &&
  unique(locales).length === locales.length && locales.every(locale => typeof locale === "string" && own(LOCALES, locale));
const poolsValid = pools => Array.isArray(pools) && unique(pools).length === pools.length &&
  pools.every(pool => typeof pool === "string" && new RegExp(ID).test(pool));

function buildSchema(vocabulary, { flavor = "json-schema", target = "library", locales = ["zh"], space, reachable, allowSay = true, reactNow,
  pools = vocabulary.pools.length ? vocabulary.pools : undefined, bucket, controls: selected = [], count, table = capabilityTable } = {}) {
  if (!["json-schema", "openapi"].includes(flavor)) throw new Error("Expected json-schema or openapi flavor");
  if (!["library", "schedule", "react"].includes(target)) throw new Error("Expected library, schedule or react target");
  if (!localeValid(locales)) throw new Error("Expected unique zh, en or ja locales");
  if (pools !== undefined && !poolsValid(pools)) throw new Error("Expected unique, valid pool IDs");
  if (!Array.isArray(selected) || unique(selected).length !== selected.length || selected.some(op => !controls.includes(op))) {
    throw new Error("Expected unique controls: branch, choose, together, repeat");
  }
  if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 12)) throw new Error("Expected count between 1 and 12");
  let schema;
  if (target !== "library") {
    table = { ...table, facts: factsFor(table, target) };
    if (!own(vocabulary.surfaces, space)) throw new Error("Model schema needs an available --space desktop|wallpaper");
    if (bucket !== undefined || count !== undefined) throw new Error("Bucket and count apply to library schemas");
    const available = availableVocabulary(vocabulary, reachable, space);
    if (target === "react") {
      if (selected.length) throw new Error("React only supports basic steps");
      const { properties } = primitiveSchema(available, [space], "react", table);
      schema = reactShape(reactRows(table, allowSay, reactNow, space), properties);
      if (reactNow) schema.minProperties = 1;
    } else {
      schema = scheduleShape(120, stepsSchema(available, destinations(available, [space], "schedule", table), "schedule", table, undefined, selected));
    }
  } else {
    const buckets = bucket === undefined ? vocabulary.buckets : [bucket];
    if (!buckets.length || buckets.some(key => !vocabulary.buckets.includes(key))) throw new Error("Expected an available runScript bucket");
    table = { ...table, facts: factsFor(table, "script", buckets.includes("idle") ? "idle" : buckets[0]) };
    const starts = unique(buckets.flatMap(key => bucketSpaces(vocabulary, key)));
    if (!starts.length) throw new Error("No available starting space for the requested buckets");
    schema = bodyShape(locales);
    const line = schema.properties.lines.items.properties;
    if (pools?.length) line.pool = enumeration(pools);
    else if (pools) delete line.pool;
    for (const locale of locales) {
      line[locale].minLength = 1;
      line[locale].maxLength = LOCALES[locale];
      line[locale].description = ({ zh: "Chinese", en: "English", ja: "Japanese" })[locale] + " line, one sentence, at most " + LOCALES[locale] + " characters";
    }
    const script = schema.properties.scripts.items.properties;
    script.author = enumeration(["pack"]);
    delete script.expiresAt;
    script.when.properties.event = enumeration(buckets);
    if (!buckets.some(key => WINDOW_BUCKETS.includes(key))) {
      delete script.when.properties.onWindow;
      delete script.stayOnWindow;
    }
    if (!buckets.includes("idle")) {
      delete script.when.properties.returned;
      delete script.when.properties.previousIdleMinutesMin;
      delete script.when.properties.previousIdleMinutesMax;
    }
    script.when.properties.space.items = enumeration(starts);
    if (buckets.length === 1 && buckets[0] === "grabbed") {
      if (selected.length) throw new Error("The grabbed bucket only supports one say step");
      const speech = { ...table, capabilities: { say: table.capabilities.say } };
      script.steps = stepsSchema(vocabulary, starts, "script", speech, pools, []);
      script.steps.description = "Exactly one say step, referencing a line or pool.";
    } else script.steps = stepsSchema(vocabulary, destinations(vocabulary, starts, "script", table), "script", table, pools, selected, narrationShape(locales));
    if (count !== undefined) {
      schema.properties.lines.description = `Generate at most ${6 * count} lines.`;
      schema.properties.scripts.description = `Generate at most ${count} scripts.`;
    }
  }
  schema.title = { library: "JuziScriptLibraryBody", schedule: "JuziScriptSchedule", react: "JuziScriptReaction" }[target];
  if (/"\$[A-Z][A-Z0-9_]*"/.test(JSON.stringify(schema))) throw new Error("Unexpanded schema placeholder");
  const modelSchema = JSON.parse(JSON.stringify(schema, (key, value) => key === "minItems" || key === "maxItems" ? undefined : value));
  if (flavor === "openapi") return modelSchema;
  return { $schema: "https://json-schema.org/draft/2020-12/schema", ...modelSchema };
}

function renderLibrary(library, { locale = library.locales[0], table = capabilityTable } = {}) {
  if (!library.locales.includes(locale)) locale = library.locales[0];
  const { lines, pools } = lineIndex(library);
  // Authoring CLI copy, separate from UI localization.
  const conditions = values => values.map(value => {
    const label = table.facts[value.fact]?.label ?? value.fact;
    const description = table.facts[value.fact]?.labels?.[value.is] ??
      (value.is !== undefined ? `${value.is ? "" : "未"}${label}` : value.in ? `${label}属于${value.in.join("、")}` // i18n-keep: Chinese authoring CLI render output
      : `${label}${value.min === undefined ? "" : ` ≥ ${value.min}`}${value.max === undefined ? "" : ` < ${value.max}`}`);
    return value.not ? `不满足（${description}）` : description; // i18n-keep: Chinese authoring CLI render output
  }).join("且"); // i18n-keep: Chinese authoring CLI render output
  const renderedPools = new Set();
  const context = {
    lineText: key => lines.get(key)[locale],
    poolText: key => {
      if (renderedPools.has(key)) return key;
      renderedPools.add(key);
      return `${key}：${pools.get(key).map(line => line[locale]).join(" / ")}`;
    },
    conditions,
  };
  const sequence = (steps, separator = " → ") => steps.map(describe).join(separator);
  function describe(step) {
    switch (step.op) {
      case "branch": return `如果${conditions(step.if)}：${sequence(step.then, "、")}${step.else ? `；否则：${sequence(step.else, "、")}` : ""}`; // i18n-keep: Chinese authoring CLI render output
      case "choose": return `随机：${step.options.map(option => `${sequence(option.steps, "、")}（${option.weight}）`).join("／")}`; // i18n-keep: Chinese authoring CLI render output
      case "together": return `一边${sequence(step.steps, "一边")}`; // i18n-keep: Chinese authoring CLI render output
      case "repeat": return `重复 ${step.times}${step.timesMax === undefined ? "" : `–${step.timesMax}`} 遍（${sequence(step.steps, "、")}）`; // i18n-keep: Chinese authoring CLI render output
      default: {
        const body = table.capabilities[step.op].render?.(step, context) ?? step.op;
        return step.narration ? `${body}（旁白「${step.narration[locale]}」）` : body; // i18n-keep: authoring CLI
      }
    }
  }
  const conditionLabels = { space: "空间", weekdays: "星期", dates: "日期", idleMinutesMin: "距上次互动至少", idleMinutesMax: "距上次互动不足", // i18n-keep: authoring CLI
    companionDaysMin: "累计陪伴天数 ≥", // i18n-keep: authoring CLI
    systemIdleMinutesMin: "电脑无操作分钟 ≥", systemIdleMinutesMax: "电脑无操作分钟 <", // i18n-keep: authoring CLI
    previousIdleMinutesMin: "恢复前无操作分钟 ≥", previousIdleMinutesMax: "恢复前无操作分钟 <", // i18n-keep: authoring CLI
    mealAgoMinutesMin: "距上餐至少", mealAgoMinutesMax: "距上餐至多", asleep: "睡着", activity: "活动程度", playedToday: "今天已播", notPlayedToday: "今天未播" }; // i18n-keep: authoring CLI
  return library.scripts.map(script => {
    const { event, hourFrom, hourTo, ...rest } = script.when;
    const filters = Object.entries(rest).map(([key, value]) => key === "asleep" ? (value ? "睡着" : "醒着") // i18n-keep: Chinese authoring CLI render output
      : key === "onWindow" ? (value ? "在窗沿" : "在地面") // i18n-keep: authoring CLI
      : key === "returned" ? (value ? "刚恢复操作" : "没有刚恢复操作") // i18n-keep: authoring CLI
      : key === "space" ? value.map(space => space === "wallpaper" ? "在壁纸" : "在桌面").join("或") // i18n-keep: Chinese authoring CLI render output
        : `${conditionLabels[key]} ${Array.isArray(value) ? value.join("、") : value}`);
    if (hourFrom !== undefined) filters.unshift(`${hourFrom}–${hourTo} 点`); // i18n-keep: authoring CLI
    const once = { none: "不限次数", day: "每天一次", forever: "仅一次" }; // i18n-keep: authoring CLI
    const ending = script.stayOnWindow ? " → 正常结束时若仍站稳则留在窗沿" : ""; // i18n-keep: authoring CLI
    return `[${event}] ${script.id} ${filters.length ? `${filters.join("，")}时：` : ""}${sequence(script.steps)}${ending}（权重 ${script.weight}，冷却 ${script.cooldownMinutes} 分钟，${once[script.once]}）`; // i18n-keep: authoring CLI
  }).join("\n");
}

module.exports = { BUCKETS, OPTIONAL_BUCKETS, ALL_BUCKETS, MAX_BYTES, MAX_SCRIPTS, MAX_LINES, usesExpandedHistory, validateLibrary, vocabularyOf, vocabularyHash, clipDurations, validateSchedule, validateReact,
  buildSchema, renderLibrary, canRunScript, bucketSpaces, isFallback, hasSay, checkFallbacks, isCoverageIssue, lineIndex, timingTexts, stepSeconds, poolsValid, libraryStepProblems,
  libraryIssues, fallbackRules, WINDOW_BUCKETS, windowScriptAllowed };
