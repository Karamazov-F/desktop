"use strict";

/**
 * Who holds the mouse on the stage window.
 *
 * The stage covers the work area and lets clicks through. The page asks for the
 * mouse while the cursor is over the pet; each ask is a lease the page renews
 * on pointer movement. A page that stops renewing (hung, reloading, hidden)
 * hands the mouse back once the lease runs out, so the desktop never stays
 * blocked by an invisible window.
 */
const LEASE_MS = 1500;

function createStageLease({ apply, now = () => Date.now(), leaseMs = LEASE_MS } = {}) {
  if (typeof apply !== "function") throw new TypeError("stage lease needs apply(hold)");
  let wanted = false;
  let askedAt = -Infinity;
  let held = null;

  function settle() {
    const hold = wanted && now() - askedAt < leaseMs;
    if (hold !== held) {
      held = hold;
      apply(hold);
    }
    return hold;
  }

  return {
    /** The page's wish: true while the cursor is over the pet. */
    ask(on) {
      wanted = on === true;
      askedAt = now();
      return settle();
    },
    /** Re-evaluates the lease; called periodically by the window owner. */
    tick: settle,
    /** Gives the mouse back at once, e.g. when the window hides. */
    release() {
      wanted = false;
      return settle();
    },
    get held() {
      return held === true;
    },
  };
}

module.exports = { createStageLease, LEASE_MS };
