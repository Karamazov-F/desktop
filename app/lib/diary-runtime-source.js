"use strict";
const { sourceVersionOf } = require("./diary-source");
const { chatSourceStamp } = require("./chat-sources");
const workerScan = require("./diary-source-async");

// Production async source checks. A private seal authorizes only the immediate
// synchronous write after a fresh Worker scan and renewed host identity check.
function createRuntimeSourceControl({ userData, storeFor, getWriterSnapshot,
  writerMatchesJob, gate, snapClock, scan = workerScan }) {
  const seals = new WeakMap();
  function stamp(roleId) {
    // Presentation receipts determine which chat rows are evidence. Missing is
    // an identity too: create/delete/replacement must revoke an older scan/seal.
    return chatSourceStamp(userData, roleId);
  }
  function worldCurrent(job, signal) {
    if (signal?.aborted) return false;
    const live = gate.captureSnapshot(), time = snapClock();
    if (job.activity_epoch != null && live.activityEpoch !== job.activity_epoch) return false;
    if (job.clock_epoch != null && time.clockEpoch !== job.clock_epoch) return false;
    if (job.expires_at && Date.now() > Date.parse(job.expires_at)) return false;
    if (job.global_lease_id != null) {
      const lease = gate.getLease?.();
      if (!lease || lease.id !== job.global_lease_id || gate.valid(lease) !== true) return false;
    }
    return true;
  }
  async function permitted(phase, job, options) {
    if (!worldCurrent(job, options.signal)) return false;
    if (typeof options.canCommit === "function" && await options.canCommit(phase) !== true) return false;
    return worldCurrent(job, options.signal);
  }
  function metadata(job, options, sourceVersion) {
    return getWriterSnapshot(job.writer_role_id || job.roleId, job.target_date, {
      writerPack: options.writerPack, timeZone: job.timezone, sourceVersion,
    });
  }
  async function verify(phase, job, options = {}) {
    try {
      if (!await permitted(phase, job, options)) return { ok: false, error: "canCommit", phase };
      const initial = metadata(job, options, job.source_version);
      if (initial.memoryEnabled !== true || !writerMatchesJob(job, initial)) return { ok: false, error: "writer-version", phase };
      const roleId = job.writer_role_id || job.roleId;
      const before = stamp(roleId);
      const day = await scan.collectDayMessagesAsync(userData, roleId, job.target_date, {
        timeZone: job.timezone, blockedRefs: storeFor(roleId).getBlockedSourceRefs(),
        strict: true, signal: options.signal, timeoutMs: 10_000,
      });
      if (!await permitted(phase, job, options)) return { ok: false, error: "canCommit", phase };
      if (stamp(roleId) !== before) return { ok: false, error: "source-changed", phase };
      const actualSource = day.source_version || sourceVersionOf(day.messages || []);
      const live = metadata(job, options, actualSource);
      if (live.memoryEnabled !== true || !writerMatchesJob(job, live)) return { ok: false, error: "writer-version", phase };
      const sourceSeal = Object.freeze({});
      seals.set(sourceSeal, { roleId, stamp: before, sourceVersion: actualSource });
      return { ok: true, phase, live, sourceSeal };
    } catch (error) {
      return { ok: false, error: error.name === "AbortError" ? "aborted" : error.code || "source-unverifiable", phase };
    }
  }
  function sealValid(seal, job, options = {}) {
    try {
      const record = seal && seals.get(seal);
      if (!record || record.roleId !== (job.writer_role_id || job.roleId) ||
          !worldCurrent(job, options.signal) || stamp(record.roleId) !== record.stamp) return false;
      const live = metadata(job, options, record.sourceVersion);
      return live.memoryEnabled === true && writerMatchesJob(job, live);
    } catch { return false; }
  }
  return { verify, sealValid, scan };
}
module.exports = { createRuntimeSourceControl };
