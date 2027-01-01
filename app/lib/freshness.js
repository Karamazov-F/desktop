"use strict";

const OWNER_KEYS = ["roleId", "surface", "generation", "epoch"];
const CHANNELS = ["chat", "event", "schedule"];

function validRole(roleId) {
  return typeof roleId === "string" && roleId.trim().length > 0;
}

function validOwner(owner) {
  return validRole(owner?.roleId) && typeof owner.surface === "string" && owner.surface.length > 0 &&
    Number.isSafeInteger(owner.generation) && Number.isSafeInteger(owner.epoch);
}

function sameOwner(a, b) {
  return Boolean(a && b && OWNER_KEYS.every(key => a[key] === b[key]));
}

function createFreshness({ getOwner, onStaleDrop = () => {} } = {}) {
  const channels = new Map(CHANNELS.map(channel => [channel, new Map()]));
  let activeOwner;

  function advance(channel, roleId, owner) {
    const roles = channels.get(channel);
    if (!roles || !validRole(roleId)) throw new TypeError("Expected a ticket channel and roleId");
    const seq = (roles.get(roleId)?.seq ?? 0) + 1;
    roles.set(roleId, { seq, owner });
    return seq;
  }

  function observeOwner(owner) {
    if (sameOwner(activeOwner, owner)) return;
    if (activeOwner) {
      const { roleId } = activeOwner;
      for (const [issuedChannel, roles] of channels) {
        if (sameOwner(roles.get(roleId)?.owner, activeOwner)) advance(issuedChannel, roleId);
      }
    }
    activeOwner = validOwner(owner) ? Object.freeze(Object.fromEntries(OWNER_KEYS.map(key => [key, owner[key]]))) : undefined;
  }

  function issue(channel, owner) {
    if (!validOwner(owner)) throw new TypeError("Expected a complete ticket owner");
    if (!channels.has(channel)) throw new TypeError("Expected a ticket channel and roleId");
    observeOwner(owner);
    const seq = advance(channel, activeOwner.roleId, activeOwner);
    return Object.freeze({ channel, seq, owner: activeOwner });
  }

  function isCurrent(ticket, currentOwner) {
    if (currentOwner === undefined) {
      if (getOwner) observeOwner(getOwner());
      currentOwner = activeOwner;
    }
    const { channel, seq, owner } = ticket ?? {};
    const latest = channels.get(channel)?.get(owner?.roleId);
    if (latest?.seq === seq && sameOwner(latest?.owner, owner)) {
      if (sameOwner(owner, currentOwner)) return true;
      advance(channel, owner.roleId);
    }
    if (channels.has(channel) && Number.isSafeInteger(seq) && seq > 0) {
      onStaleDrop({ kind: "script_stale_dropped", channel, seq });
    }
    return false;
  }

  function bump(channel, roleId) {
    if (roleId !== undefined) return advance(channel, roleId);
    const roles = channels.get(channel);
    if (!roles) throw new TypeError("Expected a ticket channel");
    for (const issuedRole of roles.keys()) advance(channel, issuedRole);
  }

  return { issue, isCurrent, bump, observeOwner };
}

module.exports = { createFreshness, sameOwner, validOwner };
