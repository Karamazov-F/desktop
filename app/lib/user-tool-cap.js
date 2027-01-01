"use strict";

const { createOpenCapRegistry } = require("./diary-open-cap");
const { needsTurnConfirmation } = require("./feature-registry");

const USER_NOT_CONFIRMED = Object.freeze({ ok: false, reason: "user-not-confirmed" });

function createUserToolCap({ token, isCurrent, confirm }) {
  const offered = new Set();
  const tickets = new Map();
  const active = () => !token.signal.aborted && isCurrent();
  const identity = { turnId: token.turnId, sessionEpoch: token.sessionVersion };

  async function authorize(name) {
    if (!needsTurnConfirmation(name) || offered.has(name) || !active()) return null;
    offered.add(name);
    if (await confirm(name) !== true || !active()) return null;
    const grant = createOpenCapRegistry();
    grant.grant(token.roleId, identity);
    const ticket = Object.freeze({});
    tickets.set(name, { ticket, grant });
    return ticket;
  }

  function claim(name, ticket) {
    const authorized = tickets.get(name);
    if (!authorized || ticket !== authorized.ticket || !active()) return false;
    tickets.delete(name);
    return authorized.grant.consume(token.roleId, identity).ok;
  }

  return { authorize, claim };
}

module.exports = { createUserToolCap, USER_NOT_CONFIRMED };
