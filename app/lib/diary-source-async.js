"use strict";

const { Worker } = require("worker_threads");
const path = require("path");
const crypto = require("crypto");

const WORKER_SCRIPT = path.join(__dirname, "diary-source-worker.js");

const SCAN_OPTION_KEYS = new Set([
  "todayYmd",
  "timeZone",
  "firstEnableFrom",
  "archiveVersions",
  "blockedSourceRefs",
  "blockedRefs",
  "maxBytes",
  "strict",
]);

class SourceScanError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SourceScanError";
    this.code = code;
  }
}

function createAbortError() {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function validateRoleId(roleId) {
  if (typeof roleId !== "string") {
    throw new SourceScanError("INVALID_ROLE_ID", "roleId must be a non-empty string");
  }
  const id = roleId.trim();
  if (!id || id.length > 256) {
    throw new SourceScanError("INVALID_ROLE_ID", "roleId must be 1–256 characters");
  }
  if (/[\0-\x1f\x7f]/.test(id)) {
    throw new SourceScanError("INVALID_ROLE_ID", "roleId contains control characters");
  }
  if (/[/\\]/.test(id)) {
    throw new SourceScanError("INVALID_ROLE_ID", "roleId must not contain path separators");
  }
  if (id.includes("..")) {
    throw new SourceScanError("INVALID_ROLE_ID", "roleId must not contain ..");
  }
  return id;
}

function pickScanOptions(options) {
  const out = {};
  if (!options || typeof options !== "object") return out;
  for (const key of SCAN_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(options, key) && options[key] !== undefined) {
      out[key] = options[key];
    }
  }
  return out;
}

function rejectIncomplete(payload) {
  if (payload && payload.cancelled) {
    throw new SourceScanError("SOURCE_SCAN_INCOMPLETE", "Source scan did not read the full chat log");
  }
}

function runWorkerJob(op, userData, roleId, targetDate, options = {}) {
  if (typeof userData !== "string" || !path.isAbsolute(userData)) {
    throw new SourceScanError("INVALID_USER_DATA", "userData must be an absolute host directory");
  }
  const packId = validateRoleId(roleId);
  const signal = options.signal;
  if (signal && signal.aborted) {
    return Promise.reject(createAbortError());
  }

  const jobId = crypto.randomUUID();
  const scanOptions = pickScanOptions(options);
  const timeoutMs = options.timeoutMs != null ? Number(options.timeoutMs) : null;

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

    if (timeoutMs != null && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        finish(reject, new SourceScanError("SOURCE_SCAN_TIMEOUT", "Source scan timed out"));
      }, timeoutMs);
    }

    try {
      worker = new Worker(WORKER_SCRIPT, {
        workerData: {
          jobId,
          op,
          userData,
          roleId: packId,
          targetDate,
          scanOptions,
        },
      });
    } catch (err) {
      settled = true;
      void cleanup().then(() => reject(err), reject);
      return;
    }

    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") {
        finish(reject, new Error("Invalid worker message"));
        return;
      }
      if (msg.jobId !== jobId) {
        finish(reject, new Error(`Worker jobId mismatch: expected ${jobId}, got ${msg.jobId}`));
        return;
      }
      if (msg.type === "error") {
        finish(reject, new Error(msg.message || "Worker reported an error"));
        return;
      }
      if (msg.type !== "result") {
        finish(reject, new Error(`Unknown worker message type: ${String(msg.type)}`));
        return;
      }
      try {
        if (!msg.payload || typeof msg.payload !== "object" ||
            (op === "listPending" && !Array.isArray(msg.payload.dates)) ||
            (["collect", "chatterHistory"].includes(op) && !Array.isArray(msg.payload.messages))) {
          throw new SourceScanError("SOURCE_SCAN_PROTOCOL", "Invalid source scan result");
        }
        rejectIncomplete(msg.payload);
        finish(resolve, msg.payload);
      } catch (err) {
        finish(reject, err);
      }
    });

    worker.on("error", (err) => {
      finish(reject, err);
    });

    worker.on("exit", (code) => {
      if (settled) return;
      if (code === 0) {
        // Allow an in-flight postMessage to be delivered before treating exit as failure.
        setImmediate(() => {
          if (settled) return;
          finish(reject, new Error("Worker exited without posting a result"));
        });
        return;
      }
      finish(reject, new Error(`Worker stopped with unexpected exit code ${code}`));
    });
  });
}

async function listPendingUserDaysAsync(userData, roleId, options = {}) {
  const payload = await runWorkerJob("listPending", userData, roleId, undefined, options);
  return {
    dates: payload.dates,
    bytesTouched: payload.bytesTouched,
    cancelled: false,
  };
}

async function collectDayMessagesAsync(userData, roleId, targetDate, options = {}) {
  if (typeof targetDate !== "string" || !targetDate.trim()) {
    throw new SourceScanError("INVALID_TARGET_DATE", "targetDate must be a non-empty string");
  }
  const payload = await runWorkerJob("collect", userData, roleId, targetDate.trim(), options);
  return {
    messages: payload.messages,
    source_version: payload.source_version,
    bytesTouched: payload.bytesTouched,
    skipped: payload.skipped,
    cancelled: false,
  };
}

module.exports = {
  async readChatterHistoryAsync(userData, roleId, options) {
    const payload = await runWorkerJob("chatterHistory", userData, roleId, undefined, options);
    return payload.messages;
  },
  listPendingUserDaysAsync,
  collectDayMessagesAsync,
  SourceScanError,
  WORKER_SCRIPT,
  validateRoleId,
};
