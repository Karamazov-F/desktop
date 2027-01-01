// One stage clock owns both the props and the pursuit. No global input hooks.
window.createStagePlay = function (host) {
  "use strict";
  const api = window.petApi, art = window.PlayArt, { clamp, inside } = window.PlayMotion;
  const { t } = window.PetI18n;
  let state, shelf, drag, pot, owner, lastFlower = -Infinity, revision = -1;
  let checkAt = 0, observing, placing, resident;
  const garden = window.createGardenScene({ sprite, seedTarget: host.seedTarget });
  let fall, sequence = 0, starting = null, singleIndex = null, retiring = false;
  let effects = [], sprites = [], used = 0, pending = false;
  const world = window.PlayWorld.create({ reward: type => send({ type }, false), effect });
  function send(action, feedback = true) {
    if (!state) return;
    const session = state.session;
    if (action.type === "stop") retiring = true;
    if (action.type === "start" && action.kind === "wand") starting = action;
    else if (action.type === "start" || action.type === "stop") singleIndex = null;
    if (action.type === "place" || action.type === "pack") placing = action;
    void api.playEvent({ ...action, owner: state.owner, session }).catch(() => false).then(ok => {
      if (placing === action) placing = null;
      if (!ok && state?.session === session) {
        if (action.type === "stop") retiring = false;
        if (action === starting) {
          starting = null;
          if (!action.gesture && singleIndex === action.index) singleIndex = null;
        }
        if (action.gesture && action.gesture === drag?.gesture) cancel();
        if (feedback) shelf.note(t("play.busy"));
      }
    });
  }
  function effect(point, kind, now) {
    if (kind === "impact" || kind === "dew") {
      garden.react(kind, point, pot, now);
      return;
    }
    effects.push({ x: point.x, y: point.y, kind, at: now });
    if (effects.length > 14) effects.shift();
  }
  function sprite(x, y, size, paint, foreground = false) {
    let node = sprites[used++];
    if (!node) {
      node = document.createElement("canvas");
      node.className = "play-art";
      sprites.push(node);
      document.body.append(node);
    }
    node.hidden = false;
    node.style.zIndex = foreground ? "5" : "";
    node.style.transform = "translate(" + (x - size / 2) + "px," + (y - size / 2) + "px)";
    art.draw(node, size, paint);
  }
  function trim() {
    for (let i = used; i < sprites.length; i++) sprites[i].hidden = true;
  }
  function clear() {
    cancel();
    if (owner) host.finish(owner);
    garden.reset();
    owner = state = pot = fall = observing = placing = resident = null;
    checkAt = 0;
    pending = retiring = false;
    starting = singleIndex = null;
    world.reset();
    effects = [];
    shelf?.sync(null);
    host.controls(false);
    for (const node of sprites) node.remove();
    sprites = [];
    host.change();
  }
  const plantX = (x, w) => clamp(x * w, 34, w - 34);
  // The desktop body clock stops on the wallpaper. Paint only on a
  // snapshot or resize, without a pet hit box, observation or play mode.
  function paintResident() {
    if (!resident) return;
    const now = performance.now(), w = innerWidth;
    const plant = garden.sample(resident, now);
    plant.x = plantX(resident.pot.x, w);
    plant.y = innerHeight - 20;
    used = 0;
    garden.paint(resident, plant, { w }, now);
    trim();
  }
  window.addEventListener("resize", paintResident);
  function leavePlant(source) {
    if (state || (resident && !source?.pot)) clear();
    if (!source?.pot) return;
    const { roleRevision, flower, growth, stages, pot, pin } = source;
    resident = { roleId: source.owner?.roleId ?? source.roleId, roleRevision, flower, growth, stages, pot, pin };
    paintResident();
  }
  function sync(next) {
    // Keep the revision through clear(): a delayed launch or empty reply
    // from the previous card must not restore or cancel the new session.
    if (!Number.isSafeInteger(next?.revision) || next.revision <= revision) return;
    revision = next.revision;
    if (next.unavailable) { leavePlant(next.plant); return; }
    if (resident && (!next.pot || resident.roleRevision !== next.roleRevision || resident.roleId !== next.owner?.roleId)) clear();
    if (!host.matches(next.owner)) return;
    // Reuse the same sprite until the first live paint replaces it.
    resident = null;
    if (state && (state.roleRevision !== next.roleRevision || !host.matches(state.owner))) clear();
    shelf ??= window.createPlayShelf({ send, begin, single });
    if (!state || state.session !== next.session) {
      // Only our own in-flight start or retirement can hand a later wand
      // input across a session boundary. Its point always comes from that
      // later drag, never from the acknowledged command.
      const adjacent = next.session === state?.session + 1;
      const launched = adjacent && starting && next.mode === "wand" &&
        (starting.gesture ? starting.gesture === next.launch?.gesture : next.launch?.single);
      const stopped = adjacent && retiring && !next.mode;
      if (!launched && !stopped) singleIndex = null;
      if (drag?.kind !== "wand" || !(launched || (stopped && drag.afterStop))) cancel();
      starting = null;
      retiring = false;
      if (owner) host.finish(owner);
      owner = null;
      world.reset(next.mode, next.launch, innerWidth, innerHeight, next.roleRevision);
      pending = Boolean(next.mode);
      effects = [];
    }
    if (state?.flower !== next.flower || next.drop || !next.pot) {
      observing = null;
      checkAt = 0;
    }
    garden.sync(state, next);
    state = next;
    if (!next.pot) pot = fall = null;
    else if (next.drop || !fall) {
      const source = next.drop || next.pot;
      fall = { y: source.y * innerHeight, vx: 0, vy: 0 };
    }
    lastFlower = -Infinity;
    // An earlier launch must not remove the panel under a second press.
    shelf.sync(next, drag?.kind === "wand" && !drag.gesture);
    host.controls(!!next.mode);
    host.change();
  }
  api.onPlayState(sync);
  function ownerChanged(next) {
    if (state && !host.matches(state.owner)) leavePlant(next ? null : state);
    if (resident && next && resident.roleId !== next.roleId) clear();
    if (!state && next?.surface === "pet") request();
  }
  function request() { void api.playEvent({ type: "sync" }).catch(() => {}); }
  function point(event) { return { x: event.clientX, y: event.clientY }; }
  function unit(p) { return { x: clamp(p.x / innerWidth, 0, 1), y: clamp(p.y / innerHeight, 0, 1) }; }
  function single(index) {
    // One slot for clicks and keyboard activation, even while the field is
    // full. A fresh drag or an explicit stop supersedes it.
    singleIndex = index;
    window.petFoodDock.close();
    startSingle();
  }
  function startSingle() {
    if (singleIndex === null || starting || retiring) return;
    if (state.mode !== "wand" || state.selected.wand !== singleIndex)
      send({ type: "start", kind: "wand", index: singleIndex });
  }
  function begin(event, kind, existing = false, index) {
    if (!state || event.button !== 0 || event.isPrimary === false || drag) return;
    event.preventDefault();
    const p = point(event), object = existing && (kind === "ball" ? world.ball : pot);
    const capture = document.body;
    try { capture.setPointerCapture(event.pointerId); } catch { return; }
    if (kind === "wand") singleIndex = null;
    drag = { kind, index, afterStop: retiring && kind === "wand", id: event.pointerId, capture, existing, start: p, point: p,
      offset: object ? { x: object.x - p.x, y: object.y - p.y } : { x: 0, y: 0 },
      samples: [], pressed: performance.now(), at: performance.now(), moved: false };
    if (object && kind === "ball") object.held = true;
    drag.returning = host.beginReturn(!existing, p);
    host.change();
  }
  function track(event) {
    const now = performance.now(), p = point(event), prev = drag.point;
    if (p.x === prev.x && p.y === prev.y) return;
    drag.moved ||= Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 5;
    drag.samples.push({ dx: p.x - prev.x, dy: p.y - prev.y, dt: (now - drag.at) / 1000, t: now });
    if (drag.samples.length > 100) drag.samples.shift();
    drag.at = now;
    drag.point = p;
  }
  function cancel() { finish(); }
  function finish(point) {
    if (!drag) return;
    const old = drag;
    drag = null;
    if (old.capture.hasPointerCapture(old.id)) old.capture.releasePointerCapture(old.id);
    if (old.kind === "ball" && world.ball) world.ball.held = false;
    const result = old.returning.finish(point);
    host.change();
    return result;
  }
  function up(event) {
    if (drag?.id !== event.pointerId || event.button !== 0) return;
    track(event);
    const { kind, index, existing, moved, samples, point: p, offset } = drag;
    const tap = kind === "wand" && !moved && performance.now() - drag.pressed < 500;
    const result = finish(p);
    if (kind === "wand") {
      if (tap && result === "cancel") single(index);
      return;
    }
    if (result === "cancel") return;
    if (!moved && existing && kind === "pot") {
      garden.react("tap", p, pot, performance.now());
      return;
    }
    if (result === "return") {
      send({ type: kind === "pot" ? "pack" : "stop" });
      return;
    }
    if (!inside(p, innerWidth, innerHeight)) return;
    const position = unit({ x: p.x + offset.x, y: p.y + offset.y });
    if (kind === "pot") send({ type: "place", ...position });
    else {
      const speed = window.PetPhysics.releaseVelocity(samples, performance.now());
      send({ type: "start", kind, index, ...position, ...speed });
    }
  }
  window.addEventListener("pointermove", e => {
    if (drag?.id === e.pointerId) { if (e.buttons & 1) track(e); else cancel(); }
  });
  window.addEventListener("pointerup", up);
  for (const type of ["pointercancel", "lostpointercapture"])
    window.addEventListener(type, e => { if (e.pointerId === drag?.id) cancel(); });
  window.addEventListener("blur", () => { singleIndex = null; cancel(); });
  window.addEventListener("keydown", event => {
    if (drag && event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
      event.stopImmediatePropagation();
      cancel();
    }
  }, true);
  function find(x, y) {
    if (!state) return null;
    if (window.petFoodDock?.hit(x, y)) return null;
    const { ball, bubbles } = world;
    if (ball && Math.hypot(x - ball.x, y - ball.y) <= ball.r) return "ball";
    const b = bubbles.findLast(item => Math.hypot(x - item.x, y - item.y) <= item.r);
    if (b) return b;
    if (pot) {
      const dx = Math.abs(x - pot.x), dy = pot.y - y;
      if ((dy >= -18 && dy <= 16 && dx <= 26) ||
          (pot.height > 15 && dy > 0 && dy < pot.height && dx < 24) ||
          (pot.height >= 26 && Math.hypot(dx, dy - pot.height) < (pot.height === 66 ? 27 : 17))) return "pot";
    }
    return null;
  }
  function down(event) {
    if (!state) return false;
    if (window.petFoodDock?.hit(event.clientX, event.clientY)) return true;
    const item = find(event.clientX, event.clientY);
    if (drag) return true;
    if (item === "ball" || item === "pot") begin(event, item, true);
    else if (item) world.pop(item, performance.now(), "user");
    return Boolean(item || drag || state.mode === "cursor");
  }
  // Observe the first resting frame. The deadline only wakes the observer,
  // the date and the amount of growth always come from the main process.
  function observe() {
    if (placing || observing || state.stages[state.flower] === 4 || Date.now() < checkAt) return;
    const request = observing = { type: "settled", owner: state.owner, session: state.session,
      revision: state.revision, index: state.flower };
    const midnight = new Date().setHours(24, 0, 0, 0);
    void api.playEvent(request).catch(() => false).then(ok => {
      if (observing !== request) return;
      observing = null;
      checkAt = ok ? midnight : Date.now() + 1500;
    });
  }
  function skipPaint(now) {
    return !state.mode && !drag && !effects.length && (pot ? fall.resting && now - lastFlower < 50 : used === 0);
  }
  function frame(box, now, dt, look, cursor) {
    if (!state) return false;
    if (!host.matches(state.owner)) { leavePlant(state); return false; }
    const { w, h } = box;
    const over = drag?.returning.move(drag.point);
    const holding = drag?.kind === "wand" && drag.moved && !over && inside(drag.point, w, h) &&
      !window.petFoodDock?.hit(drag.point.x, drag.point.y);
    startSingle();
    if (holding && !drag.gesture && !retiring && !starting) {
      drag.gesture = ++sequence;
      if (state.mode === "wand" && drag.index === state.selected.wand) window.petFoodDock.close();
      else send({ type: "start", kind: "wand", index: drag.index, gesture: drag.gesture });
    }
    const moving = drag && { x: drag.point.x + drag.offset.x, y: drag.point.y + drag.offset.y };
    if (state.pot) {
      const held = drag?.kind === "pot", floor = h - 20;
      const x = held ? clamp(moving.x, 34, w - 34) : plantX(state.pot.x, w);
      if (!held) {
        // One simulated body supplies the sprite, hit testing and collisions.
        fall.x = x;
        fall.y = fall.resting ? floor : clamp(fall.y, 96, floor);
        if (!fall.resting) {
          fall = window.PetPhysics.stepFlight(fall,
            { left: 34, right: w - 34, top: 96, floor }, dt, { bounce: false });
          if (fall.resting) garden.land(now);
        }
        if (fall.resting) observe();
      }
      // A quiet flower may repaint at 20 Hz. Never throttle its last falling
      // frame or a resize, otherwise the visible pot lags behind its hit box.
      if (fall.resting && (pot?.x !== x || pot?.y !== floor)) lastFlower = -Infinity;
      // Hold the displayed pose between paints. A saved bud may still be
      // opening from a sprout and must not catch bubbles in the air above it.
      if (!pot || !skipPaint(now)) {
        pot = garden.sample(state, now);
        pot.x = x;
        pot.y = held ? clamp(moving.y, 96, floor) : fall.y;
      }
    }
    world.update({ w, h, dt, now, pot: drag?.kind === "pot" ? null : pot });
    if (!state.mode) return false;
    if (pending) {
      owner = host.begin();
      pending = false;
      if (!owner) { send({ type: "stop" }); return false; }
    }
    if (!owner) return false;
    const near = host.controls(true, cursor);
    if (state.mode === "wand") {
      if (holding && !retiring && !starting && drag.index === state.selected.wand) {
        world.blow(art.wandPose(drag.point, w, h).ring, now, w, h);
      } else if (singleIndex !== null && !starting && !retiring) {
        const x = box.x + (box.x < w / 2 ? 1 : -1) * Math.min(135, w / 3);
        if (world.blow({ x, y: h * 0.62 }, now, w, h)) singleIndex = null;
      }
      if (!drag && !starting && singleIndex === null && !world.bubbles.length &&
          world.phase !== "charge" && world.phase !== "air" && !retiring) {
        send({ type: "stop" }, false);
      }
    }
    const pause = near && !holding && world.phase !== "air" && world.phase !== "charge";
    const motion = pause ? {} : world.seek(box, cursor, now, dt);
    host.move(owner, motion, look, now);
    return true;
  }
  function paint(now, box, cursor, opaque) {
    if (!state) return;
    if (owner) world.contact(opaque, box.x, inside(cursor, box.w, box.h) ? cursor : null, now);
    if (skipPaint(now)) return;
    lastFlower = now;
    used = 0;
    const { selected } = state;
    if (pot) garden.paint(state, pot, box, now);
    const { ball, bubbles } = world;
    if (ball && !ball.held) sprite(ball.x, ball.y, 54, c => art.ball(c, selected.ball, ball.spin));
    for (const b of bubbles) sprite(b.x, b.y, 62, c => art.bubble(c, b, selected.wand, now));
    if (drag?.kind === "ball") sprite(drag.point.x, drag.point.y, 54,
      c => art.ball(c, drag.index ?? selected.ball));
    effects = effects.filter(f => now - f.at < 540);
    for (const fx of effects) {
      const p = (now - fx.at) / 540, i = selected.wand;
      sprite(fx.x, fx.y, 124, c => {
        c.globalAlpha = 1 - p;
        for (let n = 0; n < 9; n++) {
          c.save(); c.rotate(n * Math.PI * 2 / 9); c.translate(0, -12 - 39 * p);
          if (fx.kind === "rainbow") art.star(c, 0, 0, 7, art.rainbow[n % 6], 4);
          else if (fx.kind === "pop") art.motif(c, i, 4, i === 3 ? art.rainbow[n % 6] : art.wands[i]);
          else if (fx.kind === "kick") art.spark(c, selected.ball);
          else art.star(c, 0, 0, 6, "#ffb63c", 4, "white");
          c.restore();
        }
      });
    }
    if (drag?.kind === "wand" && drag.moved && inside(drag.point, box.w, box.h)) {
      const pose = art.wandPose(drag.point, box.w, box.h);
      sprite(pose.x, pose.y, 54, c => art.wand(c, drag.index), true);
    }
    trim();
  }
  function interrupt({ keepPlant = false } = {}) {
    if (state?.mode) send({ type: "stop" }, false);
    if (!keepPlant) clear();
    else if (state) leavePlant(state);
  }
  return { frame, paint, find, down, ownerChanged, request, interrupt,
    get drawing() { return Boolean(state && (state.mode || state.pot || drag || singleIndex !== null || effects.length || used)); },
    get mode() { return state?.mode; },
    get dragging() { return !!drag; }, get active() { return Boolean(state); } };
};
