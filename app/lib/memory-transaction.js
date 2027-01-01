const fs = require("node:fs");
const path = require("node:path");
const durable = require("./durable-json");

function readBytes(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || durable.isWriteHeld(file)) throw new Error("Memory copy is not writable");
  return fs.readFileSync(file);
}

function sameBytes(left, right) {
  return left === null ? right === null : right !== null && left.equals(right);
}

function atomicTempNameTarget(name) {
  return /^(.+)\.\d+\.[0-9a-f]{8}\.tmp$/.exec(name)?.[1];
}

function atomicTempTarget(entry) {
  return entry.isFile() ? atomicTempNameTarget(entry.name) : undefined;
}

function atomicTemps(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => atomicTempTarget(entry) === base).map(entry => path.join(dir, entry.name));
}

function runMemoryTransaction(plan, commit = () => {}, hasGeneration = false) {
  const files = new Map();
  const writes = new Set();
  const validators = [];
  const effects = [];
  const directories = new Set();
  function snapshot(file) {
    file = path.resolve(file);
    const key = process.platform === "win32" ? file.toLowerCase() : file;
    if (!files.has(key)) {
      const before = readBytes(file);
      files.set(key, { file, before, after: before });
    }
    return files.get(key);
  }
  function write(file, value, options = {}) {
    const entry = snapshot(file);
    entry.after = value === null ? null : Buffer.from(value);
    entry.temp = options.temp;
    entry.afterPublish = options.afterPublish;
    writes.add(entry);
  }
  function writeCopy({ file, temp }, value) {
    if (value !== null) {
      let dir = path.dirname(file);
      while (!fs.existsSync(dir)) {
        directories.add(dir);
        dir = path.dirname(dir);
      }
      durable.writeAtomic(file, value);
    } else if (temp) {
      fs.rmSync(file, { force: true });
    } else {
      try { fs.unlinkSync(file); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  function guard(paths, apply) {
    const guarded = paths.map(snapshot);
    for (const entry of guarded) {
      let dir = path.dirname(entry.file);
      while (!fs.existsSync(dir)) {
        directories.add(dir);
        dir = path.dirname(dir);
      }
    }
    effects.push({ apply, restore() {
      const failures = [];
      for (const entry of guarded) {
        try {
          if (!sameBytes(entry.before, readBytes(entry.file))) writeCopy(entry, entry.before);
          if (!sameBytes(entry.before, readBytes(entry.file))) throw new Error("Memory rollback was not confirmed");
        } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "Guarded rollback failed");
    } });
  }
  const result = plan({
    read: file => snapshot(file).after,
    write,
    verify: check => validators.push(check),
    guard,
    trackDirectory: dir => {
      while (!fs.existsSync(dir)) {
        directories.add(dir);
        dir = path.dirname(dir);
      }
    },
    effect: (apply, restore) => effects.push({ apply, restore }),
  });
  for (const { file, before } of files.values()) {
    if (!sameBytes(before, readBytes(file))) throw new Error("Memory copy changed during planning");
  }
  const rollback = [];
  const rollbackDerived = [];
  let revertPublication;
  const temporaries = new Map();
  function trackTemporary(file, clean = () => fs.rmSync(file, { force: true })) {
    temporaries.set(file, clean);
    return () => temporaries.delete(file);
  }
  function applyWrite(entry, restorations = rollback) {
    if (sameBytes(entry.before, entry.after)) return;
    restorations.push(() => {
      if (!sameBytes(entry.before, readBytes(entry.file))) writeCopy(entry, entry.before);
      if (!sameBytes(entry.before, readBytes(entry.file))) throw new Error("Memory rollback was not confirmed");
    });
    writeCopy(entry, entry.after);
    if (!sameBytes(entry.after, readBytes(entry.file))) throw new Error("Memory write was not confirmed");
  }
  return durable.withAtomicTemporaryTracking(trackTemporary, () => {
    try {
      for (const entry of writes) {
        if (!hasGeneration || !entry.afterPublish) applyWrite(entry);
      }
      for (const check of validators) check();
      for (const { apply, restore } of effects) {
        rollback.push(restore);
        apply();
      }
      revertPublication = commit();
      if (hasGeneration) {
        for (const entry of writes) {
          if (entry.afterPublish) applyWrite(entry, rollbackDerived);
        }
      }
    } catch (error) {
      const failures = [];
      for (const restore of rollbackDerived.reverse()) {
        try { restore(); } catch (failure) { failures.push(failure); }
      }
      if (revertPublication && !failures.length) {
        try { revertPublication(); } catch (failure) { failures.push(failure); }
      }
      if (!revertPublication || !failures.length) {
        for (const restore of rollback.reverse()) {
          try { restore(); } catch (failure) { failures.push(failure); }
        }
        for (const dir of [...directories].sort((left, right) => right.length - left.length)) {
          try { if (fs.existsSync(dir)) fs.rmdirSync(dir); } catch (failure) { failures.push(failure); }
        }
      }
      for (const clean of temporaries.values()) {
        try { clean(); } catch (failure) { failures.push(failure); }
      }
      if (failures.length) throw new AggregateError([error, ...failures], "Memory transaction rollback failed");
      throw error;
    }
    return result;
  });
}

module.exports = { atomicTemps, atomicTempNameTarget, atomicTempTarget, runMemoryTransaction };
