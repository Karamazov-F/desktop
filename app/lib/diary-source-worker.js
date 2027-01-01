"use strict";

const { parentPort, workerData } = require("worker_threads");
const { listPendingUserDays, collectDayMessages } = require("./diary-source");

function postError(jobId, message) {
  parentPort.postMessage({ type: "error", jobId: jobId || "unknown", message: String(message) });
}

function blockedFromScanOptions(scanOptions) {
  const o = scanOptions || {};
  if (o.blockedRefs != null) return o.blockedRefs;
  if (o.blockedSourceRefs != null) return o.blockedSourceRefs;
  return undefined;
}

try {
  const data = workerData;
  if (!data || typeof data !== "object") {
    postError("unknown", "Missing workerData");
    process.exit(1);
  }

  const { jobId, op, userData, roleId, targetDate, scanOptions } = data;
  if (typeof jobId !== "string" || !jobId) {
    postError("unknown", "Missing jobId");
    process.exit(1);
  }
  if (typeof op !== "string" || !op) {
    postError(jobId, "Missing operation");
    process.exit(1);
  }

  const blockedRefs = blockedFromScanOptions(scanOptions);
  const baseOpts = {
    todayYmd: scanOptions?.todayYmd,
    timeZone: scanOptions?.timeZone,
    firstEnableFrom: scanOptions?.firstEnableFrom,
    archiveVersions: scanOptions?.archiveVersions,
    maxBytes: scanOptions?.maxBytes,
    blockedRefs,
    strict: scanOptions?.strict === true,
  };

  if (op === "listPending") {
    const r = listPendingUserDays(userData, roleId, baseOpts);
    parentPort.postMessage({
      type: "result",
      jobId,
      payload: {
        dates: r.dates,
        bytesTouched: r.bytesTouched,
        cancelled: Boolean(r.cancelled),
      },
    });
  } else if (op === "collect") {
    if (typeof targetDate !== "string" || !targetDate.trim()) {
      postError(jobId, "Missing targetDate for collect");
      process.exit(1);
    }
    const r = collectDayMessages(userData, roleId, targetDate, {
      timeZone: baseOpts.timeZone,
      maxBytes: baseOpts.maxBytes,
      blockedRefs,
      strict: baseOpts.strict,
    });
    parentPort.postMessage({
      type: "result",
      jobId,
      payload: {
        messages: r.messages,
        source_version: r.source_version,
        bytesTouched: r.bytesTouched,
        skipped: r.skipped,
        cancelled: Boolean(r.cancelled),
      },
    });
  } else if (op === "chatterHistory") {
    const { readArchivedChatterHistory } = require("./chatter");
    parentPort.postMessage({ type: "result", jobId, payload: { messages: readArchivedChatterHistory(userData, roleId) } });
  } else {
    postError(jobId, `Unknown operation: ${op}`);
    process.exit(1);
  }
} catch (err) {
  postError(workerData?.jobId, err && err.message ? err.message : String(err));
  process.exit(1);
}
