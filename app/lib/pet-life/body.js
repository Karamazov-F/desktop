/** Single-layer pet clip clock. Pose routes belong to wallpaper only.
 * State changes share one squashhop; decode the next clip before takeoff.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./clip-clock"), require("../animation-transitions"), require("./motion"), require("../capability-catalog"));
  else root.PetBody = factory(root.PetClipClock, root.PetAnimationTransitions, root.PetMotion, root.PetCapabilityCatalog);
})(typeof globalThis !== "undefined" ? globalThis : this, function (Clock, Transitions, Motion, Capabilities) {
  const GRAB = "@grab", AIRBORNE = "@airborne", HOP_MS = 432, APEX = .46;
  // Preserve the original total time available to a cold clip (ascent + 1s).
  const PREPARE_MS = HOP_MS * APEX + 1000;
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
  function isPlayableName(name, pack) {
    if (pack.transitionClips?.includes(name) || Capabilities.disabledPetAction(name)) return false;
    return !Object.values(pack.transitions || {}).some(edges => Object.values(edges).includes(name));
  }
  function createBody(pack, { now = 0, ready = () => true, failed = () => {}, holdPicture, grabFrames = () => Infinity, preview = false } = {}) {
    const states = pack.states || {}, clips = {};
    for (const [name, def] of Object.entries(states)) {
      if (!isPlayableName(name, pack) || !def?.frames?.length) continue;
      clips[name] = { count: def.frames.length, intervalMs: Transitions.clipTiming(def).frameIntervalMs,
        // A gait ends when its movement reaches the target, even in older packs
        // that exported the gait as a one-shot.
        loop: Boolean(def.loop) || name === "idle" || Motion.isMoving(name), pingpong: Boolean(def.pingpong) };
    }
    if (pack.grab?.clip?.frames?.length) {
      const def = pack.grab.clip;
      clips[GRAB] = { count: def.frames.length, intervalMs: Transitions.clipTiming(def).frameIntervalMs, loop: true };
    }
    if (pack.airborne) clips[AIRBORNE] = { count: 1, intervalMs: 1, loop: true };
    const holdPose = name => name === GRAB || name === AIRBORNE;
    const idle = own(clips, "idle") ? "idle" : Object.keys(clips).find(n => !holdPose(n));
    const known = name => typeof name === "string" && own(clips, name);
    let current = { name: idle, startedAt: now }, hop = null, queuedName = null, held = false, noGrab = false, owner = null;
    const impulses = [];
    const anchorOf = name => name === GRAB ? pack.grab?.anchor : states[name]?.anchor;
    function waitForGrabFrame(at, available) {
      if (current.name !== GRAB || current.waiting !== undefined) return;
      const clip = clips[GRAB];
      if (available < clip.count && at - current.startedAt >= available * clip.intervalMs) current.waiting = available;
    }
    function frame(at) {
      if (current.frozen !== undefined) return current.frozen;
      const clip = clips[current.name];
      if (current.name === GRAB) {
        const available = grabFrames();
        waitForGrabFrame(at, available);
        const waiting = current.waiting;
        if (waiting !== undefined) {
          if (available <= waiting) return Math.max(0, waiting - 1);
          // Resume at the first missing picture and discard the time spent waiting.
          current.startedAt = at - waiting * clip.intervalMs;
          current.waiting = undefined;
          return waiting;
        }
      }
      return Clock.frameIndex(clip, at - current.startedAt);
    }
    function syncHoldPose(at) {
      const hanging = !noGrab && known(GRAB) && ready(GRAB);
      const picture = !hanging && holdPicture?.();
      const name = hanging ? GRAB : picture?.state ??
        (!holdPicture && known(AIRBORNE) && ready(AIRBORNE) ? AIRBORNE : idle);
      const frozen = name === idle ? picture?.frame : undefined;
      if (name !== current.name || current.frozen !== frozen) current = { name, startedAt: at, frozen };
    }
    function startHop(name, at) {
      if (!known(name)) return;
      if (hop?.preparing) {
        if (current.name === name && current.frozen === undefined && clips[name].loop) {
          current.owner = owner;
          hop = null;
          return;
        }
        hop.name = name;
        prepared(name, at);
        return;
      }
      if (current.name === name && !hop && current.frozen === undefined) return;
      // Never advance legs while a trip is canceled, stopped, or picked up.
      if (Motion.isMoving(current.name)) current.frozen = frame(at);
      if (hop) {
        if (!hop.swapped) { hop.name = name; }
        else queuedName = name;
        return;
      }
      hop = { name, last: at, elapsed: 0, swapped: false, preparing: !preview && !ready(name), waited: 0 };
    }
    function prepared(name, at) {
      if (!hop?.preparing || hop.name !== name || !ready(name)) return;
      hop.preparing = false;
      hop.last = at;
    }
    function advance(at) {
      if (hop?.preparing) {
        prepared(hop.name, at);
        if (hop.preparing) {
          if (at - hop.last < PREPARE_MS) return;
          const name = hop.name;
          hop = null;
          if (current.frozen !== undefined) startHop(idle, at);
          failed(name);
          return;
        }
      }
      if (hop) {
        hop.elapsed += Math.max(0, at - hop.last);
        hop.last = Math.max(at, hop.last);
        if (!hop.swapped && hop.elapsed >= HOP_MS * APEX) {
          if (ready(hop.name)) {
            if (hop.waited) hop.elapsed = HOP_MS * APEX;
            current = { name: hop.name, startedAt: at, owner };
          } else if (preview) {
            // Only the character page starts a hop immediately on selection.
            // Keep its original one-second bounded wait for the decoded prefix.
            hop.waited += hop.elapsed - HOP_MS * APEX;
            hop.elapsed = HOP_MS * APEX;
            if (hop.waited < 1000) return;
            const name = hop.name;
            hop.name = current.name;
            hop.swapped = true;
            if (Motion.isMoving(current.name)) queuedName = idle;
            failed(name);
            return;
          } else {
            // A new cold request arrived in flight. Land on time on the old
            // picture, then prepare the latest target on the ground.
            queuedName = hop.name;
            hop.name = current.name;
          }
          hop.swapped = true;
        }
        if (hop.elapsed < HOP_MS) return;
        hop = null;
        if (queuedName) { const name = queuedName; queuedName = null; startHop(name, at); if (hop) return; }
      }
      if (held) { syncHoldPose(at); return; }
      const clip = clips[current.name];
      if (clip && current.name !== idle && !clip.loop && Clock.finished(clip, at - current.startedAt)) {
        if (current.owner === owner && owner?.source === "tree") {
          current.frozen = clip.count - 1;
          return;
        }
        const name = queuedName || idle; queuedName = null; startHop(name, at);
      }
    }
    function request(name, at, requestOwner = null) {
      if (held || holdPose(name) || !known(name)) return false;
      advance(at); owner = requestOwner;
      if (hop) {
        if (hop.name === name && current.frozen === undefined) {
          if (hop.swapped) current.owner = owner;
          queuedName = null; return true;
        }
        startHop(name, at); return true;
      }
      if (!hop && current.name === name && current.frozen === undefined && (clips[name].loop || !Clock.finished(clips[name], at-current.startedAt))) {
        current.owner = owner; queuedName = null; return true;
      }
      const busy = requestOwner?.source !== "tree" && !hop && current.name !== idle && !clips[current.name].loop && !Clock.finished(clips[current.name], at-current.startedAt);
      // Movement has a target now; it must not wait behind a performance.
      if (busy && !Motion.isMoving(name)) { queuedName = name; return true; }
      queuedName = null; startHop(name, at); return true;
    }
    function sample(at) {
      advance(at);
      const index = frame(at);
      const jumping = hop && !hop.preparing;
      const squash = jumping ? Motion.hop(hop.elapsed / HOP_MS, 219) : { ...Motion.squash(impulses, at/1000), dy: 0 };
      return { state: current.name, frame: index, layers: [{ state: current.name, frame: index, alpha: 1 }],
        squash, preparing: hop?.preparing ? hop.name : null, hop: jumping ? { p: hop.elapsed/HOP_MS, target: hop.name, swapped: hop.swapped } : null,
        anchor: anchorOf(current.name), frozen: current.frozen !== undefined, queuedName,
        treeOwner: current.owner === owner && owner?.source === "tree" ? owner : null,
        treeFinished: current.owner === owner && owner?.source === "tree" && !hop && current.frozen !== undefined };
    }
    function finishTreeMovement(at, requestOwner, lastDecodedFrame) {
      if (requestOwner?.source === "tree" && owner === requestOwner && Motion.isMoving(current.name)) {
        current.frozen = Math.min(frame(at), lastDecodedFrame);
      }
    }
    function drop(name, at) {
      if (name === idle || !known(name)) return;
      if (holdPose(name) && held) {
        if (name === GRAB) noGrab = true;
        if (current.name === name) current = { name: idle, startedAt: at };
        return;
      }
      if (queuedName === name) queuedName = null;
      if (current.name === name) {
        // Streaming continues after the first playable frames. A late failure
        // retires only that picture, never a newer request or its receipt.
        current = { name: idle, startedAt: at };
        if (hop?.name === name) {
          if (hop.swapped) hop.name = idle;
          else hop = null;
        }
        if (!hop && queuedName) {
          const next = queuedName; queuedName = null; startHop(next, at);
        }
        return;
      }
      if (hop?.name !== name) return;
      if (hop.preparing) {
        hop = null;
        if (current.frozen !== undefined) startHop(idle, at);
      } else if (!hop.swapped) startHop(idle, at);
      else queuedName = idle;
    }
    function hold(at) {
      if (held) return;
      advance(at); held = true; noGrab = false; queuedName = null; owner = null; hop = null;
      // Pickup is a placement change. Switch the drawable picture without the
      // action-to-action hop, keeping the default clock for packs without art.
      syncHoldPose(at);
    }
    function release(at) {
      if (!held) return;
      held = false; queuedName = null; owner = null; hop = null;
      if (current.name !== idle || current.frozen !== undefined) current = { name: idle, startedAt: at };
    }
    function interrupt(at) { queuedName = null; owner = null; if (!held) startHop(idle, at); }
    function cancelPending(at) {
      queuedName = null; owner = null; hop = null;
      if (Motion.isMoving(current.name)) startHop(idle, at);
    }
    function needs(name) { return known(name) && !holdPose(name) ? [name] : []; }
    function inUse() { return new Set([idle, current.name, hop?.name, queuedName, held && !noGrab && known(GRAB) ? GRAB : null].filter(Boolean)); }
    function movement() {
      const target = queuedName || hop?.name || current.name;
      return Motion.isMoving(target) ? target : null;
    }
    function settled(at) { return { anchor: anchorOf(queuedName || hop?.name || current.name),
      busy: Boolean(hop || (!clips[current.name].loop && !Clock.finished(clips[current.name], at-current.startedAt))), queued: Boolean(hop || queuedName) }; }
    function poke(at) { impulses.push(at/1000); if (impulses.length > 4) impulses.shift(); }
    return { request, prepared, sample, needs, inUse, movement, drop, hold, release, interrupt, cancelPending, settled, poke, finishTreeMovement, waitForGrabFrame,
      queued: () => queuedName ? [{ name: queuedName }] : [], get state() { return current.name; }, get held() { return held; } };
  }
  return { createBody, isPlayableName, GRAB, AIRBORNE, HOP_MS, APEX };
});
