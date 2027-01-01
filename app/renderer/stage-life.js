(function (root) {
  "use strict";
  root.PetStageLife = { create({ api, actor, onChanged = () => {} }) {
    let fact = null, pending = null, epoch = 0, lastPlacement = null;
    const send = payload => { try { return Promise.resolve(api.reportBodyProgress?.(payload)).catch(() => null); } catch (_) { return Promise.resolve(null); } };
    function sync(next) {
      if (next && fact && (next.generation < fact.generation ||
          (next.generation === fact.generation && next.intentId < fact.intentId))) return;
      const replaced = fact && (!next || ["roleId", "generation", "epoch", "surface"].some(k => next[k] !== fact[k]));
      if (replaced) lastPlacement = null;
      if ((next?.treeCanceled && next.intentId !== fact?.intentId) || replaced) cancel(false, { stopTree: true });
      else if (pending && next?.intentId !== pending.identity.intentId) cancel(false);
      fact = next;
      onChanged(next);
      if (next?.relocating && (!pending || pending.identity.intentId !== next.intentId)) {
        pending = { identity: { ...next }, action: "idle", source: "relocation", seen: new Set(), epoch: ++epoch };
      }
    }
    const identity = () => fact && fact.roleId === actor()?.packId && fact.surface === "pet" ? fact : null;
    const asleep = () => { const s = identity(); return s ? ["asleep", "waking"].includes(s.phase) : undefined; };
    function placement(inNest, held, airborne, request) {
      const owner = request?.identity || identity();
      if (!owner) return;
      if (!request && lastPlacement?.generation === owner.generation && lastPlacement.epoch === owner.epoch && lastPlacement.inNest === inNest &&
          lastPlacement.held === held && lastPlacement.airborne === airborne) return;
      const report = { ...owner, type: "placement", inNest, held, airborne, confirmed: Boolean(request) };
      lastPlacement = report;
      void send(report);
    }
    const payload = (type, owner = pending) => owner && { ...owner.identity, type };
    function begin(request) {
      const s = identity();
      if (!s || request.roleId !== s.roleId || request.generation !== s.generation || request.intentId !== s.intentId || request.epoch !== s.epoch) return null;
      cancel(false);
      pending = { identity: { ...s }, action: request.action, move: request.move,
        source: request.source, seen: new Set(), epoch: ++epoch };
      return pending;
    }
    function cancel(report = true, { stopTree = report } = {}) {
      const old = pending; pending = null; epoch++;
      const owner = actor();
      if (stopTree && owner?.pack?.behaviorTreeEnabled && owner.body && !owner.body.held) {
        owner.pending = null;
        if (owner.place) owner.place.travel = null;
        owner.body.interrupt(performance.now());
      }
      if (!old) return;
      if (owner) owner.pending = null;
      if (report) void send({ ...payload("interrupted", old), reason: "cancel" });
    }
    function suspend() {
      if (actor()?.pack.behaviorTreeEnabled) { if (!asleep()) cancel(); return; }
      if (asleep()) return; // stopping paint is not a wake-up
      const falling = identity()?.phase === "falling_asleep";
      if (!falling) return;
      cancel();
      actor()?.body?.interrupt(performance.now());
    }
    function interrupt(now, { hold = false } = {}) {
      const before = asleep(), s = identity(), owner = actor();
      // Awake gestures leave an explicit decoding request owned by play().
      if (!hold && !before && s?.phase !== "falling_asleep" && s?.phase !== "resting") return before;
      cancel(false);
      const token = ++epoch;
      if (owner?.body) {
        owner.pending = null;
        if (hold) owner.body.hold(now);
        else if (before || s?.phase === "falling_asleep" || s?.phase === "resting") owner.body.interrupt(now);
      }
      if (s) void send({ ...s, type: "interrupted", reason: "interaction" }).then(result => {
        if (token !== epoch || !result?.ok || owner !== actor()) return;
        sync(result.snapshot);
        pending = { identity: { ...result.snapshot }, action: "idle", source: "interaction", seen: new Set(), epoch: token };
      });
      return before;
    }
    function progress(type, request = pending) {
      if (!request || request !== pending || request.seen.has(type)) return;
      request.seen.add(type);
      const token = epoch;
      if (type === "failed") {
        const owner = actor();
        if (owner && owner.pending === request.action) owner.pending = null;
        pending = null;
      }
      return send(payload(type, request)).then(result => {
        if (type === "completed" && request.source === "tree" && result?.ok) request.completedAt = performance.now();
        if (token !== epoch || (type !== "failed" && request !== pending)) return;
        if (!result?.ok) { if (request === pending && type !== "observed") request.seen.delete(type); return; }
        if (type !== "failed") return;

        sync(result.snapshot);
        if (result.snapshot.phase === "waking") {
          actor()?.body?.interrupt(performance.now());
          pending = { identity: { ...result.snapshot }, action: "idle", source: "recovery", seen: new Set(), epoch };
        }
      });
    }
    function painted(look, shown) {
      const owner = actor(), request = pending, s = identity();
      if (!request || !s || request.identity.intentId !== s.intentId || request.identity.generation !== s.generation || !shown ||
          shown.state !== look?.state || !owner?.frames[look.state]?.length || look.layers.some((l, i) => i && l.alpha >= 1)) return;
      const transition = owner.pack.transitionClips?.includes(look.state);
      if (request.action !== "idle" && look.state === "idle" && !transition && !look.hop &&
          s.phase === "awake" && !s.relocating && request.seen.has("completed") && !request.seen.has("painted_idle") &&
          shown.frame === look.frame && shown.layers?.length && !owner.body.settled(look.at).queued) progress("painted_idle");
      if (s.observe && shown.observedIntent === s.intentId && !transition && request.action === look.state &&
          (request.source !== "tree" || look.treeOwner === request)) progress("observed");
      if (request.source === "tree") {
        if (look.treeOwner !== request || look.state !== request.action || transition) return;
        progress("started");
        if (look.state === "sleep" && s.phase === "falling_asleep") progress("painted_sleep");
        else if (look.state !== "sleep" && (s.phase === "waking" || s.relocating)) progress("painted_awake");
        if (!look.hop && look.treeFinished && shown.frame === look.frame) progress("completed");
        else if (!look.hop && !request.move && (request.action === "idle" || owner.pack.states[look.state]?.loop)) progress("settled");
        return;
      }
      if (look.state === request.action) {
        progress("started");
        if (!owner.body.settled(look.at).queued) progress("settled");
      }
      if (look.state === "sleep" && !transition && s.phase === "falling_asleep") progress("painted_sleep");
      else if (look.state !== "sleep" && !transition && (s.phase === "waking" || s.relocating)) progress("painted_awake");
      if (request.seen.has("started") && look.state !== request.action && !transition && !owner.body.settled(look.at).queued) progress("completed");
    }
    return { failed(name) { if (pending?.action === name) progress("failed"); },
      reject(request) { const rejected = begin(request); if (rejected) progress("failed", rejected); },
      sync, identity, asleep, begin, cancel, suspend, interrupt, progress, placement, painted,
      current: request => request === pending, currentRequest: () => pending,
      reset() { cancel(false); fact = null; lastPlacement = null; } };
  } };
})(typeof window !== "undefined" ? window : globalThis);
