"use strict";

const { imageDataUrl } = require("./vision");
const { autonomyScreenAllowed } = require("./settings");

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const OWNER_KEYS = [
  "roleId",
  "sessionId",
  "roleGeneration",
  "memoryEpoch",
  "sourceVersion",
  "clockEpoch",
  "activityEpoch",
];

function abortError(message) {
  const err = new Error(message || "aborted");
  err.name = "AbortError";
  return err;
}

function isNonEmptyPrimitive(value) {
  if (value == null) return false;
  const t = typeof value;
  if (t === "string") return value.trim().length > 0;
  if (t === "number") return Number.isFinite(value);
  if (t === "boolean") return true;
  return false;
}

function parseOwnerSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  const snap = {};
  for (const key of OWNER_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) return null;
    const value = raw[key];
    if (!isNonEmptyPrimitive(value)) return null;
    snap[key] = value;
  }
  return Object.freeze({ ...snap });
}

function ownersMatch(a, b) {
  if (!a || !b) return false;
  for (const key of OWNER_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function settingsFingerprint(settings) {
  const s = settings && typeof settings === "object" ? settings : {};
  const key = typeof s.deepseekApiKey === "string" ? s.deepseekApiKey.trim() : "";
  return Object.freeze({
    modelAutonomy: s.modelAutonomy === true,
    visionEnabled: s.visionEnabled === true,
    autonomyScreenEnabled: autonomyScreenAllowed(s),
    key,
    baseUrl: s.deepseekBaseUrl,
    model: s.deepseekModel,
    visionModel: s.visionModel,
  });
}

function permissionsReady(fp, ctx) {
  if (!fp.modelAutonomy || !fp.visionEnabled || !fp.autonomyScreenEnabled) {
    return false;
  }
  if (!ctx || ctx.visionEnabled !== true) return false;
  if (!fp.key) return false;
  return true;
}

function fingerprintsMatch(a, b) {
  return (
    a.modelAutonomy === b.modelAutonomy &&
    a.visionEnabled === b.visionEnabled &&
    a.autonomyScreenEnabled === b.autonomyScreenEnabled &&
    a.key === b.key &&
    a.baseUrl === b.baseUrl &&
    a.model === b.model &&
    a.visionModel === b.visionModel
  );
}

function assertLive(fpExpected, ctx, getSettings) {
  const fp = settingsFingerprint(typeof getSettings === "function" ? getSettings() : null);
  if (!permissionsReady(fp, ctx) || !fingerprintsMatch(fp, fpExpected)) {
    throw abortError("permissions-changed");
  }
  return fp;
}

function checkSignal(signal) {
  if (signal?.aborted) throw abortError("aborted");
}

function checkCanProceed(canProceed) {
  if (canProceed() !== true) throw abortError("can-not-proceed");
}

function readOwner(getOwnerSnapshot, baseline) {
  const snap = parseOwnerSnapshot(getOwnerSnapshot());
  if (!snap || !ownersMatch(snap, baseline)) {
    throw abortError("owner-changed");
  }
  return snap;
}

function isPngBuffer(buf) {
  return (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function isJpegBuffer(buf) {
  return buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8;
}

function validateFrameBuffer(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error("invalid screenshot buffer");
  }
  if (!buf.length) {
    throw new Error("empty screenshot");
  }
  if (buf.length > MAX_FRAME_BYTES) {
    throw new Error("screenshot too large");
  }
  if (!isPngBuffer(buf) && !isJpegBuffer(buf)) {
    throw new Error("unsupported screenshot format");
  }
}

/**
 * Prepare one autonomy vision frame (data URL + metadata). No HTTP; Root sends once.
 */
async function captureAutonomyFrame({
  ctx,
  getSettings,
  getOwnerSnapshot,
  captureScreen,
  notifyCapture,
  canProceed,
  signal,
  now = () => Date.now(),
}) {
  if (typeof notifyCapture !== "function") return null;
  if (typeof captureScreen !== "function") return null;
  if (typeof getOwnerSnapshot !== "function") return null;
  if (typeof getSettings !== "function") return null;
  if (typeof canProceed !== "function") return null;

  checkSignal(signal);
  if (canProceed() !== true) return null;

  const fp0 = settingsFingerprint(getSettings());
  if (!permissionsReady(fp0, ctx)) return null;

  const ownerBaseline = parseOwnerSnapshot(getOwnerSnapshot());
  if (!ownerBaseline) return null;

  let captureNotified = false;
  try {
    checkSignal(signal);
    checkCanProceed(canProceed);
    assertLive(fp0, ctx, getSettings);
    readOwner(getOwnerSnapshot, ownerBaseline);

    captureNotified = true;
    await notifyCapture(true);

    checkSignal(signal);
    checkCanProceed(canProceed);
    assertLive(fp0, ctx, getSettings);
    readOwner(getOwnerSnapshot, ownerBaseline);

    const frame = await captureScreen({ signal });

    checkSignal(signal);
    checkCanProceed(canProceed);
    assertLive(fp0, ctx, getSettings);
    readOwner(getOwnerSnapshot, ownerBaseline);

    validateFrameBuffer(frame);

    checkSignal(signal);
    checkCanProceed(canProceed);
    assertLive(fp0, ctx, getSettings);
    readOwner(getOwnerSnapshot, ownerBaseline);

    const observedAt = new Date(now()).toISOString();
    const url = imageDataUrl(frame);

    return {
      image: {
        type: "image_url",
        image_url: { url, detail: "low" },
      },
      observedAt,
      roleId: ownerBaseline.roleId,
    };
  } finally {
    if (captureNotified) {
      await notifyCapture(false);
    }
    checkSignal(signal);
    checkCanProceed(canProceed);
    assertLive(fp0, ctx, getSettings);
    readOwner(getOwnerSnapshot, ownerBaseline);
  }
}

module.exports = {
  captureAutonomyFrame,
  MAX_FRAME_BYTES,
  OWNER_KEYS,
};
