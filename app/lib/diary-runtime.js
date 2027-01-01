/**
 * Main-process facade wiring clock, gate, stores, budget, reader sessions.
 */
"use strict";

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { createClockService } = require("./clock-service");
const { createAutonomyGate } = require("./autonomy-gate");
const { createDiaryStore } = require("./diary-store");
const { createAutonomyBudget } = require("./autonomy-budget");
const { createDiaryReaderSession } = require("./diary-reader");
const { createOpenCapRegistry } = require("./diary-open-cap");
const {
  annotateMessages,
  sourceVersionOf,
  pendingArchiveDates,
  listPendingUserDays,
  collectDayMessages,
  filterMessagesExcludingBlocked,
  normalizeBlockedRefs,
} = require("./diary-source");
const { runDiaryJob, validateCandidate, projectWriterCard } = require("./diary-compose");
const { ensureDir } = require("./paths");
const { loadMemory, userProfileFacts } = require("./memory");
const { createRuntimeSourceControl } = require("./diary-runtime-source");

function createDiaryRuntime(userData, opts = {}) {
  const failureRetryMs = Number.isFinite(opts.failureRetryMs) && opts.failureRetryMs > 0 ? opts.failureRetryMs : 30 * 60_000;
  const clock = opts.clock || createClockService(opts.clockOpts || {});
  const gate =
    opts.gate ||
    createAutonomyGate({
      ...(opts.gateOpts || {}),
      clock: (opts.gateOpts && opts.gateOpts.clock) || clock,
    });
  const budget = opts.budget || createAutonomyBudget(userData);
  const openCaps = opts.openCaps || createOpenCapRegistry();
  /** roleId -> store */
  const stores = new Map();
  /** windowId -> reader session */
  const readers = new Map();
  let windowEpoch = 1;
  /** authorized excerpt entry ids for current turn */
  const excerptAuth = new Map();
  /** lifeStream is tracked on the runtime (gate has no lifeStream API). */
  let lifeStream = false;

  const loadWriterPack =
    typeof opts.loadWriterPack === "function" ? opts.loadWriterPack : null;
  const roleExists =
    typeof opts.roleExists === "function"
      ? opts.roleExists
      : (roleId) => {
          if (!loadWriterPack) return true; // unknown registry: do not invent absence
          try {
            return Boolean(loadWriterPack(roleId));
          } catch {
            return false;
          }
        };
  const injectedGetWriterSnapshot =
    typeof opts.getWriterSnapshot === "function" ? opts.getWriterSnapshot : null;
  const loadSettings =
    typeof opts.loadSettings === "function" ? opts.loadSettings : () => ({});
  const sourceControl = createRuntimeSourceControl({ userData, storeFor, getWriterSnapshot,
    writerMatchesJob, gate, snapClock, scan: opts.sourceScan });

  function shortCardVersion(writerPack, settings) {
    if (!writerPack) return null;
    try {
      const { cardBlock, name } = projectWriterCard(writerPack, settings || {});
      const ver = writerPack.version != null ? String(writerPack.version) : "";
      const id = writerPack.id != null ? String(writerPack.id) : "";
      return crypto
        .createHash("sha256")
        .update([id, ver, name || "", cardBlock || ""].join("\0"), "utf8")
        .digest("hex")
        .slice(0, 24);
    } catch {
      return null;
    }
  }

  /**
   * Immutable writer (B) projection. Re-read from host pack registry + role store +
   * target-day source — never compare an object to itself.
   */
  function getWriterSnapshot(roleId, targetDate, extra = {}) {
    if (injectedGetWriterSnapshot) {
      return injectedGetWriterSnapshot(roleId, targetDate, extra);
    }
    const id = String(roleId || "");
    if (!id) return { ok: false, error: "no-role" };
    if (!roleExists(id)) return { ok: false, error: "role-missing" };
    let pack = null;
    if (loadWriterPack) {
      try {
        pack = loadWriterPack(id);
      } catch (err) {
        return { ok: false, error: "pack-load-failed", detail: String(err && err.message ? err.message : err) };
      }
    } else if (extra.writerPack) {
      // Unit tests / callers that already resolved the pack (still hash it live — no self-compare of a frozen string alone).
      pack = extra.writerPack;
    } else {
      return { ok: false, error: "no-writer-loader" };
    }
    if (!pack) return { ok: false, error: "pack-missing" };
    // Production live re-read MUST use current host loadSettings().
    // Captured extra.settings are for original request/compare only — never for live memoryEnabled.
    let settings;
    try {
      settings = loadSettings();
    } catch (err) {
      return {
        ok: false,
        error: "settings-load-failed",
        detail: String(err && err.message ? err.message : err),
      };
    }
    if (settings == null || typeof settings !== "object" || Array.isArray(settings)) {
      return { ok: false, error: "settings-unverifiable" };
    }
    const cardVersion = shortCardVersion(pack, settings);
    if (!cardVersion) return { ok: false, error: "card-unverifiable" };
    const store = storeFor(id);
    if (store.getState().readBlocked) return { ok: false, error: "diary-read-blocked" };
    const roleGeneration =
      typeof store.getIssuedGeneration === "function"
        ? store.getIssuedGeneration()
        : null;
    const memoryRev =
      typeof store.getMemoryRev === "function" ? store.getMemoryRev() : null;
    const issuedId =
      typeof store.getIssuedId === "function" ? store.getIssuedId() : null;
    if (roleGeneration == null || memoryRev == null || issuedId == null) {
      return { ok: false, error: "identity-unverifiable" };
    }
    let sourceVersion = extra.sourceVersion != null ? extra.sourceVersion : null;
    if (sourceVersion == null && targetDate) {
      try {
        const day = collectDayMessages(userData, id, targetDate, {
          timeZone: (extra.timeZone || snapClock().timeZone),
        });
        sourceVersion = day && day.source_version ? day.source_version : sourceVersionOf(day && day.messages ? day.messages : []);
      } catch (err) {
        return { ok: false, error: "source-unverifiable", detail: String(err && err.message ? err.message : err) };
      }
    }
    if (sourceVersion == null || sourceVersion === "") {
      return { ok: false, error: "source-unverifiable" };
    }
    return {
      ok: true,
      roleId: id,
      cardVersion,
      roleGeneration,
      memoryRev,
      issuedId,
      memoryEnabled: settings.memoryEnabled === true,
      sourceVersion: String(sourceVersion),
      target_date: targetDate || null,
    };
  }

  function writerMatchesJob(job, live) {
    if (!job || !live || !live.ok) return false;
    if (String(live.roleId) !== String(job.writer_role_id || job.roleId)) return false;
    if (live.cardVersion !== job.card_version) return false;
    if (live.roleGeneration !== job.role_generation) return false;
    if (live.memoryRev !== job.memory_epoch) return false;
    const jobIssued = job.issued_id != null ? job.issued_id : job.writer_issued_id;
    if (jobIssued == null || live.issuedId !== jobIssued) return false;
    if (String(live.sourceVersion) !== String(job.source_version)) return false;
    if (job.memory_enabled != null && live.memoryEnabled !== job.memory_enabled) return false;
    return true;
  }

  /** Global (A) lease/signal + writer (B) version — both required. */
  function verifyBothSnapshots(phase, job, commitOpts = {}) {
    if (commitOpts.signal && commitOpts.signal.aborted) {
      return { ok: false, error: "aborted", phase };
    }
    if (typeof commitOpts.canCommit === "function" && commitOpts.canCommit(phase) !== true) {
      return { ok: false, error: "canCommit", phase };
    }
    const live = getWriterSnapshot(job.writer_role_id || job.roleId, job.target_date, {
      // Default getWriterSnapshot ignores extra.settings and re-reads host loadSettings().
      // Injected test stubs may still read commitOpts.settings from extra.
      settings: commitOpts.settings,
      timeZone: job.timezone,
      sourceVersion: null, // force re-read from host source
      writerPack: commitOpts.writerPack || null,
    });
    if (!live.ok) return { ok: false, error: live.error || "writer-unverifiable", phase };
    if (live.memoryEnabled !== true) return { ok: false, error: "memory-off", phase };
    if (!writerMatchesJob(job, live)) {
      return { ok: false, error: "writer-version", phase, live };
    }
    return { ok: true, live, phase };
  }

  function storeFor(roleId) {
    const id = String(roleId || "");
    if (!stores.has(id)) stores.set(id, createDiaryStore(userData, id));
    return stores.get(id);
  }

  /** Map clock.now() into the ymd / timeZone shape diary helpers still expect. */
  function snapClock() {
    const n = clock.now();
    return {
      utcMs: n.utcMs,
      utcIso: n.utcIso,
      timeZone: n.timezone,
      ymd: n.localDate,
      weekday: n.weekday,
      monoMs: n.monoMs,
      clockEpoch: n.clockEpoch,
    };
  }

  function applySettings(settings) {
    lifeStream = settings?.lifeStream === true;
    gate.setEnabled(settings?.modelAutonomy === true);
    const snap = gate.captureSnapshot();
    return {
      enabled: gate.isEnabled(),
      lifeStream,
      ...snap,
    };
  }

  function pendingDiaryJobs(roleId, messages, timeZone) {
    const snap = snapClock();
    const store = storeFor(roleId);
    const blocked = typeof store.getBlockedSourceRefs === "function" ? store.getBlockedSourceRefs() : [];
    const annotated = filterMessagesExcludingBlocked(
      annotateMessages(messages, {
        packId: roleId,
        timeZone: timeZone || snap.timeZone,
        todayYmd: snap.ymd,
      }),
      blocked
    );
    const dates = pendingArchiveDates(annotated, snap.ymd);
    const jobs = [];
    for (const d of dates) {
      const dayMsgs = annotated.filter((m) => m.event_date === d);
      // Days whose only user sources are blocked already dropped by filter.
      if (!dayMsgs.some((m) => m.role === "user")) continue;
      const sv = sourceVersionOf(dayMsgs);
      if (!store.hasArchive(d, sv)) {
        jobs.push({
          roleId,
          target_date: d,
          source_version: sv,
          messages: dayMsgs,
          blocked_source_refs: blocked,
        });
      }
    }
    return jobs;
  }

  function submitValidatedEntry(roleId, candidate, job, opts = {}) {
    if (typeof opts.canCommit === "function" && opts.canCommit("submit") !== true) {
      return { ok: false, error: "can-commit-false" };
    }
    if (opts.signal?.aborted) return { ok: false, error: "aborted" };

    const validRefs = new Set(
      (job.source_messages || []).map((m) => m.source_ref || m.message_id).filter(Boolean)
    );
    const checked = validateCandidate(candidate, job, validRefs);
    if (!checked.ok) return { ok: false, error: checked.error, ref: checked.ref };
    candidate = checked.candidate;

    // Identity / lease checks
    if (job.writer_role_id && job.writer_role_id !== roleId && job.roleId && job.roleId !== roleId) {
      return { ok: false, error: "writer-mismatch" };
    }
    if (job.card_version != null && opts.cardVersion != null && job.card_version !== opts.cardVersion) {
      return { ok: false, error: "card-version" };
    }
    if (job.role_generation != null && opts.roleGeneration != null &&
        job.role_generation !== opts.roleGeneration) {
      return { ok: false, error: "role-generation" };
    }
    // Writer B memory/generation come from role store — never A gate self-compare.
    if (job.memory_epoch != null || job.role_generation != null || job.card_version != null) {
      const live = getWriterSnapshot(roleId, job.target_date, {
        timeZone: job.timezone,
        writerPack: opts.writerPack || null,
        sourceVersion: job.source_version,
      });
      if (!live.ok || !writerMatchesJob({ ...job, writer_role_id: roleId }, live)) {
        return { ok: false, error: "writer-version" };
      }
    }
    if (job.activity_epoch != null) {
      const act = gate.captureSnapshot().activityEpoch;
      if (act != null && job.activity_epoch !== act) return { ok: false, error: "activity-epoch" };
    }
    if (job.clock_epoch != null) {
      const ce = snapClock().clockEpoch;
      if (ce != null && job.clock_epoch !== ce) return { ok: false, error: "clock-epoch" };
    }
    if (job.expires_at && Date.now() > Date.parse(job.expires_at)) {
      return { ok: false, error: "ttl-expired" };
    }

    const store = storeFor(roleId);
    if (candidate.status === "no_entry") {
      return store.markArchiveOnly(job.target_date, job.source_version, {
        written_at: snapClock().utcIso,
      });
    }
    return store.appendEntry({
      event_date: candidate.target_date,
      source_version: candidate.source_version,
      title: candidate.title,
      paragraphs: candidate.paragraphs,
      recall_terms: candidate.recall_terms || [],
      source_refs: [...new Set(candidate.paragraphs.flatMap((p) => p.source_refs))],
      timezone: snapClock().timeZone,
    });
  }

  function saveJobCheckpoint(roleId, job, checkpoint) {
    const store = storeFor(roleId);
    if (typeof store.saveCheckpoint === "function") {
      return store.saveCheckpoint(job.target_date, job.source_version, checkpoint);
    }
    // Fallback: state.json via getState/append path if store exposes setCheckpoint
    if (typeof store.setCheckpoint === "function") {
      return store.setCheckpoint(job.job_id, checkpoint);
    }
    return { ok: true, deferred: true, checkpoint };
  }

  function archiveVersions(store) {
    return Object.fromEntries(Object.entries(store.getState().archived || {})
      .map(([date, archive]) => [date, archive?.source_version]));
  }

  /** Build a job for the earliest pending user day without opening any windows. */
  async function composePendingDay(roleId, writerPack, settings, opts = {}) {
    const snap = snapClock();
    const gateSnap = gate.captureSnapshot();
    let pack = writerPack;
    if (loadWriterPack) {
      try { pack = loadWriterPack(roleId); } catch { return { ok: false, error: "pack-load-failed" }; }
    }
    if (!pack) return { ok: false, error: "no-pack" };
    const initialWriter = getWriterSnapshot(roleId, null, { writerPack: pack, sourceVersion: "pending-metadata" });
    if (!initialWriter.ok || initialWriter.memoryEnabled !== true) return { ok: false, error: initialWriter.error || "memory-off" };
    if (opts.signal?.aborted) return { ok: false, error: "aborted" };
    if (typeof opts.canCommit === "function" && await opts.canCommit("before-source") !== true) {
      return { ok: false, error: "can-commit-false" };
    }
    const store = storeFor(roleId);
    const storeBlocked =
      typeof store.getBlockedSourceRefs === "function" ? store.getBlockedSourceRefs() : [];
    const blockedRefs = normalizeBlockedRefs(
      [...storeBlocked, ...(Array.isArray(opts.blocked_source_refs) ? opts.blocked_source_refs : [])]
    );
    let pending;
    try { pending = await sourceControl.scan.listPendingUserDaysAsync(userData, roleId, {
      todayYmd: snap.ymd,
      timeZone: snap.timeZone,
      firstEnableFrom: opts.firstEnableFrom,
      blockedRefs, archiveVersions: archiveVersions(store),
      strict: true, signal: opts.signal, timeoutMs: 10_000,
    }); } catch (error) { return { ok: false, error: error.name === "AbortError" ? "aborted" : error.code || "source-unverifiable" }; }
    if (!pending.dates.length) return { ok: false, error: "no-pending", bytesTouched: pending.bytesTouched };
    // The scan lists every closed day with user rows, archived or not. Picking
    // dates[0] blindly let one archived day block all later ones forever, so try
    // days without an archive record first and skip days already archived at
    // their current source_version. Each candidate costs one source scan; cap it.
    const archivedMap = (typeof store.getState === "function" && store.getState().archived) || {};
    const hasRecord = (d) => Object.prototype.hasOwnProperty.call(archivedMap, d);
    const candidates = [...pending.dates.filter(d => !hasRecord(d)), ...pending.dates.filter(hasRecord)];
    const maxScan = Number.isFinite(opts.maxScanDays) && opts.maxScanDays > 0 ? opts.maxScanDays : 3;
    let target = null;
    let day = null;
    let lastSkip = null;
    for (const candidate of candidates.slice(0, maxScan)) {
      let scanned;
      try { scanned = await sourceControl.scan.collectDayMessagesAsync(userData, roleId, candidate, {
        timeZone: snap.timeZone, blockedRefs, strict: true, signal: opts.signal, timeoutMs: 10_000 }); }
      catch (error) { return { ok: false, error: error.name === "AbortError" ? "aborted" : error.code || "source-unverifiable" }; }
      if (!scanned.messages.length) { lastSkip = { error: "empty-day", target_date: candidate }; continue; }
      if (store.hasArchive(candidate, scanned.source_version)) {
        lastSkip = { error: "already-archived", target_date: candidate };
        continue;
      }
      target = candidate;
      day = scanned;
      break;
    }
    if (!target) return { ok: false, ...(lastSkip || { error: "no-pending" }) };

    // A-world gate snapshot stays separate from B writer card/source.
    const globalSnap = {
      activityEpoch: gateSnap.activityEpoch,
      clockEpoch: snap.clockEpoch,
      leaseId: opts.jobSnapshot && opts.jobSnapshot.leaseId != null ? opts.jobSnapshot.leaseId : null,
      kind: opts.jobSnapshot && opts.jobSnapshot.kind ? opts.jobSnapshot.kind : null,
    };

    const writerSnap = getWriterSnapshot(roleId, target, {
      timeZone: snap.timeZone,
      sourceVersion: day.source_version,
      writerPack: pack,
    });
    if (!writerSnap.ok) {
      return { ok: false, error: writerSnap.error || "writer-unverifiable", bytesTouched: pending.bytesTouched };
    }
    if (["cardVersion", "roleGeneration", "memoryRev", "issuedId", "memoryEnabled"]
        .some(key => writerSnap[key] !== initialWriter[key]) || opts.signal?.aborted ||
        gate.captureSnapshot().activityEpoch !== gateSnap.activityEpoch || snapClock().clockEpoch !== snap.clockEpoch) {
      return { ok: false, error: "identity-changed-during-source" };
    }

    const storedCheckpoint = typeof store.loadCheckpoint === "function" ? store.loadCheckpoint(target, day.source_version) : null;
    const retryOwner = [writerSnap.issuedId, writerSnap.memoryRev, writerSnap.roleGeneration, writerSnap.cardVersion].join(":");
    if (storedCheckpoint?.retry_owner === retryOwner && Date.parse(storedCheckpoint.retry_after) > snap.utcMs) {
      return { ok: false, error: "retry-cooldown", target_date: target, retryAfter: storedCheckpoint.retry_after,
        source_version: day.source_version, httpCalls: 0, bytesTouched: pending.bytesTouched };
    }
    const loadedCheckpoint = opts.checkpoint || storedCheckpoint;

    const job = {
      job_id: opts.jobId || `job_${target}_${day.source_version.slice(0, 12)}`,
      roleId,
      writer_role_id: roleId,
      target_date: target,
      source_version: day.source_version,
      source_messages: day.messages,
      timezone: snap.timeZone,
      // Writer B identity (not A gate memory/roleGeneration)
      memory_epoch: writerSnap.memoryRev,
      memory_enabled: writerSnap.memoryEnabled,
      user_identity: writerSnap.memoryEnabled ? userProfileFacts(loadMemory(userData, roleId)) : {},
      card_version: writerSnap.cardVersion,
      role_generation: writerSnap.roleGeneration,
      issued_id: writerSnap.issuedId,
      // Global A lease world
      activity_epoch: globalSnap.activityEpoch,
      clock_epoch: globalSnap.clockEpoch,
      global_lease_id: globalSnap.leaseId,
      blocked_source_refs: blockedRefs,
      budget_day: snap.ymd,
      checkpoint: loadedCheckpoint || null,
      expires_at: opts.expires_at || null,
      writer_snapshot: { ...writerSnap },
      global_snapshot: { ...globalSnap },
    };

    const dualCanCommit = async (phase) => {
      const v = await sourceControl.verify(phase, job, {
        canCommit: opts.canCommit,
        signal: opts.signal,
        writerPack: pack,
      });
      return v.ok;
    };

    const result = await runDiaryJob({
      writerPack: pack,
      job,
      currentActiveSnapshot: { ...gateSnap, clockEpoch: snap.clockEpoch },
      settings,
      signal: opts.signal,
      canCommit: dualCanCommit,
      budget: opts.budget || budget,
      transport: opts.transport,
      skillPath: opts.skillPath,
      verifyLive: (phase) =>
        sourceControl.verify(phase, job, {
          canCommit: opts.canCommit,
          signal: opts.signal,
          writerPack: pack,
        }),
    });

    if (!result.ok) {
      // A failed paid attempt waits before retrying this exact source/owner. It
      // remains the pending date; no archive or "do not write" marker is created.
      if (result.httpCalls > 0 && result.error !== "pending") {
        result.checkpoint = { ...(result.checkpoint || {}), retry_owner: retryOwner,
          retry_after: new Date(snapClock().utcMs + failureRetryMs).toISOString() };
      }
      // Failure checkpoint only when BOTH snapshots still valid.
      if (result.checkpoint) {
        const gateOk = await sourceControl.verify("before-checkpoint", job, {
          canCommit: opts.canCommit,
          signal: opts.signal,
          writerPack: pack,
        });
        if (gateOk.ok) {
          saveJobCheckpoint(roleId, job, result.checkpoint);
        } else {
          result.checkpoint = null;
          result.checkpointDiscarded = gateOk.error || "writer-or-global-invalid";
        }
      }
      return { ...result, job, bytesTouched: pending.bytesTouched };
    }

    const final = await sourceControl.verify("before-submit", job, {
      canCommit: opts.canCommit, signal: opts.signal, writerPack: pack });
    if (!final.ok) return { ok: false, error: final.error, checkpoint: null, job };
    const written = submitValidatedEntry(roleId, result.candidate, job, {
      canCommit: () => sourceControl.sealValid(final.sourceSeal, job, { signal: opts.signal, writerPack: pack }),
      signal: opts.signal,
      cardVersion: writerSnap.cardVersion,
      roleGeneration: writerSnap.roleGeneration,
      settings,
      writerPack: pack,
    });
    // Successful archive: drop any in-progress checkpoint for this source_version.
    // Must not alter a newer generation's state after clear.
    if (written?.ok && typeof store.saveCheckpoint === "function") {
      const still = getWriterSnapshot(roleId, target, {
        timeZone: snap.timeZone,
        sourceVersion: day.source_version,
        writerPack: pack,
      });
      if (
        still.ok &&
        still.roleGeneration === writerSnap.roleGeneration &&
        still.issuedId === writerSnap.issuedId &&
        still.sourceVersion === day.source_version
      ) {
        store.saveCheckpoint(target, day.source_version, null);
      }
    }
    return { ...result, job, write: written, bytesTouched: pending.bytesTouched };
  }

  function searchDiary(roleId, query, opts) {
    const hits = storeFor(roleId).search(query, {
      limit: opts?.limit,
      dateFrom: opts?.date_from || opts?.dateFrom,
      dateTo: opts?.date_to || opts?.dateTo,
    });
    const auth = new Set(excerptAuth.get(roleId) || []);
    for (const h of hits) auth.add(h.entry_id);
    excerptAuth.set(roleId, [...auth]);
    // Cap total chars ~6000 (store also caps; belt-and-suspenders).
    let chars = 0;
    const out = [];
    for (const h of hits) {
      const snip = String(h.snippet || "").slice(0, 6000 - chars);
      chars += snip.length;
      out.push({ ...h, snippet: snip });
      if (chars >= 6000) break;
    }
    return out;
  }

  function readExcerpt(roleId, entryId) {
    const auth = new Set(excerptAuth.get(roleId) || []);
    if (!auth.has(entryId)) return { ok: false, error: "not-authorized" };
    const entry = storeFor(roleId).getEntry(entryId);
    if (!entry) return { ok: false, error: "missing" };
    const paragraphs = (entry.paragraphs || []).map((p) => (typeof p === "string" ? p : p.text));
    return {
      ok: true,
      entry_id: entry.entry_id,
      event_date: entry.event_date,
      title: entry.title,
      paragraphs: paragraphs.slice(0, 8),
      includes_role_feeling: (entry.paragraphs || []).some((p) => p && p.includes_role_feeling),
    };
  }

  function openReader({ roleId, roleName, senderId, date, entryId }) {
    windowEpoch += 1;
    const snap = gate.captureSnapshot();
    const store = storeFor(roleId);
    if (typeof store.reloadStateFromDisk === "function") store.reloadStateFromDisk();
    const st = store.getState();
    if (st.readBlocked) {
      const err = new Error("diary reads blocked");
      err.code = "DIARY_READ_BLOCKED";
      throw err;
    }
    const boundIssuedId =
      typeof store.getIssuedId === "function" ? store.getIssuedId() : null;
    const boundRevokeRevision =
      typeof store.getRevokeRevision === "function" ? store.getRevokeRevision() : null;
    const boundRoleGeneration =
      typeof store.getIssuedGeneration === "function" ? store.getIssuedGeneration() : null;
    // Pin metadata directory / version snapshot only — never full book text array.
    const directory = store.listDirectory().filter((row) =>
      (date == null || row.event_date === date) && (entryId == null || row.entry_id === entryId)
    );
    const session = createDiaryReaderSession({
      roleId,
      roleName,
      store,
      directory,
      senderId,
      memoryEpoch: snap.memoryEpoch,
      sessionEpoch: snap.activityEpoch,
      generationEpoch: snap.roleGeneration,
      windowEpoch,
      issuedId: boundIssuedId,
      revokeRevision: boundRevokeRevision,
      roleGeneration: boundRoleGeneration,
    });
    const id = `reader_${windowEpoch}`;
    readers.set(
      id,
      Object.assign(session, {
        roleId: String(roleId),
        issuedId: boundIssuedId,
        revokeRevision: boundRevokeRevision,
        boundRoleGeneration,
      })
    );
    gate.setBusy("diaryReading", true);
    return { readerId: id, windowEpoch, bootstrap: session.bootstrap() };
  }

  function readPages(readerId, cursor) {
    const session = readers.get(readerId);
    if (!session) {
      const err = new Error("no diary reader");
      err.code = "DIARY_CLOSED";
      throw err;
    }
    // Compare reader-bound role issuedId / revoke revision vs disk — not only A-gate.
    const store = storeFor(session.roleId);
    if (typeof store.reloadStateFromDisk === "function") store.reloadStateFromDisk();
    const live = store.getState();
    if (live.readBlocked) {
      const err = new Error("diary reads blocked");
      err.code = "DIARY_READ_BLOCKED";
      throw err;
    }
    const liveIssued =
      typeof store.getIssuedId === "function" ? store.getIssuedId() : null;
    const liveRev =
      typeof store.getRevokeRevision === "function" ? store.getRevokeRevision() : null;
    if (
      session.issuedId == null ||
      liveIssued == null ||
      session.issuedId !== liveIssued ||
      session.revokeRevision !== liveRev
    ) {
      const err = new Error("diary reader identity revoked");
      err.code = "DIARY_REVOKED";
      throw err;
    }
    return session.readPages(cursor);
  }

  function closeReader(readerId) {
    const session = readers.get(readerId);
    if (session) session.close();
    readers.delete(readerId);
    if (!readers.size) gate.setBusy("diaryReading", false);
    windowEpoch += 1;
    return { ok: true };
  }

  function closeAllReaders() {
    for (const id of [...readers.keys()]) closeReader(id);
  }

  function invalidateRoleReaders(roleId) {
    const id = String(roleId || "");
    for (const [readerId, session] of [...readers.entries()]) {
      const sid = session && (session.roleId || (session.bootstrap && session.bootstrap.roleId));
      if (sid != null && String(sid) === id) {
        try {
          closeReader(readerId);
        } catch {
          readers.delete(readerId);
        }
      }
    }
    try {
      openCaps.revoke(id);
    } catch {
      /* ignore */
    }
    excerptAuth.delete(id);
  }

  function clearRole(roleId) {
    const id = String(roleId || "");
    // Invalidate this role's readers/caps BEFORE deleting body/index/checkpoint.
    invalidateRoleReaders(id);

    // Per-role durable revoke lives in the store — do NOT setIdentity to B / A gate.
    const store = storeFor(id);
    let result;
    try {
      result = store.clearAll();
    } finally {
      // Drop cache so other/new runtime instances re-read issued ids from disk.
      stores.delete(id);
    }
    return result;
  }

  /**
   * Trusted-host source revoke: close matching role diary windows/busy, persist
   * blocked refs + identity bump, physically rewrite. Other roles unaffected.
   */
  function revokeSources(roleId, refs) {
    const id = String(roleId || "");
    if (!id) {
      const err = new Error("revokeSources requires roleId");
      err.code = "DIARY_REVOKE_INVALID";
      throw err;
    }
    const normalized = normalizeBlockedRefs(refs);
    if (!normalized.length) {
      const err = new Error("revokeSources requires non-empty source_ref array");
      err.code = "DIARY_REVOKE_INVALID";
      throw err;
    }
    invalidateRoleReaders(id);
    const store = storeFor(id);
    let result;
    try {
      result = store.revokeSources(normalized);
    } finally {
      stores.delete(id);
    }
    return result;
  }

  function getLocalTime() {
    const s = snapClock();
    return {
      utcIso: s.utcIso,
      timeZone: s.timeZone,
      ymd: s.ymd,
      weekday: s.weekday,
    };
  }

  return {
    clock,
    gate,
    budget,
    openCaps,
    storeFor,
    applySettings,
    onSettings: applySettings,
    pendingDiaryJobs,
    submitValidatedEntry,
    saveJobCheckpoint,
    composePendingDay,
    collectDayMessages: (roleId, targetDate, o) => {
      const store = storeFor(roleId);
      const blocked =
        (o && o.blockedRefs) ||
        (typeof store.getBlockedSourceRefs === "function" ? store.getBlockedSourceRefs() : []);
      return collectDayMessages(userData, roleId, targetDate, {
        timeZone: (o && o.timeZone) || snapClock().timeZone,
        blockedRefs: blocked,
      });
    },
    listPendingUserDays: (roleId, o) => {
      const store = storeFor(roleId);
      const blocked =
        (o && o.blockedRefs) ||
        (typeof store.getBlockedSourceRefs === "function" ? store.getBlockedSourceRefs() : []);
      return listPendingUserDays(userData, roleId, {
        todayYmd: (o && o.todayYmd) || snapClock().ymd,
        timeZone: (o && o.timeZone) || snapClock().timeZone,
        firstEnableFrom: o && o.firstEnableFrom,
        blockedRefs: blocked,
      });
    },
    listPendingUserDaysAsync: (roleId, o = {}) => sourceControl.scan.listPendingUserDaysAsync(userData, roleId, {
      ...o, todayYmd: o.todayYmd || snapClock().ymd, timeZone: o.timeZone || snapClock().timeZone,
      blockedRefs: o.blockedRefs || storeFor(roleId).getBlockedSourceRefs(),
      ...(o.excludeArchived ? { archiveVersions: archiveVersions(storeFor(roleId)) } : {}),
      strict: true, timeoutMs: 10_000,
    }),
    searchDiary,
    readExcerpt,
    openReader,
    readPages,
    closeReader,
    closeAllReaders,
    clearRole,
    revokeSources,
    upgradeLegacyIdentity(roleId) {
      const store = storeFor(roleId);
      if (typeof store.upgradeLegacyIdentity === "function") return store.upgradeLegacyIdentity();
      return { ok: false, needsRecovery: true, error: "unsupported" };
    },
    getWriterSnapshot,
    verifyBothSnapshots,
    bumpWriterMemoryRev(roleId) {
      const store = storeFor(roleId);
      if (typeof store.bumpMemoryRev === "function") return store.bumpMemoryRev();
      return null;
    },
    getLocalTime,
    snapClock,
    annotateMessages,
    sourceVersionOf,
  };
}

module.exports = { createDiaryRuntime };
