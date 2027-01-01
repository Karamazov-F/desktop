// One current plant, one reaction per gesture, no independent frame clock.
// Its durable shape is already committed before any unfurling starts.
"use strict";
window.createGardenScene = function ({ sprite, seedTarget }) {
  const art = window.PlayArt, { clamp } = window.PlayMotion;
  let reveal, hit, dew, landing, move, previous, face = 0, proximity = 0;
  function reset() {
    if (reveal?.flying || previous != null) seedTarget?.(false);
    reveal = hit = dew = landing = move = previous = null;
    face = proximity = 0;
  }
  function sync(old, next) {
    if (!next?.pot || old?.flower !== next.flower) reset();
    if (!next?.pot) return;
    if (next.change) {
      // A pot can settle just before midnight. Finish the first day's
      // motion before showing the next one, even with two separate replies.
      if (reveal && !reveal.flying && reveal.to === next.change.from) {
        reveal.to = next.change.to;
        reveal.seed = next.change.seed;
      } else {
        if (reveal?.flying) seedTarget(false);
        reveal = { ...next.change, at: performance.now() };
      }
    }
    if (next.drop && old?.pot) {
      // The last drawn sprite already follows the pointer at release.
      // Compare the two actual placements, including the height lifted.
      move = { dx: (next.drop.x - old.pot.x) * innerWidth, dy: (1 - next.drop.y) * innerHeight };
      landing = null;
    }
  }
  function land(now) {
    if (!move) return;
    landing = { at: now, dir: Math.sign(move.dx) || 1, force: Math.min(1, Math.hypot(move.dx, move.dy) / 260) };
    move = null;
  }
  function react(kind, point, pot, now) {
    if (!pot) return;
    const side = point.x < pot.x ? -1 : 1;
    if (kind === "dew") {
      // A large bubble can also pop both of its tiny halves on this leaf.
      // Keep the original outline for this burst.
      if (dew && !dew.touch && now - dew.at < 150 && point.r <= dew.r) return;
      dew = { at: now, side, x: point.x, y: point.y, r: point.r };
    } else {
      hit = { at: now, side, kind };
      if (kind === "tap" && pot.height >= 66) {
        dew = { at: now, side, x: pot.x, y: pot.y - pot.height, r: 25, touch: true };
      }
    }
  }
  function shine(x, y, radius, age) {
    sprite(x, y, 96, c => {
      const u = age / 1050;
      for (let j = 0; j < 12; j++) {
        c.rotate(Math.PI / 6);
        c.globalAlpha = Math.sin(Math.PI * clamp((u - j * .026) * 1.41, 0, 1));
        art.star(c, 0, -radius - 5 * u, 5.5, "#ffef8e", 4, "#9470ae");
      }
    });
  }
  function water(pot, stars, now) {
    if (!dew) return;
    const age = now - dew.at;
    if (age >= 1050) { dew = null; return; }
    if (stars) {
      shine(dew.touch ? pot.x : dew.x, dew.touch ? pot.y - pot.height : dew.y, dew.r, age);
    } else if (!dew.touch) {
      const u = age / 1050;
      const y = pot.y - pot.height + u * (pot.height - 6);
      sprite(pot.x + dew.side * (7 + 11 * Math.sin(u * Math.PI)), y, 26, c => {
        c.globalAlpha = Math.min(1, (1 - u) * 4);
        art.oval(c, 0, 0, 4, 5.6, "#81e5fa", "#307998", -.3 * dew.side, 1);
        art.oval(c, -1, -2, 1.6, 1.8, "white");
      });
    }
  }
  function sample(state, now) {
    const i = state.flower, stage = state.stages[i];
    if (!reveal) return art.plantPose(i, stage, state.growth?.[i]);
    const elapsed = now - reveal.at;
    const count = reveal.to - reveal.from;
    const stepMs = reveal.from === 0 ? 2150 : 1450;
    const part = Math.min(count - 1, Math.floor(Math.max(0, elapsed) / stepMs));
    const progress = clamp((elapsed - stepMs * part) / (stepMs - 220), 0, 1);
    reveal.age = elapsed - stepMs * count;
    return art.plantPose(i, stage, reveal.from + 1 + part, progress);
  }
  function flySeed(pot) {
    if (!reveal || reveal.age < 0) return;
    const { age } = reveal;
    if (reveal.seed != null && age < 1450) {
      const anchor = seedTarget(true);
      reveal.flying = true;
      if (anchor) {
        const u = Math.min(1, age / 1200), p = u * u * (3 - 2 * u);
        const x = pot.x + (anchor.x + 24 - pot.x) * p;
        const y = pot.y - 66 + (anchor.y + 24 - pot.y + 66) * p - 65 * Math.sin(Math.PI * p);
        sprite(x, Math.max(20, y), 46, c => {
          const scale = (1.08 + .35 * Math.sin(Math.PI * p)) * Math.min(1, (1 - u) * 6);
          c.scale(scale, scale); c.rotate(u * 3);
          art.oval(c, 0, 0, 15, 15, "#fff6c7dc"); art.seed(c, reveal.seed);
        }, true);
      }
    } else {
      if (reveal.flying) seedTarget(false, true);
      reveal = null;
    }
  }
  function paint(state, pot, box, now) {
    const dt = previous == null ? 1 : clamp((now - previous) / 1000, 0, .15);
    previous = now;
    const dx = box.x == null ? 0 : box.x - pot.x;
    const near = box.x != null && Math.hypot(dx, box.y - pot.y) < box.size * .7 + 65;
    face += (clamp(dx / 100, -1, 1) - face) * (1 - Math.exp(-dt * 6));
    proximity += (Number(near) - proximity) * (1 - Math.exp(-dt * (near ? 5 : 2)));
    const index = state.flower, hour = new Date().getHours();
    const age = hit ? now - hit.at : Infinity;
    const options = { night: hour >= 18 || hour < 6, face, proximity, petSide: dx < 0 ? -1 : 1,
      pin: state.pin, mirrorPin: pot.x > box.w - 46, side: hit?.side, shape: pot,
      age: hit?.kind === "tap" || index === 1 ? age : Infinity,
      land: landing ? now - landing.at : Infinity, dir: landing?.dir, force: landing?.force,
      sway: age < 500 ? hit.side * .19 * Math.sin(age / 44) * (1 - age / 500) : 0 };
    flySeed(pot);
    sprite(pot.x, pot.y - 38, 154, c => {
      c.translate(0, 38);
      art.pot(c, index, state.stages[index], now, options);
      if (hit?.kind === "impact" && age < 640) {
        for (const d of [-1,1]) {
          const u = age / 640;
          c.globalAlpha = 1 - u;
          art.oval(c, d * (12 + u * 19), -10 - 21 * Math.sin(Math.PI * u), 3.5, 6, "#94d367", "#386449", d * u * 5, 1);
        }
      }
    });
    water(pot, index === 5 && pot.height === 66, now);
  }
  return { sync, reset, land, react, sample, paint };
};
