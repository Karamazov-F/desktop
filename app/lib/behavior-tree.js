"use strict";
const { treeActionNames } = require("./capability-table");
const { ALL_BUCKETS } = require("./script-library");
const { t } = require("./i18n");

const MAX_DEPTH = 64;
const MAX_VALUES = 8192;
const MAX_TEXT = 65536;
const MAX_NODES = 256;
const MAX_EXPANDED_NODES = 2048;
const MAX_CHILDREN = 32;
const EMPTY_ARGS = Object.freeze({});

function invalid(path, message) {
  throw new TypeError(`${path}: ${message}`);
}

function isRecord(value) {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isPrimitive(value) {
  return value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value);
}

function copyTreeData(source) {
  let values = 0;
  let text = 0;

  function addText(value, path) {
    text += value.length;
    if (text > MAX_TEXT) invalid(path, "tree text exceeds the size limit");
  }

  function copyProperty(record, key, path, depth) {
    const property = Object.getOwnPropertyDescriptor(record, key);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) invalid(path, "expected a JSON value");
    return copy(property.value, path, depth + 1);
  }

  function copy(value, path, depth) {
    if (++values > MAX_VALUES || depth > MAX_DEPTH) invalid(path, "tree exceeds the size or depth limit");
    if (isPrimitive(value)) {
      if (typeof value === "string") addText(value, path);
      return value === 0 ? 0 : value;
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_VALUES || Reflect.ownKeys(value).length !== value.length + 1) {
        invalid(path, "expected a bounded JSON array");
      }
      return Object.freeze(Array.from({ length: value.length }, (_, index) => (
        copyProperty(value, index, `${path}[${index}]`, depth)
      )));
    }
    if (!isRecord(value)) invalid(path, "expected a JSON object or value");
    const entries = Reflect.ownKeys(value).map(key => {
      if (typeof key !== "string") invalid(path, "expected JSON field names");
      addText(key, path);
      return [key, copyProperty(value, key, `${path}.${key}`, depth)];
    });
    return Object.freeze(Object.fromEntries(entries));
  }

  return copy(source, "tree", 0);
}

function checkFields(value, path, ...allowed) {
  if (!isRecord(value)) invalid(path, "expected an object");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(path, `unknown field ${key}`);
  }
}

function checkString(value, path, max = 64) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    invalid(path, `expected a nonempty string of at most ${max} characters`);
  }
}

function checkList(value, path) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_CHILDREN) {
    invalid(path, `expected 1 to ${MAX_CHILDREN} entries`);
  }
}

function validateCondition(condition, path) {
  if (!isRecord(condition)) invalid(path, "expected a guard condition");
  if (Object.hasOwn(condition, "event")) {
    checkFields(condition, path, "event");
    checkString(condition.event, `${path}.event`);
  } else if (Object.hasOwn(condition, "fact")) {
    checkString(condition.fact, `${path}.fact`);
    const comparisons = ["equals", "gte", "lt"].filter(key => Object.hasOwn(condition, key));
    if (comparisons.length !== 1) invalid(path, "expected exactly one of equals, gte, or lt");
    const [comparison] = comparisons;
    checkFields(condition, path, "fact", comparison);
    if (comparison === "equals" ? !isPrimitive(condition.equals) : !Number.isFinite(condition[comparison])) {
      invalid(`${path}.${comparison}`, comparison === "equals" ? "expected a JSON primitive" : "expected a finite number");
    }
  } else if (Object.hasOwn(condition, "not")) {
    checkFields(condition, path, "not");
    validateCondition(condition.not, `${path}.not`);
  } else if (Object.hasOwn(condition, "all") || Object.hasOwn(condition, "any")) {
    const key = Object.hasOwn(condition, "all") ? "all" : "any";
    checkFields(condition, path, key);
    checkList(condition[key], `${path}.${key}`);
    condition[key].forEach((child, index) => validateCondition(child, `${path}.${key}[${index}]`));
  } else {
    invalid(path, "expected event, fact, not, all, or any");
  }
}

function compileBehaviorTree(source) {
  const graph = copyTreeData(source);
  checkFields(graph, "tree", "version", "root", "subtrees");
  if (Number.isInteger(graph.version) && graph.version > 2) invalid("tree.version", t("pack.behavior.update_required"));
  if (graph.version !== 1 && graph.version !== 2) invalid("tree.version", "expected version 1 or 2");
  if (graph.root?.type !== "priority") invalid("tree.root", "expected a priority node");
  const subtrees = Object.hasOwn(graph, "subtrees") ? graph.subtrees : {};
  if (!isRecord(subtrees)) invalid("tree.subtrees", "expected named subtrees");

  let count = 0;
  const ids = new Set();

  function validateNode(node, path, rootChild = false) {
    if (!isRecord(node)) invalid(path, "expected a node");
    if (++count > MAX_NODES) invalid(path, `expected at most ${MAX_NODES} nodes`);
    if (Object.hasOwn(node, "id")) {
      checkString(node.id, `${path}.id`);
      if (ids.has(node.id)) invalid(`${path}.id`, "duplicate node id");
      ids.add(node.id);
    }
    if (Object.hasOwn(node, "label")) checkString(node.label, `${path}.label`, 256);
    const common = ["type", "id", "label"];

    switch (node.type) {
      case "priority":
      case "fallback":
      case "sequence":
        checkFields(node, path, ...common, "children");
        checkList(node.children, `${path}.children`);
        node.children.forEach((child, index) => validateNode(child, `${path}.children[${index}]`, node === graph.root));
        break;
      case "guard":
      case "repeat":
        checkFields(node, path, ...common, "when", "child", ...(rootChild && node.type === "guard" ? ["restart"] : []));
        if (Object.hasOwn(node, "restart") && typeof node.restart !== "boolean") {
          invalid(`${path}.restart`, "expected a boolean");
        }
        validateCondition(node.when, `${path}.when`);
        validateNode(node.child, `${path}.child`);
        break;
      case "weighted": {
        checkFields(node, path, ...common, "choices");
        checkList(node.choices, `${path}.choices`);
        let total = 0;
        node.choices.forEach((choice, index) => {
          const choicePath = `${path}.choices[${index}]`;
          checkFields(choice, choicePath, "weight", "when", "node");
          if (!Number.isFinite(choice.weight) || choice.weight <= 0) {
            invalid(`${choicePath}.weight`, "expected a finite positive weight");
          }
          total += choice.weight;
          if (Object.hasOwn(choice, "when")) validateCondition(choice.when, `${choicePath}.when`);
          validateNode(choice.node, `${choicePath}.node`);
        });
        if (!Number.isFinite(total)) invalid(`${path}.choices`, "expected a finite total weight");
        break;
      }
      case "action":
        checkFields(node, path, ...common, "name", "args");
        checkString(node.name, `${path}.name`);
        if (graph.version === 2 && !treeActionNames.has(node.name)) invalid(`${path}.name`, "unknown action");
        if (graph.version === 2 && node.name === "runScript") {
          checkFields(node.args, `${path}.args`, "bucket");
          if (!ALL_BUCKETS.includes(node.args.bucket)) invalid(`${path}.args.bucket`, "unknown script bucket");
        }
        break;
      case "subtree":
        checkFields(node, path, ...common, "name");
        checkString(node.name, `${path}.name`);
        if (!Object.hasOwn(subtrees, node.name)) invalid(`${path}.name`, "unknown subtree");
        break;
      default:
        invalid(path, "unknown node type");
    }
  }

  validateNode(graph.root, "tree.root");
  graph.root.children.forEach((child, index) => {
    if (child.type !== "guard") invalid(`tree.root.children[${index}]`, "expected a guard at the root");
  });
  for (const [name, node] of Object.entries(subtrees)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name)) invalid("tree.subtrees", "invalid subtree name");
    validateNode(node, `tree.subtrees.${name}`);
  }
  const checking = new Set(), measures = new Map();
  function measure(node) {
    if (checking.has(node)) invalid("tree.subtrees", "cyclic subtree reference");
    if (measures.has(node)) return measures.get(node);
    checking.add(node);
    const children = node.type === "subtree" ? [subtrees[node.name]]
      : node.children || node.choices?.map(choice => choice.node) || (node.child ? [node.child] : []);
    let size = 1, depth = 1;
    for (const child of children) {
      const expanded = measure(child);
      size += expanded.size;
      depth = Math.max(depth, expanded.depth + 1);
    }
    if (size > MAX_EXPANDED_NODES || depth > MAX_DEPTH) invalid("tree", "expanded tree exceeds size or depth limit");
    checking.delete(node);
    const value = { size, depth };
    measures.set(node, value);
    return value;
  }
  measure(graph.root);
  for (const node of Object.values(subtrees)) measure(node);
  return graph;
}

function matches(condition, event, facts) {
  if (Object.hasOwn(condition, "event")) return condition.event === event.type;
  if (Object.hasOwn(condition, "fact")) {
    if (!Object.hasOwn(facts, condition.fact)) return false;
    const value = facts[condition.fact];
    if (Object.hasOwn(condition, "equals")) return value === condition.equals;
    if (!Number.isFinite(value)) return false;
    return Object.hasOwn(condition, "gte") ? value >= condition.gte : value < condition.lt;
  }
  if (condition.not) return !matches(condition.not, event, facts);
  if (condition.all) return condition.all.every(child => matches(child, event, facts));
  return condition.any.some(child => matches(child, event, facts));
}

// Keep synchronous passes synchronous. Resume at the next child only when an
// action returns a promise, and check cancellation before each continuation.
function runInOrder(children, stop, visit, signal, start = 0) {
  for (let index = start; index < children.length; index++) {
    if (signal.aborted) return false;
    const result = visit(children[index], index);
    if (typeof result !== "boolean") {
      return result.then(value => {
        if (signal.aborted) return false;
        if (value === stop) return value;
        return runInOrder(children, stop, visit, signal, index + 1);
      });
    }
    if (result === stop) return result;
  }
  return !stop;
}

/** Run a compiled tree. Host actions that outlive cancellation must honor signal. */
function createBehaviorRunner(graph, { actions = {}, facts = () => ({}), random = Math.random, onError } = {}) {
  const branches = graph.root.children;
  const handlers = new Map(Object.entries(actions));
  let active = null;

  function report(error, event, action) {
    try {
      onError?.(error, { event, action });
    } catch {
      // An observer must not change which behavior runs.
    }
  }

  function runAction(node, context) {
    const run = active;
    run.node = node.name;
    const failed = error => {
      run.node = null;
      if (!context.signal.aborted) report(error, context.event, node.name);
      return false;
    };
    const completed = value => {
      run.node = null;
      if (context.signal.aborted) return false;
      if (typeof value === "boolean") return value;
      return failed(new TypeError(`Behavior action ${node.name} must return a boolean`));
    };

    try {
      const handler = handlers.get(node.name);
      if (typeof handler !== "function") return failed(new Error(`Unknown behavior action: ${node.name}`));
      const value = handler(Object.hasOwn(node, "args") ? node.args : EMPTY_ARGS, context);
      if (value && typeof value.then === "function") return Promise.resolve(value).then(completed, failed);
      return completed(value);
    } catch (error) {
      return failed(error);
    }
  }

  function betweenIterations(signal) {
    return new Promise(resolve => {
      function complete() {
        clearTimeout(timer);
        signal.removeEventListener("abort", complete);
        resolve();
      }
      const timer = setTimeout(complete, 50);
      signal.addEventListener("abort", complete, { once: true });
    });
  }

  async function repeatWhile(node, context) {
    while (!context.signal.aborted && matches(node.when, context.event, facts())) {
      if (!await runNode(node.child, context)) return false;
      if (context.signal.aborted) return false;
      // Yield even when a pack repeats a synchronous action.
      await betweenIterations(context.signal);
    }
    return !context.signal.aborted;
  }

  function runNode(node, context) {
    if (context.signal.aborted) return false;
    switch (node.type) {
      case "action":
        return runAction(node, context);
      case "guard":
        return matches(node.when, context.event, facts()) && runNode(node.child, context);
      case "repeat":
        return repeatWhile(node, context);
      case "subtree":
        return runNode(graph.subtrees[node.name], context);
      case "weighted": {
        let snapshot;
        const eligible = node.choices.filter(choice => !choice.when ||
          matches(choice.when, context.event, snapshot ??= facts()));
        if (!eligible.length) return false;
        const total = eligible.reduce((sum, choice) => sum + choice.weight, 0);
        const draw = random();
        if (!Number.isFinite(draw) || draw < 0 || draw >= 1) throw new RangeError("Expected a random draw in [0, 1)");
        const target = draw * total;
        let cumulative = 0;
        const choice = eligible.find(entry => {
          cumulative += entry.weight;
          return target < cumulative;
        }) ?? eligible.at(-1);
        return runNode(choice.node, context);
      }
      default:
        return runInOrder(node.children, node.type !== "sequence", child => runNode(child, context), context.signal);
    }
  }

  function finish(run, result) {
    if (active === run) active = null;
    run.resolve(result);
  }

  function cancel(run) {
    if (!run) return;
    finish(run, false);
    run.controller.abort();
  }

  function dispatch(input, { onStart } = {}) {
    if (!input || typeof input.type !== "string" || !input.type) return Promise.resolve(false);
    const event = Object.freeze({ ...input });
    let start;
    let previous;
    try {
      const snapshot = facts();
      previous = active;
      const limit = previous ? previous.index : branches.length;
      start = branches.findIndex((branch, index) =>
        (index < limit || (index === limit && branch.restart)) && matches(branch.when, event, snapshot));
    } catch (error) {
      report(error, event);
      return Promise.resolve(false);
    }
    if (start === -1) return Promise.resolve(false);

    const controller = new AbortController();
    const context = Object.freeze({ event, signal: controller.signal });
    const run = { controller, type: event.type, index: start, resolve: null, node: null };
    const completion = new Promise(resolve => { run.resolve = resolve; });

    // Install the new pass before abort handlers run, so reset() or a further
    // dispatch from an abort handler can still cancel this pass.
    active = run;
    cancel(previous);

    const failed = error => {
      if (!context.signal.aborted) report(error, event);
      finish(run, false);
    };

    try {
      onStart?.();
      const result = runInOrder(branches, true, (branch, index) => {
        if (index !== start && !matches(branch.when, event, facts())) return false;
        run.index = index;
        return runNode(branch.child, context);
      }, context.signal, start);
      if (typeof result === "boolean") finish(run, result);
      else result.then(value => finish(run, value), failed);
    } catch (error) {
      failed(error);
    }
    return completion;
  }

  return { dispatch, reset: () => cancel(active), isBusy: exceptEvent => Boolean(active && active.type !== exceptEvent),
    currentAction: () => active?.node ?? null, isActive: signal => active?.controller.signal === signal, cancelEvent(type) {
    if (active?.type === type) cancel(active);
  } };
}

module.exports = { compileBehaviorTree, createBehaviorRunner };
