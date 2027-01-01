(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetAnimationTransitions = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  const own = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
  const idOk = (id) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id);
  // Completion crosses IPC before the script can send its next body request.
  const TREE_HANDOFF_MS = 200;

  /** Steps in one cycle: a ping-pong loop plays n frames forward and n-2 back. */
  function cycleSteps(count, pingpong) {
    return pingpong && count > 2 ? 2 * (count - 1) : count;
  }

  // Match the renderer's actual frame clock, including legacy FPS fallback.
  function clipTiming(def) {
    const frames = def?.frames?.length || 0;
    const frameIntervalMs = Math.max(32, Math.round(1000 / (def?.fps || 6)));
    const cycleFrames = cycleSteps(frames, Boolean(def?.loop && def?.pingpong));
    return { frameIntervalMs, cycleFrames, durationMs: cycleFrames * frameIntervalMs };
  }

  function route(graph, from, to) {
    if (from === to) return [];
    const queue = [{ anchor: from, steps: [] }];
    const visited = new Set([from]);
    while (queue.length) {
      const item = queue.shift();
      for (const [next, clip] of Object.entries(graph?.[item.anchor] || {})) {
        if (visited.has(next)) continue;
        const steps = [...item.steps, { from: item.anchor, to: next, clip }];
        if (next === to) return steps;
        visited.add(next);
        queue.push({ anchor: next, steps });
      }
    }
    return null;
  }

  // File paths are resolved by the main-process pack loader, not by this shared module.
  function normalize({ anchors, transitions, states, surface = "wallpaper" }) {
    if (anchors === undefined && transitions === undefined) return {};
    const { t } = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
    if (!anchors || typeof anchors !== "object" || Array.isArray(anchors)) {
      throw new Error(t("pack.animation.anchors_required"));
    }
    for (const [id, file] of Object.entries(anchors)) {
      if (!idOk(id) || typeof file !== "string" || !file) throw new Error(t("pack.animation.anchor_invalid"));
    }
    if (!states?.idle || !own(anchors, states.idle.anchor)) throw new Error(t("pack.animation.idle_anchor"));
    const graph = {};
    const clips = new Set();
    if (transitions !== undefined && (!transitions || typeof transitions !== "object" || Array.isArray(transitions))) {
      throw new Error(t("pack.animation.transitions_invalid"));
    }
    for (const [from, targets] of Object.entries(transitions || {})) {
      if (!own(anchors, from) || !targets || typeof targets !== "object" || Array.isArray(targets)) {
        throw new Error(t("pack.animation.source_anchor"));
      }
      const edges = {};
      for (const [to, clip] of Object.entries(targets)) {
        if (!own(anchors, to) || from === to || !idOk(clip) || !own(states, clip) || states[clip].loop) {
          throw new Error(t("pack.animation.edge_invalid"));
        }
        edges[to] = clip;
        clips.add(clip);
      }
      graph[from] = edges;
    }
    for (const [name, state] of Object.entries(states)) {
      if (clips.has(name)) continue;
      if (state.anchor === undefined) state.anchor = states.idle.anchor;
      if (!idOk(state.anchor) || !own(anchors, state.anchor)) throw new Error(t("pack.animation.action_anchor", { name }));
      if (surface !== "pet" && (!route(graph, states.idle.anchor, state.anchor) || !route(graph, state.anchor, states.idle.anchor))) {
        throw new Error(t("pack.animation.action_route", { name }));
      }
    }
    return { anchors, transitions: graph, transitionClips: [...clips] };
  }

  function create(play) {
    let pack = null;
    let anchor = null;
    let edge = null;
    let wanted = null;
    let stable = null;
    function reset(nextPack, currentAnchor = nextPack?.states?.idle?.anchor) {
      wanted?.resolve(false);
      wanted = edge = stable = null;
      pack = nextPack;
      anchor = currentAnchor;
    }
    function pump() {
      if (!wanted || edge || stable) return;
      const state = pack?.states?.[wanted.name];
      const steps = route(pack?.transitions, anchor, state?.anchor ?? anchor);
      if (steps === null) {
        wanted.resolve(false);
        wanted = null;
        return;
      }
      if (steps.length) {
        edge = steps[0];
        play(edge.clip, { force: true, line: false, reason: "transition" });
        return;
      }
      const next = wanted;
      wanted = null;
      const definition = pack.states[next.name];
      // A multi-frame loop leaves only at its common anchor. One-shots finish first.
      stable = definition.loop && definition.frames.length === 1 && !definition.variants?.length ? null
        : { name: next.name, loop: definition.loop };
      play(next.name, next.options);
      next.resolve(true);
    }
    function request(name, options = {}) {
      if (!own(pack?.states, name)) return Promise.resolve(false);
      wanted?.resolve(false);
      if (stable?.loop && stable.name === name && !options.atBoundary) {
        wanted = null;
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        wanted = { name, options, resolve };
        pump();
      });
    }
    function finish(name) {
      if (edge?.clip === name) {
        anchor = edge.to;
        edge = null;
        pump();
        return true;
      }
      if (stable?.name === name && !stable.loop) {
        stable = null;
        if (wanted) { pump(); return true; }
      }
      return false;
    }
    function boundary(name) {
      if (!stable?.loop || stable.name !== name || !wanted) return false;
      stable = null;
      pump();
      return true;
    }
    return { reset, request, finish, boundary, transitioning: () => Boolean(edge) };
  }
  return { route, normalize, create, clipTiming, cycleSteps, TREE_HANDOFF_MS };
});
