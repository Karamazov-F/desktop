"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { dataLayout, PORTABLE_LAYOUT_VERSIONED } = require("./data-layout");
const { EXE } = require("./portable-component-layout");
const { writeAtomic } = require("./durable-json");
const { parseState, isStateShape, applyTransition, newViolations, MAX_STATE_BYTES } = require("./portable-state");

// All handles share the write queue. A rejected update must release its place.
let tail = Promise.resolve();

function readStateFile(file) {
  const bytes = Buffer.allocUnsafe(MAX_STATE_BYTES + 1);
  const descriptor = fs.openSync(file, "r");
  let length = 0;
  try {
    while (length < bytes.length) {
      const count = fs.readSync(descriptor, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return length <= MAX_STATE_BYTES ? bytes.subarray(0, length) : null;
}

function scanTree(root) {
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith("app-"))
    .map(({ name }) => {
      const dir = path.join(root, name);
      return {
        name,
        exe: fs.statSync(path.join(dir, EXE), { throwIfNoEntry: false })?.isFile() ?? false,
        complete: fs.statSync(path.join(dir, ".complete"), { throwIfNoEntry: false })?.isFile() ?? false,
      };
    });
}

function createPortableStateStore({ exePath }) {
  const layout = dataLayout({
    portable: true,
    portableLayout: PORTABLE_LAYOUT_VERSIONED,
    exePath: path.resolve(exePath),
  });
  if (layout.error) throw layout.error;
  const root = path.dirname(layout.root);
  const file = path.join(root, ".update", "state.json");

  function readSnapshot() {
    const bytes = readStateFile(file);
    const state = parseState(bytes?.toString("utf8"));
    if (state === null) {
      throw Object.assign(new Error("Invalid portable update state"), { code: "INVALID_PORTABLE_STATE" });
    }
    return { state, bytes };
  }
  const read = () => readSnapshot().state;

  // P3/P6 can finish filesystem work in a prepare callback and return the event.
  // Give the caller a copy so validation can still compare with the on-disk state.
  function update(eventOrPrepare) {
    const result = tail.then(async () => {
      const { state: pre, bytes } = readSnapshot();
      const event = typeof eventOrPrepare === "function"
        ? await eventOrPrepare(structuredClone(pre))
        : eventOrPrepare;
      if (event === null) return pre;
      const tree = scanTree(root);
      const post = applyTransition(pre, event, tree);
      const violations = newViolations(pre, post, event.row, tree);
      if (violations.length) {
        throw Object.assign(new Error("Portable state update introduces new violations"), {
          code: "PORTABLE_STATE_VIOLATIONS",
          violations,
        });
      }
      if (post !== pre) {
        const text = JSON.stringify(post);
        if (!isStateShape(post) || Buffer.byteLength(text) > MAX_STATE_BYTES) {
          throw Object.assign(new Error("Portable state update violates format limits"), { code: "PORTABLE_STATE_VIOLATIONS" });
        }
        if (pre.updateSources === undefined && post.updateSources !== undefined) {
          const backup = path.join(path.dirname(file), "state.before-update-sources.json");
          const existing = fs.lstatSync(backup, { throwIfNoEntry: false });
          if (existing && !existing.isFile()) throw new Error("Invalid portable update state backup path");
          if (!existing) writeAtomic(backup, bytes);
        }
        writeAtomic(file, text);
      }
      return post;
    });
    tail = result.catch(() => {});
    return result;
  }

  return { read, update };
}

module.exports = { createPortableStateStore };
