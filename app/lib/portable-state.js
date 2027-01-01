"use strict";

const { isDeepStrictEqual } = require("node:util");
const { parsePrimaryBases } = require("./update-sources");

const MAX_STATE_BYTES = 128 * 1024;
const MAX_VERSION_LENGTH = 64;
const MAX_CLEANUP_ENTRIES = 256;
const VERSION = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const USED_FIELDS = ["current", "previous", "pending", "failedVersion"];

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isVersion = value => typeof value === "string" && value.length <= MAX_VERSION_LENGTH && VERSION.test(value);
const isSha256 = value => typeof value === "string" && SHA256.test(value);
const isNonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const nullableVersion = value => value === null || isVersion(value);
const pendingKind = value => value === null || value === "update" || value === "manual";
const usedVersions = state => new Set(USED_FIELDS.map(field => state[field]).filter(isVersion));
const isCurrentTrial = state => isRecord(state.trial) && state.trial.version === state.current;

const STATE_VALIDATORS = {
  format: value => value === 1,
  current: isVersion,
  previous: nullableVersion,
  pending: nullableVersion,
  pendingKind,
  trial: value => value === null || isRecord(value),
  failedVersion: nullableVersion,
  highestSeen: nullableVersion,
  highestSeenSha256: value => value === null || isSha256(value),
  launcherVersion: isNonNegativeInteger,
  cleanup: value => Array.isArray(value) && value.length <= MAX_CLEANUP_ENTRIES && value.every(isVersion),
};
const TRIAL_VALIDATORS = { version: isVersion, attempts: isNonNegativeInteger };
const OPTIONAL_STATE_VALIDATORS = { cleanupDeferred: value => value === undefined || value === true };
const KNOWN_STATE_FIELDS = { ...STATE_VALIDATORS, ...OPTIONAL_STATE_VALIDATORS, updateSources: true };

// Canonical decimal segments sort numerically by length, then by ASCII digits.
function compareVersions(left, right) {
  const a = left.split(".");
  const b = right.split(".");
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.length !== y.length) return x.length > y.length ? 1 : -1;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function completeDirectory({ name, exe, complete }) {
  return name.startsWith("app-") && exe && complete;
}

function legalVersions(tree) {
  return tree.filter(completeDirectory)
    .map(({ name }) => name.slice(4)).filter(isVersion);
}

function validField(record, field, validate) {
  return Object.hasOwn(record, field) && validate(record[field]);
}

function hasValidFields(record, validators) {
  return Object.entries(validators).every(([field, validate]) => validField(record, field, validate));
}

function isStateShape(state) {
  return isRecord(state) && hasValidFields(state, STATE_VALIDATORS) &&
    Object.entries(OPTIONAL_STATE_VALIDATORS).every(([field, validate]) => validate(state[field])) &&
    (state.trial === null || hasValidFields(state.trial, TRIAL_VALIDATORS));
}

// Parse supplied bytes as text at the call site. Field validation stays separate
// from directory/trial consistency so recoverable external changes reach their rows.
function parseState(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_STATE_BYTES) return null;
  try {
    const state = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isStateShape(state) ? state : null;
  } catch {
    return null;
  }
}

// R: keep the old queue and versions just dropped from use, minus versions in use now.
function registerCleanup(pre, post) {
  const inUse = usedVersions(post);
  return [...new Set([...pre.cleanup, ...usedVersions(pre)])].filter(version => !inUse.has(version));
}

// The version/replay part of §6 step 4, for already validated manifest metadata.
function canOfferUpdate(state, { version, sha256 }) {
  if (!isVersion(version) || !isSha256(sha256) || compareVersions(version, state.current) <= 0) return false;
  if (state.failedVersion !== null && compareVersions(version, state.failedVersion) === 0) return false;
  const order = compareVersions(version, state.highestSeen ?? state.current);
  return order > 0 || (order === 0 && sha256 === state.highestSeenSha256);
}

// P6: return versions whose app-<version> directory may be removed. A fixed
// startup snapshot limits the work; consult the latest state before each removal.
function planCleanup(state, snapshot = state.cleanup) {
  const inUse = usedVersions(state);
  const queued = new Set(state.cleanup);
  return [...new Set(snapshot)].filter(version => isVersion(version) && queued.has(version) && !inUse.has(version));
}

function confirmHealthyEvent(state) {
  return { row: isCurrentTrial(state) ? "P1" : "P2" };
}

function confirmHealthy(state, tree = []) {
  return applyTransition(state, confirmHealthyEvent(state), tree);
}

function applyTransition(state, event, tree = []) {
  let post;
  switch (event.row) {
    case "P1": // Confirm the active trial and release the old failed version via R.
      if (!isCurrentTrial(state)) return state;
      post = { ...state, trial: null, failedVersion: null };
      break;
    case "P2": // Confirm a normal/rolled-back start, or clear a mismatched trial.
      if (state.trial === null || isCurrentTrial(state)) return state;
      post = { ...state, trial: null };
      break;
    case "P3": // Register the completed download, unless manual rollback is pending.
      if (state.pendingKind === "manual" || !canOfferUpdate(state, event) ||
          !legalVersions(tree).includes(event.version)) return state;
      post = { ...state, pending: event.version, pendingKind: "update" };
      break;
    case "P4": // Request a confirmed manual rollback to an existing previous version.
      if (state.previous === null || !legalVersions(tree).includes(state.previous)) return state;
      post = { ...state, pending: state.previous, pendingKind: "manual" };
      break;
    case "P5": { // Commit the new high-water mark, digest and optional source list together.
      if (!canOfferUpdate(state, event) || compareVersions(event.version, state.highestSeen ?? state.current) <= 0) {
        return state;
      }
      post = { ...state, highestSeen: event.version, highestSeenSha256: event.sha256 };
      if (event.sources !== undefined) {
        const bases = parsePrimaryBases(event.sources);
        if (!bases) throw new Error("Invalid portable manifest source list");
        if (state.updateSources === undefined || state.updateSources?.format === 1) {
          post.updateSources = { ...state.updateSources, format: 1, bases };
        }
      }
      break;
    }
    case "P6": { // Drop successful removals; failed or newly queued work stays queued.
      const deletions = event.deletions ?? {};
      const removed = new Set(planCleanup(state, event.snapshot)
        .filter(version => Object.hasOwn(deletions, version) && deletions[version] === true));
      const cleanup = registerCleanup(state, state).filter(version => !removed.has(version));
      return cleanup.length === state.cleanup.length ? state : { ...state, cleanup };
    }
    default:
      throw new RangeError("Unknown portable state row: " + event.row);
  }
  const cleanup = registerCleanup(state, post);
  if (cleanup.length > MAX_CLEANUP_ENTRIES) post.cleanupDeferred = true;
  return { ...post, cleanup: cleanup.slice(0, MAX_CLEANUP_ENTRIES) };
}

function indexDirectories(tree) {
  const directories = Object.create(null);
  for (const { name, exe, complete } of tree) {
    const directory = { name, exe, complete };
    if (!Object.hasOwn(directories, name) || completeDirectory(directory)) directories[name] = directory;
  }
  return directories;
}

function isLaunchable(tree, version) {
  if (!isVersion(version)) return false;
  const directory = tree["app-" + version];
  return directory !== undefined && completeDirectory(directory);
}

function cleanupCounts(state) {
  const counts = new Map();
  if (Array.isArray(state?.cleanup)) {
    for (const version of state.cleanup) counts.set(version, (counts.get(version) ?? 0) + 1);
  }
  return counts;
}

function projectVersionField(subject, field, value) {
  if (field === "cleanup") return subject;
  return USED_FIELDS.includes(field) ? value === subject.version : value;
}

// A version-specific check reads membership for its own version. Changing another
// version in a reference field or the cleanup queue leaves that observation intact.
function recordReads(source, scope, reads, { subject, trialScope } = {}) {
  const observation = field => reads[scope + "." + field] ??= {};
  return new Proxy(Object.create(null), {
    get(_target, field) {
      const entry = observation(field);
      const value = source?.[field];
      if (trialScope && field === "trial" && isRecord(value)) {
        entry.record = true;
        return recordReads(value, trialScope, reads);
      }
      entry.value = subject ? projectVersionField(subject, field, value) : value;
      return entry.value;
    },
    getOwnPropertyDescriptor(_target, field) {
      const present = source != null && Object.hasOwn(source, field);
      observation(field).present = present;
      return present ? { configurable: true } : undefined;
    },
  });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + Array.from(value, canonicalJson).join(",") + "]";
  if (!isRecord(value)) return JSON.stringify(value) ?? "null";
  const fields = Object.keys(value).sort().filter(field => value[field] !== undefined);
  return "{" + fields.map(field => JSON.stringify(field) + ":" + canonicalJson(value[field])).join(",") + "}";
}

function checkExtensions(before, after, validators, check, scopes, sameTrial = false) {
  for (const field of Object.keys(before)) {
    if (Object.hasOwn(validators, field)) continue;
    check(({ pre, post, view }) => {
      if (sameTrial && pre.trial.version !== post.trial.version) return false;
      const oldFields = view(before, scopes[0]);
      const newFields = view(after, scopes[1]);
      return !Object.hasOwn(newFields, field) || !isDeepStrictEqual(oldFields[field], newFields[field]);
    });
  }
}

const usedReads = USED_FIELDS.map(field => "post." + field);
const isUsed = post => USED_FIELDS.some(field => post[field]);

const INVARIANTS = {
  // Every complete version directory is in use or queued.
  I1: {
    reads: [...usedReads, "post.cleanup", "post.cleanupDeferred", "tree.app-*"],
    snapshot({ check, directories, counts }) {
      for (const name of Object.keys(directories)) {
        const version = name.slice(4);
        if (!name.startsWith("app-") || !isVersion(version)) continue;
        check(({ post, tree }) => post.cleanupDeferred !== true && isLaunchable(tree, version) && !isUsed(post) && post.cleanup.count === 0,
          { version, count: counts.get(version) ?? 0 });
      }
    },
    transition({ check, pre, post, rows, counts }) {
      if (!rows.includes("P6") || post.cleanupDeferred !== true || !Array.isArray(pre?.cleanup)) return;
      for (const version of pre.cleanup) {
        check(({ post, tree }) => isLaunchable(tree, version) && !isUsed(post) && post.cleanup.count === 0,
          { version, count: counts.get(version) ?? 0 });
      }
    },
  },
  // No invalid, duplicate or in-use version in cleanup.
  I2: {
    reads: [...usedReads, "post.cleanup"],
    snapshot({ check, counts }) {
      check(({ post }) => !Array.isArray(post.cleanup));
      for (const [version, count] of counts) {
        check(({ post }) => post.cleanup.count > 1, { version, count });
        // Entry validity and ownership depend on presence; multiplicity is checked above.
        check(({ post }) => !isVersion(post.cleanup.version) || isUsed(post), { version, count: 1 });
      }
    },
  },
  // Current is launchable and program rows leave it alone.
  I3: {
    reads: ["pre.current", "post.current", "tree.app-*"],
    snapshot({ check }) {
      check(({ post, tree }) => !isLaunchable(tree, post.current));
    },
    transition({ check, pre, rows }) {
      if (pre && rows.some(id => /^P[1-6]$/.test(id))) {
        check(({ pre, post }) => pre.current !== post.current);
      }
    },
  },
  I4: {
    reads: ["pre.failedVersion", "pre.current", "pre.trial", "preTrial.version", "post.failedVersion"],
    transition({ check, pre, rows }) {
      if (!pre || rows.includes("L0")) return;
      check(({ pre, post }) => {
        let expectedFailed = pre.failedVersion;
        if (rows.includes("P1") && isCurrentTrial(pre)) expectedFailed = null;
        if (rows.includes("B1") || rows.includes("C2")) expectedFailed = pre.current;
        return post.failedVersion !== expectedFailed;
      });
    },
  },
  I5: {
    reads: ["pre.current", "pre.failedVersion", "pre.highestSeen", "pre.highestSeenSha256",
      "pre.updateSources", "post.highestSeen", "post.highestSeenSha256", "post.updateSources"],
    transition({ check, pre, rows }) {
      if (!pre || rows.includes("L0")) return;
      check(({ pre, post }) => {
        const { highestSeen: version, highestSeenSha256: sha256 } = post;
        const sourcesChanged = !isDeepStrictEqual(pre.updateSources, post.updateSources);
        if (version === pre.highestSeen && sha256 === pre.highestSeenSha256 && !sourcesChanged) return false;
        return !rows.includes("P5") || !canOfferUpdate(pre, { version, sha256 }) ||
          compareVersions(version, pre.highestSeen ?? pre.current) <= 0 ||
          (sourcesChanged && (post.updateSources?.format !== 1 || !parsePrimaryBases(post.updateSources.bases)));
      });
    },
  },
  // A committed trial belongs to current and has one or two attempts.
  I6: {
    reads: ["post.current", "post.trial", "postTrial.version", "postTrial.attempts"],
    snapshot({ check }) {
      // Each independently broken condition needs its own key. An existing
      // mismatch must not hide a newly invalid attempt count.
      check(({ post }) => post.trial !== null && !isCurrentTrial(post));
      check(({ post }) => isRecord(post.trial) && ![1, 2].includes(post.trial.attempts));
    },
  },
  // Paired pending fields, a usable target, and no pending after a launcher write.
  I7: {
    reads: ["post.pending", "post.pendingKind", "post.current", "post.previous", "tree.app-*"],
    snapshot({ check }) {
      check(({ post }) => !pendingKind(post.pendingKind) || (post.pending === null) !== (post.pendingKind === null));
      check(({ post, tree }) => post.pending !== null && !isLaunchable(tree, post.pending));
      check(({ post }) => post.pendingKind === "update" && isVersion(post.pending) &&
        (!isVersion(post.current) || compareVersions(post.pending, post.current) <= 0));
      check(({ post }) => post.pendingKind === "manual" && post.pending !== null && post.pending !== post.previous);
    },
    transition({ check, launcherWrite }) {
      if (launcherWrite) check(({ post }) => post.pending !== null);
    },
  },
  // Previous can be launched and is different from current.
  I8: {
    reads: ["post.previous", "post.current", "tree.app-*"],
    snapshot({ check }) {
      check(({ post, tree }) => post.previous !== null && !isLaunchable(tree, post.previous));
      check(({ post }) => post.previous !== null && post.previous === post.current);
    },
  },
  // Supported schema, preserved extensions, and launcher-owned launcherVersion.
  I9: {
    reads: ["candidate.post", ...Object.keys(STATE_VALIDATORS).map(field => "post." + field),
      ...Object.keys(OPTIONAL_STATE_VALIDATORS).map(field => "post." + field),
      ...Object.keys(TRIAL_VALIDATORS).map(field => "postTrial." + field),
      "pre.launcherVersion", "pre.trial", "preTrial.version",
      "preExtensions.*", "postExtensions.*", "preTrialExtensions.*", "postTrialExtensions.*"],
    snapshot({ check, post }) {
      if (!isRecord(post)) {
        check(({ view }) => !isRecord(view({ post }, "candidate").post));
        return;
      }
      for (const [field, validate] of Object.entries(STATE_VALIDATORS)) {
        check(({ post }) => !validField(post, field, validate));
      }
      for (const [field, validate] of Object.entries(OPTIONAL_STATE_VALIDATORS)) {
        check(({ post }) => !validate(post[field]));
      }
      if (isRecord(post.trial)) {
        for (const [field, validate] of Object.entries(TRIAL_VALIDATORS)) {
          check(({ post }) => !validField(post.trial, field, validate));
        }
      }
    },
    transition({ check, pre, post, launcherWrite }) {
      if (!pre) return;
      checkExtensions(pre, post, KNOWN_STATE_FIELDS, check, ["preExtensions", "postExtensions"]);
      if (!launcherWrite) check(({ pre, post }) => post.launcherVersion !== pre.launcherVersion);
      if (isRecord(pre.trial) && isRecord(post.trial)) {
        checkExtensions(pre.trial, post.trial, TRIAL_VALIDATORS, check,
          ["preTrialExtensions", "postTrialExtensions"], true);
      }
    },
  },
};

const INVARIANT_READS = Object.fromEntries(Object.entries(INVARIANTS).map(([id, rule]) => [id, rule.reads]));

function inspectInvariants(pre, post, row, directories, onViolation, observeReads) {
  const rows = Array.isArray(row) ? row : [row];
  const launcherWrite = rows.some(id => /^(?:L0|[A-D][1-4])$/.test(id));
  const counts = cleanupCounts(post);
  const validCandidate = isRecord(post);
  for (const [id, rule] of Object.entries(INVARIANTS)) {
    if (!validCandidate && id !== "I9") continue;
    const run = transition => (predicate, subject) => {
      const reads = Object.create(null);
      const view = (source, scope, options) => recordReads(source, scope, reads, options);
      const violated = predicate({
        pre: view(pre, "pre", { trialScope: "preTrial" }),
        post: view(post, "post", { subject, trialScope: "postTrial" }),
        tree: view(directories, "tree"),
        view,
      });
      observeReads?.(id, Object.keys(reads));
      if (violated) onViolation(id, reads, transition);
    };
    const context = { pre, post, rows, launcherWrite, directories, counts };
    rule.snapshot?.({ ...context, check: run(false) });
    if (validCandidate) rule.transition?.({ ...context, check: run(true) });
  }
}

// A launcher row array describes its single committed A–D write. Null pre/row
// checks a snapshot. The observer is used by tests to check rule declarations.
function checkInvariants(pre, post, row, tree, observeReads) {
  const ids = new Set();
  const directories = isRecord(post) ? indexDirectories(tree) : null;
  inspectInvariants(pre, post, row, directories, id => ids.add(id), observeReads);
  return [...ids].sort();
}

function newViolations(pre, post, row, tree) {
  const directories = indexDirectories(tree);
  const before = new Map();
  if (pre != null) {
    inspectInvariants(null, pre, null, directories, (id, reads) => {
      if (!before.has(id)) before.set(id, new Set());
      before.get(id).add(canonicalJson(reads));
    });
  }
  const after = new Map();
  inspectInvariants(pre, post, row, directories, (id, reads, transition) => {
    const key = canonicalJson(reads);
    if (transition || !before.get(id)?.has(key)) {
      if (!after.has(id)) after.set(id, new Set());
      after.get(id).add(key);
    }
  });
  return [...after.keys()].sort().flatMap(id => [...after.get(id)].sort().map(key => ({ id, key })));
}

module.exports = {
  parseState, isStateShape, isVersion, registerCleanup, compareVersions, canOfferUpdate, planCleanup,
  confirmHealthyEvent, confirmHealthy, applyTransition, checkInvariants,
  newViolations, INVARIANT_READS, MAX_STATE_BYTES,
};
