"use strict";

const { createFreshness, validOwner } = require("../lib/freshness");
const { playInstant } = require("../lib/instant-script");

const WAIT_MS = 3000;
const POLL_MS = 25;
const POSITION_OPS = new Set(["face", "walk", "nest"]);

function createModelReact({ owner, record, timers, now, facts, bodyBusy, transfer, gateClosed, currentScript, waitForStoppedMotion }) {
  const freshness = createFreshness({ getOwner: owner, onStaleDrop: ({ kind, ...data }) => record(kind, data) });
  const played = new WeakSet();
  let active, transferVersion = 0;

  function issue(channel) {
    const body = owner();
    return validOwner(body) ? freshness.issue(channel, body) : null;
  }

  async function play(fragment, { ticket, priority, signal, isCurrent, canPresent, execute, refuse }) {
    const entered = transferVersion;
    let expired = false, waitTimer, pollTimer, wake;
    let script;
    const stale = () => Boolean(!freshness.isCurrent(ticket) || signal?.aborted || !isCurrent());
    const transferring = () => entered !== transferVersion || transfer() || currentScript()?.handingOff();
    const background = priority === "background";
    const reason = () => stale() ? "stale-turn" : transferring() ? "moving" :
      !canPresent() ? "stale" : priority !== "chat" && gateClosed() ? "gate" : null;
    let paused = false, reaction;
    try {
      let blocked = reason();
      if (blocked) return refuse(blocked);
      if (bodyBusy() || active) waitTimer = timers.setTimeout(() => {
        expired = true;
        wake?.();
      }, WAIT_MS);
      while (bodyBusy() || active) {
        if (expired) return refuse(bodyBusy() ? "direct-operation" : "interrupted");
        await new Promise(resolve => {
          wake = resolve;
          pollTimer = timers.setTimeout(resolve, POLL_MS);
        });
        timers.clearTimeout(pollTimer);
        wake = undefined;
        blocked = reason();
        if (blocked) return refuse(blocked);
      }
      if (!fragment.legacy && played.has(ticket)) return refuse("duplicate");
      script = currentScript();
      // Reserve the player before parking the current script so a second
      // request cannot acquire the same pause and resume it early.
      reaction = { controller: new AbortController(), space: fragment.script.steps[0]?.op === "space", priority };
      active = reaction;
      if (script) paused = await script.pause({ immediate: !background });
      blocked = reason();
      if (blocked || reaction.controller.signal.aborted) return refuse(blocked ?? "interrupted");
      if (!fragment.legacy) played.add(ticket);
      const result = await playInstant(fragment, { facts, timers, now,
        execute(step, context) {
          const run = () => {
            const blocked = reason();
            return blocked || context.signal.aborted ? refuse(blocked ?? "interrupted")
              : execute(step, { ...context, pausedScript: paused });
          };
          const stopping = POSITION_OPS.has(step.op) && waitForStoppedMotion();
          return stopping ? stopping.then(run) : run();
        },
        signal: signal ? AbortSignal.any([signal, reaction.controller.signal]) : reaction.controller.signal }).done;
      if (result.receipt && typeof result.receipt === "object") return result.receipt;
      return result.ok ? { ok: true } : refuse("interrupted");
    } finally {
      if (waitTimer !== undefined) timers.clearTimeout(waitTimer);
      // An expression or line can run while the renderer stops the old walk.
      // Keep the scene reserved until the parked walk can safely resume.
      const stopping = paused && waitForStoppedMotion();
      if (stopping) await stopping;
      if (active === reaction) active = null;
      if (paused) script.resume();
    }
  }

  return { issue, play, busy: () => Boolean(active),
    ownerChanged() { freshness.observeOwner(owner()); },
    transferStarted() { transferVersion++; },
    cancel({ preserveSpace = false, preserveChat = false } = {}) {
      if (active && !(preserveSpace && active.space) && !(preserveChat && active.priority === "chat")) active.controller.abort();
    },
  };
}

module.exports = { createModelReact };
