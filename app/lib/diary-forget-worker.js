"use strict";

const fs = require("fs");
const { parentPort, workerData } = require("worker_threads");
const { chatLogPath, chatSourceStamp, conversationSource, isReply, createTurnResolver } = require("./chat-sources");
const { readStatusMap } = require("./chat-presentation");
const { streamChatRows } = require("./diary-source");

function postError(jobId, code, message) {
  parentPort.postMessage({
    type: "error",
    jobId: jobId || "unknown",
    code: code || "FORGET_SOURCE_ERROR",
    message: String(message),
  });
}

function forgetError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeQuery(query) {
  return String(query || "").trim().toLowerCase();
}

function userTextOf(row) {
  return String(row.text != null ? row.text : row.content != null ? row.content : "");
}

function userMatchesQuery(row, queryNorm) {
  if (!queryNorm) return false;
  if (String(row?.role || "") !== "user") return false;
  return userTextOf(row).trim().toLowerCase().includes(queryNorm);
}

function assertTurnBudget(selectedTurns, maxRefs) {
  if (selectedTurns.size > maxRefs) {
    throw forgetError("FORGET_SOURCE_MAX_REFS", "Matched turn count exceeds maxRefs");
  }
}

function assertRefBudget(count, maxRefs) {
  if (count > maxRefs) {
    throw forgetError("FORGET_SOURCE_MAX_REFS", "Collected source refs exceed maxRefs");
  }
}

function fileIdentityFromResult(result) {
  return {
    size: result.fileSize,
    mtimeMs: result.fileMtimeMs,
    contentSha256: result.contentSha256,
    dev: result.fileDev, ino: result.fileIno,
  };
}

function identitiesMatch(a, b) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.contentSha256 === b.contentSha256 && a.dev === b.dev && a.ino === b.ino;
}

function streamPass(filePath, roleId, statuses, maxBytes, includePending, handler) {
  const resolveTurn = createTurnResolver(roleId);
  return streamChatRows(
    filePath,
    (raw, index) => {
      const row = conversationSource(raw, index, roleId, statuses, includePending);
      if (!row || (row.role !== "user" && !isReply(row))) return;
      const refs = row.source_ref === row.message_id ? [row.message_id] : [row.message_id, row.source_ref];
      for (const ref of refs) {
        if (typeof ref !== "string" || !ref || ref.length > 256 || /[\0-\x1f\x7f]/.test(ref)) {
          throw forgetError("FORGET_SOURCE_FORMAT", "Invalid source identity in chat file");
        }
      }
      handler(row, refs, resolveTurn(row, index).id);
    },
    { strict: true, maxBytes, computeContentSha256: true }
  );
}

function locateForgetSourcesSync(userData, roleId, options) {
  const {
    query,
    knownRefs = [],
    maxBytes,
    maxRefs = 4096,
  } = options;

  const queryNorm = normalizeQuery(query);
  const knownSet = new Set(knownRefs);
  const filePath = chatLogPath(userData, roleId);
  const sourceStamp = chatSourceStamp(userData, roleId);
  const checkSourceStamp = () => {
    if (chatSourceStamp(userData, roleId) !== sourceStamp) {
      throw forgetError("FORGET_SOURCE_FILE_CHANGED", "Chat log or presentation receipts changed during source scan");
    }
  };

  if (!fs.existsSync(filePath)) {
    return {
      sourceRefs: [],
      matchedUserTurnsCount: 0,
      missingKnownRefs: [...knownRefs],
      bytesTouched: 0,
      sourceStamp,
    };
  }

  const selectedTurns = new Set();
  const foundKnown = new Set();
  const matchedUserTurns = new Set();
  let bytesTouched = 0;

  const statuses = readStatusMap(userData, roleId);
  const pass1 = streamPass(filePath, roleId, statuses, maxBytes, false, (row, refs, turnId) => {
    for (const ref of refs) {
      if (!knownSet.has(ref)) continue;
      foundKnown.add(ref);
      selectedTurns.add(turnId);
      assertTurnBudget(selectedTurns, maxRefs);
    }
    if (userMatchesQuery(row, queryNorm)) {
      matchedUserTurns.add(turnId);
      selectedTurns.add(turnId);
      assertTurnBudget(selectedTurns, maxRefs);
    }
  });
  bytesTouched += pass1.bytesRead || 0;
  const id1 = fileIdentityFromResult(pass1);
  checkSourceStamp();

  if (selectedTurns.size === 0) {
    const missingKnownRefs = knownRefs.filter((ref) => !foundKnown.has(ref));
    return {
      sourceRefs: [],
      matchedUserTurnsCount: matchedUserTurns.size,
      missingKnownRefs,
      bytesTouched,
      sourceStamp,
    };
  }

  if (
    process.env.PET_DEV_HOOKS === "1" &&
    typeof options._testAfterPass1 === "function"
  ) {
    options._testAfterPass1(filePath);
  }

  const sourceRefs = [];
  const seenRefs = new Set();
  // Reserve pending reply IDs only after an eligible source selected the turn.
  const pass2 = streamPass(filePath, roleId, statuses, maxBytes, true, (_row, refs, turnId) => {
    if (!selectedTurns.has(turnId)) return;
    for (const ref of refs) {
      if (seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      sourceRefs.push(ref);
      assertRefBudget(sourceRefs.length, maxRefs);
    }
  });
  bytesTouched += pass2.bytesRead || 0;
  const id2 = fileIdentityFromResult(pass2);

  if (!identitiesMatch(id1, id2)) {
    throw forgetError("FORGET_SOURCE_FILE_CHANGED", "Chat log changed between locate passes");
  }
  checkSourceStamp();

  const missingKnownRefs = knownRefs.filter((ref) => !foundKnown.has(ref));
  return {
    sourceRefs,
    matchedUserTurnsCount: matchedUserTurns.size,
    missingKnownRefs,
    bytesTouched,
    sourceStamp,
  };
}

if (!parentPort) {
  module.exports = { locateForgetSourcesSync };
} else try {
  const data = workerData;
  if (!data || typeof data !== "object") {
    postError("unknown", "FORGET_SOURCE_PROTOCOL", "Missing workerData");
    process.exit(1);
  }

  const { jobId, userData, roleId, locateOptions } = data;
  if (typeof jobId !== "string" || !jobId) {
    postError("unknown", "FORGET_SOURCE_PROTOCOL", "Missing jobId");
    process.exit(1);
  }

  const payload = locateForgetSourcesSync(userData, roleId, locateOptions || {});
  parentPort.postMessage({ type: "result", jobId, payload });
} catch (err) {
  postError(workerData?.jobId, err && err.code ? err.code : "FORGET_SOURCE_ERROR", err?.message || String(err));
  process.exit(1);
}
