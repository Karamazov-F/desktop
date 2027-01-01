"use strict";

const { Worker } = require("worker_threads");
const path = require("path");
const crypto = require("crypto");
const { validateRoleId } = require("./diary-source-async");

const WORKER_SCRIPT = path.join(__dirname, "diary-forget-worker.js");

class ForgetSourceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ForgetSourceError";
    this.code = code;
  }
}

function createAbortError() {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function validateUserData(userData) {
  if (typeof userData !== "string" || !path.isAbsolute(userData)) {
    throw new ForgetSourceError("INVALID_USER_DATA", "userData must be an absolute host directory");
  }
}

function validateQuery(query) {
  if (typeof query !== "string") {
    throw new ForgetSourceError("INVALID_QUERY", "query must be a string");
  }
  const q = query.trim();
  if (q.length < 1 || q.length > 200) {
    throw new ForgetSourceError("INVALID_QUERY", "query must be 1–200 characters after trim");
  }
  return q;
}

function validateKnownRefs(knownRefs) {
  if (knownRefs == null) return [];
  if (!Array.isArray(knownRefs)) {
    throw new ForgetSourceError("INVALID_KNOWN_REFS", "knownRefs must be an array");
  }
  if (knownRefs.length > 4096) {
    throw new ForgetSourceError("INVALID_KNOWN_REFS", "knownRefs exceeds 4096 entries");
  }
  const out = [];
  for (const raw of knownRefs) {
    if (typeof raw !== "string") {
      throw new ForgetSourceError("INVALID_KNOWN_REFS", "Each knownRef must be a string");
    }
    const ref = raw.trim();
    if (ref.length < 1 || ref.length > 256) {
      throw new ForgetSourceError("INVALID_KNOWN_REFS", "Each knownRef must be 1–256 characters");
    }
    if (/[\0-\x1f\x7f]/.test(ref)) {
      throw new ForgetSourceError("INVALID_KNOWN_REFS", "knownRef contains control characters");
    }
    out.push(ref);
  }
  return out;
}

function validateMaxRefs(maxRefs) {
  const n = maxRefs != null ? Number(maxRefs) : 4096;
  if (!Number.isFinite(n) || n < 1 || n > 4096) {
    throw new ForgetSourceError("INVALID_MAX_REFS", "maxRefs must be 1–4096");
  }
  return Math.floor(n);
}

function runLocateWorker(userData, roleId, locateOptions, options = {}) {
  validateUserData(userData);
  const packId = validateRoleId(roleId);
  const signal = options.signal;
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError());
  }

  const jobId = crypto.randomUUID();
  const timeoutMs = options.timeoutMs != null ? Number(options.timeoutMs) : 10000;

  return new Promise((resolve, reject) => {
    let settled = false;
    let worker = null;
    let timeoutHandle = null;
    let onAbort = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      void cleanup().then(() => fn(value), reject);
    };

    const cleanup = async () => {
      if (timeoutHandle != null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
      const w = worker;
      worker = null;
      if (w) {
        await w.terminate();
      }
    };

    onAbort = () => {
      finish(reject, createAbortError());
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        finish(reject, new ForgetSourceError("FORGET_SOURCE_TIMEOUT", "Forget source locate timed out"));
      }, timeoutMs);
    }

    try {
      worker = new Worker(WORKER_SCRIPT, {
        workerData: {
          jobId,
          userData,
          roleId: packId,
          locateOptions,
        },
      });
    } catch (err) {
      settled = true;
      void cleanup().then(() => reject(err), reject);
      return;
    }

    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") {
        finish(reject, new ForgetSourceError("FORGET_SOURCE_PROTOCOL", "Invalid worker message"));
        return;
      }
      if (msg.jobId !== jobId) {
        finish(
          reject,
          new ForgetSourceError("FORGET_SOURCE_PROTOCOL", `Worker jobId mismatch: expected ${jobId}`)
        );
        return;
      }
      if (msg.type === "error") {
        finish(reject, new ForgetSourceError(msg.code || "FORGET_SOURCE_ERROR", msg.message || "Worker error"));
        return;
      }
      if (msg.type !== "result") {
        finish(
          reject,
          new ForgetSourceError("FORGET_SOURCE_PROTOCOL", `Unknown worker message type: ${String(msg.type)}`)
        );
        return;
      }
      const payload = msg.payload;
      if (
        !payload ||
        typeof payload !== "object" ||
        !Array.isArray(payload.sourceRefs) ||
        !Array.isArray(payload.missingKnownRefs) ||
        typeof payload.sourceStamp !== "string" ||
        typeof payload.matchedUserTurnsCount !== "number" ||
        typeof payload.bytesTouched !== "number"
      ) {
        finish(reject, new ForgetSourceError("FORGET_SOURCE_PROTOCOL", "Invalid locate result payload"));
        return;
      }
      finish(resolve, payload);
    });

    worker.on("error", (err) => {
      finish(reject, err);
    });

    worker.on("exit", (code) => {
      if (settled) return;
      if (code === 0) {
        setImmediate(() => {
          if (settled) return;
          finish(reject, new ForgetSourceError("FORGET_SOURCE_PROTOCOL", "Worker exited without posting a result"));
        });
        return;
      }
      finish(reject, new ForgetSourceError("FORGET_SOURCE_ERROR", `Worker stopped with exit code ${code}`));
    });
  });
}

async function locateForgetSources(userData, roleId, options = {}) {
  const query = validateQuery(options.query);
  const knownRefs = validateKnownRefs(options.knownRefs);
  const maxRefs = validateMaxRefs(options.maxRefs);
  const locateOptions = {
    query,
    knownRefs,
    maxBytes: options.maxBytes,
    maxRefs,
  };
  return runLocateWorker(userData, roleId, locateOptions, {
    signal: options.signal,
    timeoutMs: options.timeoutMs != null ? options.timeoutMs : 10000,
  });
}

async function expandForgetSources(userData, roleId, knownRefs) {
  const refs = validateKnownRefs(knownRefs);
  const result = await runLocateWorker(userData, roleId, { knownRefs: refs });
  return { sourceRefs: [...new Set([...refs, ...result.sourceRefs])], sourceStamp: result.sourceStamp };
}

module.exports = {
  locateForgetSources,
  expandForgetSources,
  ForgetSourceError,
  WORKER_SCRIPT,
  validateQuery,
  validateKnownRefs,
};
