(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./pet-motion"));
  else root.PetTransitionSmoke = factory(root.PetPhysics);
})(globalThis, function ({ SMOKE_COVER_MS, SMOKE_CLEAR_MS }) {
  // A port of the approved demo "C 星点「噗」" (docs/decisions/2026-12-10-wallpaper-transition-smoke-jump.md),
  // as the demo page recorded it on 12-10: the same puff layout, colours, shading and time curves. The wallpaper layer draws the cloud, the
  // gold ring and the stars; the pet layer draws only white puffs, at the same size, colours and timing.
  const TAU = Math.PI * 2;
  const FACE = "#FFFFFF";
  const SHADE = "#F5E1CF";
  const GOLD = "#F2B84B";
  const COLORS = ["#D96832", GOLD, "#F7A35C", "#FFE6A8", "#E9824A"];
  // The cloud runs 2.2 times faster than the ring and the stars.
  const CLOUD_SPEED = 2.2;
  const CLOUD = { popLen: 0.22, back: 2.6, endBase: 0.42, endSpread: 0.22, shrink: 0.4, boil: 0.03, drift: 0.4 };
  // The last star fades at 1.11 s.
  const SMOKE_TOTAL_MS = 1110;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const easeOut = t => 1 - (1 - t) ** 3;
  const easeIn = t => t * t * t;
  function easeOutBack(t, s) { t = clamp(t, 0, 1); const c = s + 1; return 1 + c * (t - 1) ** 3 + s * (t - 1) ** 2; }
  function rnd(seed, i, n) { // deterministic 0..1
    let h = (seed * 374761393 + i * 668265263 + n * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
    return ((h >>> 0) % 100000) / 100000;
  }

  // A cumulus: big bumps on top, a flatter bottom row, full sides. Positions in rx/ry units, radii in S.
  function cartoonPuffs(seed) {
    const rows = [
      { y: 0.64, xs: [-0.8, -0.48, -0.16, 0.16, 0.48, 0.8], r: 0.38 },
      { y: 0.14, xs: [-0.86, -0.5, 0, 0.5, 0.86], r: 0.44 },
      { y: -0.42, xs: [-0.66, -0.22, 0.24, 0.68], r: 0.48 },
      { y: -0.8, xs: [-0.32, 0.3], r: 0.34 },
    ];
    const puffs = [];
    let i = 0;
    for (const [ri, row] of rows.entries()) for (const x0 of row.xs) {
      const j = n => rnd(seed, i, n) - 0.5;
      const crown = ri >= 2 ? 1 + 0.25 * (1 - Math.abs(x0)) : 1;
      puffs.push({ x: x0 + j(1) * 0.1, y: row.y + j(2) * 0.08, r: row.r * crown * (1 + j(3) * 0.22), i,
        core: false, delay: 0.02 + 0.11 * Math.hypot(x0, row.y) / 1.1 + 0.03 * (j(4) + 0.5), phase: rnd(seed, i, 5) * TAU });
      i++;
    }
    for (const [x, y, r] of [[-0.36, 0.1, 0.58], [0.34, 0.06, 0.58], [0, -0.1, 0.62]]) {
      puffs.push({ x, y, r, i: i++, core: true, delay: 0, phase: i });
    }
    return puffs.sort((a, b) => a.y - b.y); // lower puffs overlap upper ones
  }
  const WALLPAPER_PUFFS = cartoonPuffs(19);
  // The pet layer's cloud: three puffs about the size of one big puff.
  const PET_PUFFS = [{ x: -0.55, y: 0.05, r: 1.0 }, { x: 0.55, y: 0.05, r: 1.0 }, { x: 0, y: -0.25, r: 1.05 }]
    .map((p, i) => ({ ...p, i: 90 + i, core: true, delay: 0, phase: 1.3 * i }));
  // When each puff starts to shrink, fixed by its seed.
  for (const p of [...WALLPAPER_PUFFS, ...PET_PUFFS]) p.endAt = CLOUD.endBase + (p.core ? 0.08 : 0) + CLOUD.endSpread * rnd(77, p.i, 4);

  // One circle record per puff. Drawing reuses one pool per layer: no allocation per frame.
  const pool = puffs => puffs.map(() => ({ x: 0, y: 0, r: 0 }));
  const WALLPAPER_POOL = pool(WALLPAPER_PUFFS);
  const PET_POOL = pool(PET_PUFFS);

  // Writes the visible puffs' circles at cloud time u into out; returns how many.
  function puffList(puffs, u, g, out) {
    const { popLen, back, shrink, boil, drift } = CLOUD;
    const S = g.S, k = g.k ?? 1;
    let n = 0;
    for (const p of puffs) {
      if (u < p.delay) continue;
      const pop = easeOutBack((u - p.delay) / popLen, back);
      const q = clamp((u - p.endAt) / shrink, 0, 1);
      const b = 1 + boil * Math.sin(u * 8 + p.phase);
      const s = pop * (1 - easeIn(q)) * b;
      if (s <= 0.01) continue;
      const d = 1 + drift * easeOut(q), o = out[n++];
      o.x = g.cx + (p.x * g.rx + boil * 60 * Math.sin(u * 3 + p.phase)) * d;
      o.y = g.cy + p.y * g.ry * d - 0.12 * S * easeOut(q) - 0.05 * S * u;
      o.r = p.r * S * s * k;
    }
    return n;
  }

  function circle(c, x, y, r) { c.beginPath(); c.arc(x, y, Math.max(0, r), 0, TAU); c.fill(); }

  // Per puff: a shade crescent, then its face.
  function paintCloud(c, list, n) {
    for (let i = 0; i < n; i++) {
      const p = list[i];
      c.fillStyle = SHADE; circle(c, p.x, p.y, p.r);
      c.fillStyle = FACE; circle(c, p.x - p.r * 0.12, p.y - p.r * 0.16, p.r * 0.84);
    }
  }

  function drawStar(c, x, y, s, rot) {
    c.save(); c.translate(x, y); c.rotate(rot); c.beginPath();
    for (let k = 0; k < 8; k++) {
      const rr = k % 2 ? s * 0.32 : s, a = k * Math.PI / 4;
      const px = Math.cos(a) * rr, py = Math.sin(a) * rr;
      if (k === 0) c.moveTo(px, py); else c.quadraticCurveTo(0, 0, px, py);
    }
    c.closePath(); c.fill(); c.restore();
  }

  // The stars' and dots' fixed draws (seed 29), made once.
  const SPARKS = Array.from({ length: 30 }, (_, i) => {
    const r = n => rnd(29, i, n), star = i < 16;
    return { i, star, born: 0.06 + 0.05 * r(1), life: 0.6 + 0.4 * r(2), angle: (i / 30) * TAU + r(3) * 0.4,
      speed: 0.9 + 0.9 * r(4), size: star ? 0.13 + 0.08 * r(5) : 0.03 + 0.02 * r(5), spin: r(6) - 0.5, tilt: r(7),
      color: COLORS[i % COLORS.length] };
  });

  // A thin ring that leaves the cloud's edge, then stars and dots shot out from it.
  function drawSparks(c, g, u) {
    const S = g.S;
    const rk = clamp((u - 0.1) / 0.32, 0, 1);
    if (rk > 0 && rk < 1) {
      c.strokeStyle = GOLD; c.globalAlpha = 0.9 * (1 - rk); c.lineWidth = Math.max(1, S * 0.025 * (1 - rk));
      c.beginPath();
      c.ellipse(g.cx, g.cy, g.rx * (1.12 + 0.45 * easeOut(rk)), g.ry * (1.15 + 0.45 * easeOut(rk)), 0, 0, TAU);
      c.stroke();
      c.globalAlpha = 1;
    }
    for (const p of SPARKS) {
      const age = u - p.born, life = p.life;
      if (age < 0 || age > life) continue;
      const a = p.angle, v = p.speed * S;
      const k = (1 - Math.exp(-3.4 * age)) / 3.4;
      const x = g.cx + Math.cos(a) * (g.rx * 0.95 + v * k * 1.2);
      const y = g.cy + Math.sin(a) * (g.ry * 0.95 + v * k * 0.8) + 0.4 * S * age * age;
      const fade = 1 - smooth(0.5 * life, life, age);
      const tw = 0.7 + 0.3 * Math.sin(age * 28 + p.i * 2);
      const size = p.size * S * tw * (1 - 0.4 * age / life);
      c.globalAlpha = fade; c.fillStyle = p.color;
      if (p.star) drawStar(c, x, y, size, age * 4 * p.spin + p.tilt);
      else circle(c, x, y, size);
    }
    c.globalAlpha = 1;
  }

  function union(rects) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const rect of rects) {
      const { left, top, right, bottom } = rect ?? {};
      if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return null;
      x0 = Math.min(x0, left); y0 = Math.min(y0, top);
      x1 = Math.max(x1, right); y1 = Math.max(y1, bottom);
    }
    const w = x1 - x0, h = y1 - y0;
    return w > 0 && h > 0 && Number.isFinite(w + h) ? { x0, y0, x1, y1 } : null;
  }

  // Around the switch the cloud must hide every pixel of the box: one 60 Hz frame either side.
  const COVER_AGES = [-17, -8, -1, 0, 8, 17].map(dt => SMOKE_COVER_MS + dt);
  const EDGE = 1.5; // antialiased rim of a puff, in canvas units
  const GRID = 48;

  // The least puff scale (at least 1) that leaves no point of the box outside
  // the puffs at the switch. Puff centres do not depend on the scale.
  function coverScale(puffs, g, { x0, y0, x1, y1 }) {
    const circles = COVER_AGES.map(age => {
      const out = pool(puffs);
      return out.slice(0, puffList(puffs, age / 1000 * CLOUD_SPEED, { ...g, k: 1 }, out));
    });
    let k = 1;
    for (let i = 0; i <= GRID; i++) for (let j = 0; j <= GRID; j++) {
      const x = x0 + (x1 - x0) * i / GRID, y = y0 + (y1 - y0) * j / GRID;
      for (const list of circles) {
        let need = Infinity;
        for (const p of list) need = Math.min(need, (Math.hypot(x - p.x, y - p.y) + EDGE) / p.r);
        k = Math.max(k, need);
      }
    }
    return k;
  }

  // The cloud's ellipse around the visible body, as the demo's smokeGeo. Puffs
  // grow only for a body the demo's layout would leave partly uncovered.
  function cloudGeometry(box, puffs) {
    const { x0, y0, x1, y1 } = box;
    const hw = (x1 - x0) / 2, hh = (y1 - y0) / 2;
    const rx = hw * 1.06, ry = hh * 1.1;
    const g = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 - hh * 0.04, rx, ry, S: Math.sqrt(rx * ry) };
    return { ...g, k: coverScale(puffs, g, box) };
  }

  // Each group is in its own canvas coordinates, with the same linear unit.
  // Supply the alpha bounds of each picture that can be visible at the handoff.
  // For a single layer, omit petBounds. The wallpaper cloud covers the pet's
  // projected bounds as well.
  function prepare({ wallpaperBounds = [], petBounds, petInWallpaperBounds = [] } = {}) {
    const wallpaper = union([...wallpaperBounds, ...petInWallpaperBounds]);
    const pet = petBounds && union(petBounds);
    if (!wallpaper || (petBounds && !pet)) return null;
    return { wallpaper: cloudGeometry(wallpaper, WALLPAPER_PUFFS), pet: pet ? cloudGeometry(pet, PET_PUFFS) : null };
  }

  // Paint after the character on its own surface.
  function draw(ctx, geometry, layer, age) {
    const wall = layer === "wallpaper", g = (wall || layer === "pet") && geometry?.[layer];
    if (!g || !Number.isFinite(g.cx) || !Number.isFinite(g.cy) || !Number.isFinite(g.rx) || !Number.isFinite(g.ry) ||
        !Number.isFinite(g.S) || !Number.isFinite(g.k) || !(age >= 0 && age < (wall ? SMOKE_TOTAL_MS : SMOKE_CLEAR_MS))) return;
    const u = age / 1000, circles = wall ? WALLPAPER_POOL : PET_POOL;
    ctx.save();
    ctx.globalAlpha = 1;
    paintCloud(ctx, circles, puffList(wall ? WALLPAPER_PUFFS : PET_PUFFS, u * CLOUD_SPEED, g, circles));
    if (wall) drawSparks(ctx, g, u);
    ctx.restore();
  }

  function drawDust(ctx, foot, width, age) {
    if (!(age >= 0 && age < 230)) return;
    const t = age / 230;
    ctx.save();
    ctx.globalAlpha *= 0.72 * (1 - t);
    ctx.fillStyle = SHADE;
    for (let i = -3; i <= 3; i++) {
      ctx.beginPath();
      ctx.arc(foot.x + i * width * (0.1 + 0.15 * t), foot.y - width * t * (0.12 + 0.02 * (i % 2)),
        width * (0.025 + 0.017 * t), 0, TAU);
      ctx.fill();
    }
    ctx.restore();
  }

  return { prepare, draw, drawDust, SMOKE_TOTAL_MS };
});
