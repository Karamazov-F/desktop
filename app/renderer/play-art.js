// Artwork is drawn in local DIP, with the same paths for the shelf and the live objects.
window.PlayArt = (() => {
  "use strict";
  const tau = 2 * Math.PI;
  const ink = "#593d47", cream = "#fff5d8";
  const balls = ["#ff744c", "#cdd94a", "#63bb73", "#9284e7", "#72d9ed"];
  const wands = ["#4fbcc7", "#f681a8", "#7069ce", "#ff9259", "#85caff"];
  const flowers = ["#ffbb2e", "#fdfcf3", "#89fff1", "#ffa3b4", "#e980ae", "#9480ff"];
  const rainbow = ["#ff747e", "#ffbf5a", "#f6eb76", "#6dd79f", "#70d8ff", "#ab8aff"];
  function path(c, color, stroke, width = 1.8) {
    if (color) { c.fillStyle = color; c.fill(); }
    if (stroke) { c.strokeStyle = stroke; c.lineWidth = width; c.stroke(); }
  }
  function oval(c, x, y, rx, ry, color, line, tilt = 0, width) {
    c.beginPath(); c.ellipse(x, y, rx, ry, tilt, 0, tau); path(c, color, line, width);
  }
  function star(c, x, y, r, color, count = 5, stroke = null) {
    c.beginPath();
    for (let j = 0; j < count * 2; j++) {
      const a = j * Math.PI / count, l = j % 2 ? r * 0.45 : r;
      c.lineTo(x + Math.sin(a) * l, y - Math.cos(a) * l);
    }
    c.closePath(); path(c, color, stroke, 1.2);
  }
  function line(c, points, color, width) {
    c.beginPath();
    for (const [x, y] of points) c.lineTo(x, y);
    path(c, null, color, width);
  }
  function radial(c, n, draw) {
    c.save();
    for (let i = 0; i < n; i++) { draw(i); c.rotate(tau / n); }
    c.restore();
  }
  function ball(c, i, spin = 0) {
    c.save(); c.rotate(spin);
    const grad = c.createRadialGradient(-7, -9, 0, 0, 0, 22);
    grad.addColorStop(0, cream); grad.addColorStop(0.62, balls[i]);
    grad.addColorStop(1, ["#da423d", "#7ca452", "#228555", "#5345ac", "#398fcc"][i]);
    oval(c, 0, 0, 19, 19, grad, ink);
    c.save(); c.clip();
    if (i === 0) {
      line(c, [[-20, -1], [20, 6]], cream, 7);
      star(c, 4, 3, 6, "#ffb335", 5, "#ae4a30");
    } else if (i === 1) {
      for (const s of [-1, 1]) oval(c, s * 21, 0, 14, 21, null, cream, 0.32, 3);
    } else if (i === 2) {
      for (let j = -2; j <= 2; j++) {
        const x = j * 7;
        line(c, [[x / 2, -19], [x, -10], [x - 1.6, -4], [x + 1, 4], [x, 10], [x / 2, 19]], "#246844", 3);
      }
    } else if (i === 3) {
      star(c, 6, -6, 7, "#ffe792"); star(c, -8, 5, 3, "#fff9ce", 4);
    } else {
      line(c, [[-18, 5], [-8, -11], [10, -10], [18, 4], [0, 18], [-18, 5], [18, 4]], "#d7ffff", 1.5);
      line(c, [[-8, -11], [0, 18], [10, -10]], "#e8faff", 1.5);
    }
    c.restore();
    if (i === 3) {
      c.beginPath(); c.ellipse(0, 0, 24, 6, -0.42, -0.45, Math.PI + 0.38);
      path(c, null, "#ffc465", 3.5);
    }
    c.restore();
    oval(c, -8, -11, 4, 2.4, "#ffffffcd", null, -0.55);
  }
  function spark(c, i) {
    if (i === 1) oval(c, 0, 0, 3, 6, balls[i], cream, 0.45, 1.2);
    else if (i === 2) oval(c, 0, 0, 2.5, 4, ink, "#ff7d7c", 0.4, 2);
    else if (i === 3) {
      oval(c, 0, 0, 4, 4, balls[i]);
      oval(c, 0, 0, 7, 2, null, "#ffc465", -0.5, 1.6);
    } else star(c, 0, 0, 6, balls[i], i === 4 ? 4 : 5, "white");
  }
  function motif(c, i, r, color) {
    if (i === 1) {
      radial(c, 5, () => oval(c, 0, -r * 0.52, r * 0.34, r * 0.54, color));
      oval(c, 0, 0, r * 0.26, r * 0.26, cream);
    } else if (i === 4) {
      radial(c, 6, () => {
        line(c, [[0, 0], [0, -r]], color, 1.6);
        line(c, [[-r / 3, -r * 0.85], [0, -r / 2], [r / 3, -r * 0.85]], color, 1.4);
      });
    } else if (i === 2) star(c, 0, 0, r, color);
    else oval(c, 0, 0, r, r, null, color, 0, 2);
  }
  const tilt = 0.55;
  function wandPose(point, w, h) {
    const x = Math.max(24, Math.min(w - 24, point.x + 9));
    const y = Math.max(24, Math.min(h - 24, point.y - 15));
    return { x, y, ring: { x: x + 7 * Math.sin(tilt), y: y - 7 * Math.cos(tilt) } };
  }
  function wand(c, i) {
    c.rotate(tilt);
    const color = wands[i];
    line(c, [[0, 4], [0, 20]], ink, 8); line(c, [[0, 4], [0, 20]], color, 5);
    oval(c, 0, -7, 12, 12, "#b8effd66", ink, 0, 5);
    for (let n = 0; n < 6; n++) {
      c.beginPath(); c.arc(0, -7, 12, n * tau / 6, (n + 1) * tau / 6);
      path(c, null, i === 3 ? rainbow[n] : color, 3);
    }
    c.translate(10, -13);
    motif(c, i, 6, i === 2 ? "#ffcb54" : i === 4 ? "#57b0f6" : color);
  }
  function bubble(c, b, i, time) {
    const color = b.rainbow || i === 3 ? rainbow[Math.floor(time / 200) % 6] : wands[i];
    const g = c.createRadialGradient(0, 0, 0, 0, 0, b.r);
    g.addColorStop(0, "#ffffff12"); g.addColorStop(0.7, color + "40"); g.addColorStop(1, color + "b9");
    oval(c, 0, 0, b.r - 1, b.r - 1, g, color);
    c.beginPath(); c.arc(0, 0, b.r * 0.72, 3.6, 4.7); path(c, null, "white", 2.5);
    oval(c, -b.r * 0.78, 0, 1.8, 1.8, cream);
    c.translate(b.r * 0.43, b.r * 0.36);
    motif(c, i, b.r * 0.25, i === 2 ? "#ffdd77" : "white");
  }
  // Live pot, tiles and replay share these paths. Step is the silhouette,
  // stage is the player-facing name. Sunflowers skip the intermediate poses.
  const heights = [15, 26, 33, 39, 45, 51, 55, 59, 62, 66];
  const pose = (index, step) => index === 0 ? [0, 1, 4, 7, 9][step] : step;
  // Static thumbnails and the live plant share the same stem interpolation.
  function plantPose(index, stage, step = index ? [0, 1, 4, 7, 9][stage] : stage, progress = 1) {
    const n = pose(index, step), p = ease(progress);
    const before = heights[pose(index, Math.max(0, step - 1))];
    const h = before + (heights[n] - before) * p;
    const height = n === 1 ? 9 + (h - 9) * ease((p - .25) / .75) : h;
    return { n, p, height, step, progress };
  }
  const unit = x => Math.min(1, Math.max(0, x));
  const ease = x => unit(x) ** 2 * (3 - 2 * unit(x));
  const sprig = "#326350";
  function seed(c, i) {
    if (i === 1) {
      line(c, [[-3, 5], [1, -7]], "#76503c", 1.8);
      for (let k = -2; k <= 2; k++) {
        line(c, [[0, -3], [k * 4, -10 + k * k]], "#aa8766", 1.5);
        oval(c, k * 4, -10 + k * k, 3.5, 3, "#fffdf3", "#ab8462", 0, 1);
      }
    }
    if (i === 5) star(c, 0, 0, 10, flowers[i], 5, ink);
    else oval(c, 0, 0, i === 1 ? 4 : 6, 9, ["#844c30", "#f1be65", "#73dacc", "#ffa8a9", "#de738d"][i], ink, .5);
    oval(c, -1, -2, 1.5, i ? 2 : 5, cream, null, .5);
  }
  function floret(c, i, time, miniature = false) {
    if (i === 1) {
      radial(c, miniature ? 9 : 17, j => {
        const lift = miniature || j !== 1 ? 0 : 2 + 2 * Math.sin(time / 450);
        line(c, [[0, 0], [0, -16 - lift]], "#986c49", miniature ? 3 : 1.3);
        oval(c, 0, -17 - lift, miniature ? 6 : 4.6, 5, "#fffef8", "#987256", 0, miniature ? 2 : 1);
      });
    } else if (i === 5) {
      star(c, 0, 0, 24, flowers[i], 5, ink); star(c, 0, 0, 15, "#ffe889");
    } else if (i === 4) {
      radial(c, miniature ? 7 : 15, j => {
        line(c, [[0, 0], [0, -16]], "#a6366d", miniature ? 8 : 4);
        oval(c, 0, -15 - j % 2 * 2, miniature ? 6 : 3.9, 4.5, j % 2 ? "#ff96b3" : "#f778ad", "#a54364", 0, 1);
      });
    } else {
      const n = [12, 0, 7, 5][i];
      radial(c, miniature && i === 0 ? 9 : n, j => {
        const width = i === 3 ? 10 : 6;
        oval(c, 0, -13, width, 10, i === 0 && j % 2 ? "#ffda5b" : flowers[i], ink, 0, miniature ? 2.4 : 1.5);
        if (!miniature) oval(c, -1, -17, width * .4, 3, "#fffbea93");
      });
    }
    const r = i === 0 ? 12 : 6;
    oval(c, 0, 0, r, r, i === 0 ? "#91502e" : "#ffe49b", ink, 0, 1.5);
    if (i === 0 && !miniature) {
      for (const d of [-1, 1]) oval(c, d * 4, -2, 1.4, 2, cream);
      line(c, [[-2.7, 2], [0, 4], [2.7, 2]], cream, 1.4);
    }
  }
  function pin(c, i, time) {
    c.save(); c.translate(18, -8); c.rotate(.63 + .04 * Math.sin(time / 550));
    line(c, [[0, 0], [0, -26]], ink, 4.8);
    line(c, [[0, 0], [0, -26]], "#f8c98b", 2.1);
    c.translate(0, -27); c.scale(.425, .425);
    floret(c, i, 0, true);
    c.restore();
  }
  function leaf(c, i, k, side, fold, size) {
    c.save(); c.scale(side * size, size);
    c.rotate(-.33 - .15 * k - fold * 1.05);
    const tint = k ? "#a8d96b" : "#75bd69";
    if (i === 4) {
      line(c, [[0, 0], [22, 0]], sprig, 2);
      for (let j = 0; j < 4; j++) {
        const angle = .93 - .8 * ease(fold * 2 - j * .32);
        for (const d of [-1, 1]) oval(c, 5 + j * 5, d * Math.sin(angle) * 4, 5, 2.5, tint, sprig, d * angle, 1.1);
      }
    } else if (i === 1) {
      c.beginPath();
      for (const [x,y] of [[0,0],[5,-6],[8,-3],[12,-8],[15,-4],[24,-4],[19,3],[15,2],[13,6],[10,4],[6,7],[0,0]]) c.lineTo(x,y);
      path(c, tint, sprig, 1.5);
    } else if (i === 5) {
      line(c, [[0, 0], [10, 0]], sprig, 3);
      star(c, 13, 0, 10, tint, 5, sprig);
    } else {
      c.beginPath(); c.moveTo(0, 0);
      c.bezierCurveTo(4, -9, 14, -11, 22, -4);
      c.quadraticCurveTo(16, 11, 0, 0);
      path(c, i === 2 ? "#3ba892" : tint, sprig, 1.7);
    }
    if (i !== 4) line(c, [[1, 0], [14, -2]], i === 2 ? "#9bfff1" : "#58925c", i === 2 ? 2 : 1.2);
    c.restore();
  }
  function head(c, i, n, p, time, o) {
    if (n < 6) return;
    c.save();
    if (i === 0) c.rotate(.26 * o.face);
    if (n < 9 || p < 1) {
      const ball = n >= 8 ? 1 : n === 7 ? p : i === 0 ? p : 0;
      const bud = n === 6 || (i === 0 && n === 7) ? p : 1;
      const loosen = n === 8 ? p : n === 9 && i ? 1 : 0;
      c.save(); c.scale(bud, bud);
      for (const d of [-1, 1]) {
        oval(c, d * (4 + loosen * 8), -3, 5, 10, flowers[i], ink, d * (.08 + loosen * .8), 1.5);
      }
      oval(c, 0, -4, 6 + ball * 6, 11 + 2 * ball, ball ? flowers[i] : "#92c264", ink);
      oval(c, -3, -9, 2, 4, "#fff9ddac", null, .4);
      for (const d of [-1, 1]) oval(c, d * 5, 2, 4, 9, "#73bf67", sprig, d * .84);
      c.restore();
    }
    if (n === 9 && p > 0) {
      c.save();
      if (i === 2 && (o.night || o.lamp)) {
        const halo = c.createRadialGradient(0, 0, 6, 0, 0, 42);
        halo.addColorStop(0, "#abfffaff"); halo.addColorStop(.55, "#54eddfbc"); halo.addColorStop(1, "#46dcee00");
        c.save(); c.globalAlpha = o.night ? .84 + .15 * Math.sin(time / 680) : o.lamp;
        oval(c, 0, 0, 42, 42, halo); c.restore();
      }
      const open = p * (1 + .15 * Math.sin(p * Math.PI));
      c.scale(open * (i === 1 ? 1 - .45 * o.scatter : 1), open * (i === 1 ? 1 - .45 * o.scatter : 1));
      c.rotate((1 - p) * -.75);
      floret(c, i, time);
      c.restore();
    }
    c.restore();
  }
  function accents(c, i, time, o, h) {
    const a = o.age, sign = o.side;
    if (i === 1 && a < 1750) {
      for (let j = 0; j < 6; j++) {
        const u = unit((a - j * 42) / 1450);
        c.save(); c.globalAlpha = Math.sin(Math.PI * Math.sqrt(u));
        c.translate(sign * (12 + u * (25 + 4 * j)), -h - 7 - Math.sin(Math.PI * u) * (12 + 4 * j) + u * (j - 2) * 10);
        c.rotate(.32 * sign + .5 * Math.sin(u * 8 + j)); c.scale(.52, .52);
        seed(c, 1); c.restore();
      }
    } else if (i === 3 || i === 5) {
      const dropping = i === 3;
      for (let j = 0; j < (dropping ? 2 : 5); j++) {
        const p = (time / 4200 + j / (dropping ? 2 : 5)) % 1;
        const x = Math.sin(j * 14 + p * 4) * 30;
        c.save(); c.globalAlpha = Math.sin(p * Math.PI);
        if (dropping) oval(c, x, -h + p * 64, 3, 5, "#ffb8cf", "#ba4860", p * 6, .8);
        else star(c, x, -h + 32 - p * 69, 4, "#ffe57e", 4, "#925ca2");
        c.restore();
      }
      if (dropping && o.land < 1700) for (let j = 0; j < 2 + Math.round(5 * o.force); j++) {
        const p = unit((o.land - j * 55) / 1350);
        c.save(); c.globalAlpha = Math.sin(Math.PI * Math.sqrt(p));
        oval(c, o.dir * (p * (12 + o.force * 36) + Math.sin(6 * p + j) * 13),
          -h + p * 72 - j * 3, 3.5, 6, "#ffb3c7", "#bc5572", p * 7 + j, 1);
        c.restore();
      }
    }
  }
  function pot(c, index, stage, time, options = {}) {
    const o = { face: 0, progress: 1, age: Infinity, side: 1, sway: 0, proximity: 0, land: Infinity, ...options };
    const { n, p, height: h } = o.shape ?? plantPose(index, stage, o.step, o.progress);
    oval(c, 0, 18, 29, 4, "#47293d30");
    c.beginPath(); c.moveTo(-24, -9); c.lineTo(24, -9); c.lineTo(19, 14);
    c.quadraticCurveTo(0, 23, -19, 14); c.closePath(); path(c, "#ed925c", ink, 2.5);
    line(c, [[-19, 0], [-16, 12], [-9, 14]], "#ffc08c", 2.5);
    oval(c, 0, -7, 27, 10, "#ffb886", ink, 0, 2.3);
    oval(c, 0, -8, 22, 6, "#755040");
    for (const s of [-1, 1]) {
      oval(c, 8 * s, 8, 1.7, 2.2, ink);
      oval(c, 13 * s, 10.5, 2.6, 1.4, "#ffd2aa");
    }
    line(c, [[-3, 9], [0, 11.5], [3, 9]], ink, 1.6);
    if (o.pin != null) {
      c.save();
      if (o.mirrorPin) c.scale(-1, 1);
      pin(c, o.pin, time);
      c.restore();
    }
    if (!n || (n === 1 && p < .65)) {
      const crack = n ? ease(p * 2.4) : 0;
      if (crack < .8) {
        c.save(); c.translate(0, -13 - 4 * crack); c.rotate(-.6); c.scale(.8, .8); seed(c, index);
        if (crack) line(c, [[-6, 0], [0, -2], [-1, 2], [6, -1]], cream, 2);
        c.restore();
      }
      for (const d of [-1, 1]) {
        oval(c, d * (7 + 6 * crack), -10 - Math.sin(Math.PI * crack) * 5, 4, 2, "#ae7352");
        if (crack) oval(c, d * (4 + 8 * crack), -14, 2, 4, "#ecbd84", ink, d * crack, 1);
      }
      if (!n || p < .25) return;
    }
    o.scatter = index === 1 ? Math.sin(Math.PI * unit(o.age / 1750)) : 0;
    o.lamp = index === 2 ? Math.min(ease(o.age / 400), 1 - ease((o.age - 1500) / 800)) : 0;
    c.save(); c.translate(0, -9); c.rotate(o.sway);
    const stem = h - 9;
    const x = index === 0 ? o.face * (n >= 4 ? 8 : 3) : index === 3 && n >= 5 ? -6 : 0;
    const branch = [[0, 0], [x * .25, -stem * .56], [x, -stem]];
    line(c, branch, sprig, 5); line(c, branch, "#91cb74", 2.5);
    if (index === 3 && n >= 4) {
      c.save(); c.translate(0, -stem * .47);
      const span = n === 4 ? p * 11 : 11 + 7 * (n === 5 ? p : 1);
      line(c, [[0, 0], [span, -span * .9]], "#764b42", 3);
      oval(c, span, -span * .9, 4, 6, flowers[3], ink, .6, 1.3);
      c.restore();
    }
    for (let k = 0; k < (n >= 3 ? 2 : 1); k++) for (const side of [-1,1]) {
      const base = n <= 2 ? .83 : n === 3 && !k ? .83 - .58 * p : .25;
      c.save(); c.translate(x * .24, -stem * (base + k * .36));
      if (n >= 5 && k) c.rotate(-side * .43 * (n === 5 ? p : n === 6 ? 1 - p : 0));
      const delay = side === o.side ? 0 : 310;
      const fold = index === 4 ? Math.max(o.petSide === side ? o.proximity : .45 * ease((o.proximity - .7) / .3),
        ease((o.age - delay) / 430) - ease((o.age - delay - 1050) / 1050)) : o.lamp;
      if (index === 0) c.rotate(o.face * .2);
      if (o.lamp) c.translate(side * o.lamp * (15 + 4 * k), -o.lamp * (14 - 4 * k));
      const size = n === 1 ? .73 * ease((p - .34) / .66) : n === 3 && k ? p * .65 :
        n === 4 && k ? .65 + .38 * p : n === 5 && k ? 1.05 : 1;
      if (size > 0) leaf(c, n >= 2 ? index : 0, k, side, fold, size);
      c.restore();
    }
    c.translate(x, -stem);
    head(c, index, n, p, time, o);
    if (n === 9 && o.lamp) {
      // Two cupped leaves in front of the glow keep the lamp legible on white.
      c.save(); c.globalAlpha = o.lamp;
      for (const side of [-1, 1]) {
        c.save(); c.scale(side, 1);
        c.beginPath(); c.moveTo(0, 22);
        c.quadraticCurveTo(16, 9, 23, -7); c.quadraticCurveTo(29, 23, 0, 22);
        path(c, "#57d3b5", sprig, 1.6);
        line(c, [[5, 21], [17, 14], [21, 5]], "#dbfff6", 1.5);
        c.restore();
      }
      c.restore();
    }
    c.restore();
    if (n === 9 && p === 1) accents(c, index, time, o, h);
  }
  function draw(canvas, size, paint) {
    const scale = Math.min(2, window.devicePixelRatio || 1);
    const side = Math.round(size * scale);
    if (canvas.width !== side) { canvas.width = canvas.height = side; canvas.style.width = canvas.style.height = size + "px"; }
    const c = canvas.getContext("2d");
    c.setTransform(scale, 0, 0, scale, side / 2, side / 2);
    c.clearRect(-size / 2, -size / 2, size, size);
    c.lineJoin = c.lineCap = "round";
    c.save(); paint(c); c.restore();
  }
  function icon(kind, index, stage = 4, step) {
    const canvas = document.createElement("canvas");
    draw(canvas, kind === "flower" ? 46 : 40, c => {
      if (kind !== "flower") {
        c.scale(.83, .83); (kind === "ball" ? ball : wand)(c, index);
      } else if (!stage) {
        c.scale(1.58, 1.58); c.translate(0, index === 1 ? 2 : 0); seed(c, index);
      } else {
        c.scale(.39, .39); c.translate(0, 34); pot(c, index, stage, 0, { step });
      }
    });
    return canvas;
  }
  return { draw, ball, spark, wand, wandPose, bubble, pot, seed, floret, plantPose, icon, motif, star, oval, rainbow, balls, wands };
})();
