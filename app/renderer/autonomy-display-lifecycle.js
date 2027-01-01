/**
 * A4b3b autonomy display ownership helpers.
 * Loaded from Node (module.exports) and from renderer pages (AutonomyDisplayLifecycle).
 * Keeps tombstone + post-paint body ownership logic shared by pet.js and tests.
 */
"use strict";

const DEFAULT_TOMB_TTL_MS = 120_000;

function createAutonomyTombStore(ttlMs) {
  const TTL = typeof ttlMs === "number" && ttlMs > 0 ? ttlMs : DEFAULT_TOMB_TTL_MS;
  const tombs = new Map();

  function prune() {
    const now = Date.now();
    for (const [tok, exp] of tombs) {
      if (!exp || exp <= now) tombs.delete(tok);
    }
    if (tombs.size > 256) {
      const ordered = [...tombs.entries()].sort((a, b) => a[1] - b[1]);
      for (let i = 0; i < ordered.length - 128; i += 1) {
        tombs.delete(ordered[i][0]);
      }
    }
  }

  function tomb(tok) {
    if (!tok) return;
    prune();
    tombs.set(String(tok), Date.now() + TTL);
  }

  function isTomb(tok) {
    prune();
    return Boolean(tok) && tombs.has(String(tok));
  }

  function hideFloaterForToken(host, tok) {
    if (!tok || !host || typeof host.querySelectorAll !== "function") return;
    try {
      const nodes = host.querySelectorAll(".pet-floater[data-autonomy-token]");
      nodes.forEach((node) => {
        if (String(node.getAttribute("data-autonomy-token")) === String(tok)) {
          node.remove();
        }
      });
    } catch (_) {
      /* ignore */
    }
  }

  return { tomb, isTomb, hideFloaterForToken, prune, TTL };
}

function waitTwoAnimationFrames(raf) {
  const schedule = typeof raf === "function" ? raf : typeof requestAnimationFrame === "function" ? requestAnimationFrame : null;
  return new Promise((resolve) => {
    if (!schedule) {
      resolve(false);
      return;
    }
    schedule(() => {
      schedule(() => resolve(true));
    });
  });
}

/**
 * True when a floater body node for this autonomy token is still in the host.
 * Prevents DISPLAYED ack after an explicit user floater replaces autonomy content.
 */
function bodyStillOwnedByToken(host, token) {
  if (!host || !token || typeof host.querySelectorAll !== "function") return false;
  try {
    const nodes = host.querySelectorAll(".pet-floater[data-autonomy-token], #bubble.show[data-autonomy-token]");
    for (const node of nodes) {
      if (String(node.getAttribute("data-autonomy-token")) !== String(token)) continue;
      if (typeof node.isConnected === "boolean") {
        if (node.isConnected) return true;
        continue;
      }
      if (node.parentNode) return true;
    }
  } catch (_) {
    return false;
  }
  return false;
}

/**
 * After >=2 frames: may ack DISPLAYED only when paint happened, doc visible,
 * token not tombstoned, current ownership token matches, and (when required)
 * the body node still exists with this token.
 */
function shouldAckDisplayed(opts) {
  const o = opts || {};
  if (!o.painted) return false;
  if (o.visibilityState === "hidden") return false;
  if (o.isTomb) return false;
  if (o.currentToken == null || o.expectedToken == null) return false;
  if (String(o.currentToken) !== String(o.expectedToken)) return false;
  if (o.requireBody !== false && !o.bodyOwned) return false;
  return true;
}

const api = {
  DEFAULT_TOMB_TTL_MS,
  createAutonomyTombStore,
  waitTwoAnimationFrames,
  bodyStillOwnedByToken,
  shouldAckDisplayed,
};

if (typeof module === "object" && module.exports) {
  module.exports = api;
} else {
  globalThis.AutonomyDisplayLifecycle = api;
}
