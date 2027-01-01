(function (root, factory) {
  const transitions = typeof module === "object" && module.exports
    ? require("./animation-transitions") : root.PetAnimationTransitions;
  const ground = typeof module === "object" && module.exports ? require("./scene-ground") : root.PetSceneGround;
  const api = factory(transitions, ground);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetScenePlayback = api;
})(typeof window !== "undefined" ? window : globalThis, function (Transitions, Ground) {
  function create(draw, options = {}) {
    let scene = null, active = null, started = null, paused = false, pausedAt = null;
    let clip=null, variant=0, lastStep=-1, traveling=false;
    const random=options.random || Math.random;
    function choose(name, previous = -1){
      const definition=scene.states[name],variants=definition.variants;
      if (variants) {
        const exclude = previous >= 0 && previous < variants.length && variants.length > 1;
        const count = variants.length - Number(exclude);
        variant = Math.min(count - 1, Math.max(0, Math.floor(random() * count)));
        if (exclude && variant >= previous) variant++;
      } else variant = 0;
      clip=variants ? variants[variant] : definition;
      lastStep=-1;
    }
    let lastIndex = -1, revision = 0, completedCycles = 0, ground = null, intent = 0, clock = null, autoStop = false;
    let treeOwner = null, treeFinished = false, idleAfter = null;
    const machine = Transitions.create((name, options) => {
      treeOwner = options?.treeOwner || null; treeFinished = false; idleAfter = null;
      active = name; choose(name); started = null; lastIndex = -1; completedCycles = 0; revision++;
    });
    function load(next) {
      intent++; ground?.cancel(); ground = next?.ground ? Ground.create(next.ground) : null; clock = null;
      revision++;
      traveling = false; scene = next; active = null; clip=null; started = null; lastIndex = -1;
      treeOwner = null; treeFinished = false; idleAfter = null;
      machine.reset(next);
      return next ? machine.request("idle") : Promise.resolve(false);
    }
    function requestClip(name, owner) {
      const wasHeld = treeFinished;
      const next = machine.request(name, { treeOwner: owner, atBoundary: wasHeld });
      if (wasHeld) machine.boundary(active);
      return next;
    }
    function resumeTreeClip(owner, now) {
      if (treeOwner === owner && treeFinished && !clip.loop && !traveling) idleAfter = now + Transitions.TREE_HANDOFF_MS;
    }
    async function request(name, move, source, owner = null) {
      traveling = false;
      const ticket = ++intent;
      ground?.cancel(); autoStop = false;
      const target = ground && ["walk", "run"].includes(name) ? ground.target(move, source, scene.size.width) : null;
      if (ground && ["walk", "run"].includes(name) && !target) {
        requestClip("idle");
        return false;
      }
      if (ground && scene.states[name] && !scene.ground.states.includes(name) && !ground.home()) {
        if (!await requestClip("walk") || ticket !== intent) return false;
        if (!await ground.start(scene.ground.home, scene.states.walk, clock) || ticket !== intent) return false;
      }
      if (!await requestClip(name, owner) || ticket !== intent) return false;
      if (owner && treeOwner !== owner) { treeOwner = owner; treeFinished = false; lastIndex = -1; }
      if (ground && ["walk", "run"].includes(name)) {
        autoStop = name; ground.start(target, scene.states[name], clock);
        if (!ground.snapshot().moving) { requestClip("idle"); return !owner; }
      }
      return true;
    }
    async function moveToPosition(name, position, owner = null) {
      if (!ground || paused || !scene.ground.states.includes(name)) return false;
      const ticket = ++intent;
      traveling = false;
      ground.cancel();
      autoStop = false;
      const target = position === "home" ? scene.ground.home : ground.targetPosition(position);
      if (!target || !await requestClip(name, owner) || ticket !== intent) return false;
      if (owner && treeOwner !== owner) { treeOwner = owner; treeFinished = false; lastIndex = -1; }
      autoStop = name;
      const arrival = ground.start(target, clip, clock);
      if (!ground.snapshot().moving) {
        if (owner) { treeFinished = true; lastIndex = -1; }
        else machine.request("idle");
      }
      return await arrival && ticket === intent;
    }
    function tick(now) {
      if (paused || !scene || !active) return;
      clock = now;
      if (idleAfter !== null && now >= idleAfter) {
        idleAfter = null;
        void request("idle");
      }
      if (ground?.tick(now)) {
        if (active === autoStop && treeOwner) treeFinished = true;
        else if (active === autoStop) machine.request("idle");
        lastIndex = -1;
      }
      if (started === null) started = now;
      const name = active, def = clip, count = def.frames.length;
      const cycle = def.loop && def.pingpong && count > 2 ? 2 * (count - 1) : count;
      const elapsed = Math.max(0, now - started);
      const step = treeFinished && lastStep >= 0 ? lastStep : Math.floor(elapsed * def.fps / 1000);
      const previousStep=lastStep;lastStep=step;
      const cycles = Math.floor(step / cycle);
      // Wall-clock frame cadence stays at the asset FPS. An owned one-shot
      // holds its final frame until the duration promised to script validation.
      if (cycles > completedCycles &&
          (def.loop || !treeOwner || elapsed >= Transitions.clipTiming(def).durationMs)) {
        completedCycles = cycles;
        const before = revision;
        if (def.loop) machine.boundary(name);
        else if (!traveling && !machine.finish(name)) {
          if (treeOwner) { treeFinished = true; lastIndex = -1; }
          else machine.request("idle");
        }
        if (before !== revision) { tick(now); return; }
        if(def.loop && scene.states[name].variants){
          const boundary=started+cycle*1000/def.fps;
          choose(name,variant);lastIndex=-1;completedCycles=0;
          const nextCycle=clip.pingpong&&clip.frames.length>2?2*(clip.frames.length-1):clip.frames.length;
          started=now-boundary < nextCycle*1000/clip.fps ? boundary : now;
          tick(now);return;
        }
      }
      // Author-declared source frames share this state's anchor. No pose search.
      if(def.loop && def.switchFrames?.some(frame=>{
        const phases=def.pingpong && count>2 ? [frame,cycle-frame] : [frame];
        return phases.some(phase=>cycles*cycle+phase>previousStep && cycles*cycle+phase<=step);
      }) && machine.boundary(name)) { tick(now);return; }
      const phase = def.loop ? step % cycle : Math.min(step, count - 1);
      const index = def.loop && def.pingpong && count > 2 && phase >= count ? cycle - phase : phase;
      if (index !== lastIndex) {
        lastIndex = index;
        const placement = def.placement || [0, 0, scene.size.width, scene.size.height];
        const onGround = ground && scene.ground.states.includes(name), pose = onGround ? ground.snapshot() : null;
        draw({ name, index, variant, clip:def, source: def.frames[index], bounds: def.frameBounds?.[index] || [0, 0, 1, 1],
          placement: onGround ? ground.placement(placement) : placement,
          mirror: Boolean(pose?.mirror), foot: pose?.foot, actionOwner: treeOwner,
          treeFinished });
      }
    }
    function setPaused(on, now) {
      if (on === paused) return;
      paused = on;
      if (on) pausedAt = now;
      else {
        ground?.pause(pausedAt === null ? 0 : Math.max(0, now - pausedAt));
        if (started !== null && pausedAt !== null) started += Math.max(0, now - pausedAt);
        pausedAt = null;
      }
    }
    // On reveal use the current shared state, without replaying hidden actions.
    function playTravel(name) {
      if (!scene?.states[name] || scene.states[name].loop) return Promise.resolve(false);
      intent++; ground?.cancel(); traveling = true;
      machine.reset(scene, scene.states[name].anchor);
      return machine.request(name);
    }
    function presentCurrent(name = "idle") {
      intent++; ground?.cancel(); traveling = false;
      if (!scene?.states[name]?.loop || scene.transitionClips?.includes(name) ||
          (ground && ["walk", "run"].includes(name))) name = "idle";
      machine.reset(scene, scene.states[name].anchor);
      return machine.request(name);
    }
    function setFacing(direction) {
      if (!scene?.ground?.states.includes(active) || paused || traveling || !ground.setFacing(direction)) return false;
      lastIndex = -1;
      return true;
    }
    return { load, request, moveToPosition, resumeTreeClip, setFacing, positionAt: point => ground?.positionAt(point) ?? null, tick, setPaused, playTravel, presentCurrent,
      snapshot: () => ({ active, variant, frame: lastIndex, paused, ground: ground?.snapshot() }) };
  }
  return { create };
});
