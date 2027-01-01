(function (root, factory) {
  const api = factory(typeof module === "object" && module.exports ? require("./pet-life/autonomous-move") : root.PetAutonomousMove);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetSceneGround = api;
})(typeof window !== "undefined" ? window : globalThis, function (AutonomousMove) {
  const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  function inside(p, polygon) {
    let yes = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[j], b = polygon[i];
      if (Math.abs(distance(a, p) + distance(p, b) - distance(a, b)) < 1e-6) return true;
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) yes = !yes;
    }
    return yes;
  }
  // Split at every polygon intersection: endpoint-only checks cut across furniture
  // in a concave activity region, even when both endpoints are inside.
  function segmentInside(a, b, polygon) {
    if (!inside(a, polygon) || !inside(b, polygon)) return false;
    const r = [b[0] - a[0], b[1] - a[1]], cuts = [0, 1];
    for (let i = 0; i < polygon.length; i++) {
      const c = polygon[i], d = polygon[(i + 1) % polygon.length];
      const s = [d[0] - c[0], d[1] - c[1]], q = [c[0] - a[0], c[1] - a[1]], det = cross(r, s);
      if (Math.abs(det) < 1e-9) continue;
      const t = cross(q, s) / det, u = cross(q, r) / det;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
    }
    cuts.sort((x, y) => x - y);
    return cuts.slice(1).every((v, i) => {
      const t = (cuts[i] + v) / 2;
      return inside([a[0] + r[0] * t, a[1] + r[1] * t], polygon);
    });
  }
  function route(a, b, polygon) {
    const points = [a, b, ...polygon], costs = points.map(() => Infinity), previous = [], done = new Set();
    costs[0] = 0;
    while (!done.has(1)) {
      let at = -1;
      costs.forEach((cost, i) => { if (!done.has(i) && (at < 0 || cost < costs[at])) at = i; });
      if (at < 0 || !Number.isFinite(costs[at])) return null;
      done.add(at);
      points.forEach((p, i) => {
        const cost = costs[at] + distance(points[at], p);
        if (!done.has(i) && cost < costs[i] && segmentInside(points[at], p, polygon)) { costs[i] = cost; previous[i] = at; }
      });
    }
    const indices = [1];
    while (indices[0] !== 0) indices.unshift(previous[indices[0]]);
    return indices.map(i => [...points[i]]);
  }
  function scaleAt(y, calibration) {
    if (y <= calibration[0][0]) return calibration[0][1];
    for (let i = 1; i < calibration.length; i++) {
      const [a, b] = [calibration[i - 1], calibration[i]];
      if (y <= b[0]) return a[1] + (b[1] - a[1]) * (y - a[0]) / (b[0] - a[0]);
    }
    return calibration.at(-1)[1];
  }
  function normalize(raw, states) {
    if (raw === undefined) return undefined;
    const { t } = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
    const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
    if (!raw || !Array.isArray(raw.polygon) || raw.polygon.length < 3 || !raw.polygon.every(point) ||
        !point(raw.home) || !inside(raw.home, raw.polygon) || !Array.isArray(raw.calibration) || raw.calibration.length < 2 ||
        !raw.calibration.every((p, i, all) => point(p) && p[1] > 0 && p[1] <= 4 && (!i || p[0] > all[i - 1][0])) ||
        !Array.isArray(raw.states) || !raw.states.includes("walk") || !raw.states.every(id => states[id]) ||
        !Number.isFinite(raw.stride) || raw.stride <= 0 || !["left", "right"].includes(raw.facing)) throw new Error(t("pack.wallpaper.ground_invalid"));
    // Legacy shadow metadata is accepted but has no runtime meaning.
    const { shadow: _ignoredShadow, ...ground } = raw;
    return JSON.parse(JSON.stringify(ground));
  }
  function targetFrom(config, foot, move, facing = config.facing) {
      const dir = ["left", "right", "up", "down"].includes(move?.direction) ? move.direction : facing;
      const amount = move?.distance === undefined ? config.stride : move.distance;
      const delta = dir === "left" ? [-amount, 0] : dir === "right" ? [amount, 0] : dir === "up" ? [0, -amount] : [0, amount];
      // Stop at the first region boundary, never jump through an excluded notch.
      const at = t => [foot[0] + delta[0] * t, foot[1] + delta[1] * t];
      // Exact ray/edge intersections avoid the inside() boundary tolerance
      // extending a long autonomous walk past the polygon or below a threshold.
      const cuts = [0, 1];
      for (let i = 0; i < config.polygon.length; i++) {
        const a = config.polygon[i], b = config.polygon[(i + 1) % config.polygon.length];
        const edge = [b[0] - a[0], b[1] - a[1]], q = [a[0] - foot[0], a[1] - foot[1]];
        const det = cross(delta, edge);
        if (det === 0) continue;
        const t = cross(q, edge) / det, u = cross(q, delta) / det;
        if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
      }
      cuts.sort((a, b) => a - b);
      for (let i = 1; i < cuts.length; i++) {
        if (!inside(at((cuts[i - 1] + cuts[i]) / 2), config.polygon)) return at(cuts[i - 1]);
      }
      return at(1);
    }
  function create(config) {
    let foot = [...config.home], facing = config.facing, trip = null;
    const xs = config.polygon.map(point => point[0]), left = Math.min(...xs), right = Math.max(...xs);
    const positionAt = (point = foot) => right > left
      ? Math.min(1, Math.max(0, (point[0] - left) / (right - left))) : null;
    function targetPosition(position) {
      const x = position === 1 ? right : left + (right - left) * position, y = foot[1];
      const point = [x, y];
      if (inside(point, config.polygon)) return point;
      let nearest = null;
      for (let i = 0; i < config.polygon.length; i++) {
        const [ax, ay] = config.polygon[i], [bx, by] = config.polygon[(i + 1) % config.polygon.length];
        if (x < Math.min(ax, bx) || x > Math.max(ax, bx)) continue;
        const height = ax === bx ? Math.max(Math.min(ay, by), Math.min(Math.max(ay, by), y))
          : ay + (by - ay) * (x - ax) / (bx - ax);
        if (nearest === null || Math.abs(height - y) < Math.abs(nearest - y)) nearest = height;
      }
      return nearest === null ? null : [x, nearest];
    }
    function cancel() { if (trip) trip.resolve(false); trip = null; }
    function start(target, clip, now) {
      cancel();
      const path = route(foot, target, config.polygon);
      if (!path) return Promise.resolve(false);
      const lengths = path.slice(1).map((p, i) => distance(path[i], p)), total = lengths.reduce((a, b) => a + b, 0);
      if (total < 1e-6) return Promise.resolve(true);
      const frames = clip.loop && clip.pingpong && clip.frames.length > 2 ? 2 * (clip.frames.length - 1) : clip.frames.length;
      const duration = Math.ceil(total / config.stride) * frames / clip.fps * 1000;
      return new Promise(resolve => { trip = { path, lengths, total, duration, started: now, resolve }; });
    }
    function target(move, source, width) {
      if (!AutonomousMove.isAutonomousMove(source)) return targetFrom(config, foot, move, facing);
      // All values here use scene canvas units, before contain/DPI scaling.
      const vertical = ["up", "down"].includes(move?.direction);
      const directions = vertical ? ["up", "down"] : ["left", "right"];
      const resolved = AutonomousMove.resolveWalkMove({ source, width, facing,
        move: move || { direction: facing, distance: config.stride },
        targets: directions.map(direction => {
          const probe = Math.max(width, Number.isFinite(move?.distance) ? move.distance : 0);
          const edge = targetFrom(config, foot, { direction, distance: probe });
          return { direction, maxDistance: distance(foot, edge) };
        }) });
      if (!resolved) return null;
      const target = targetFrom(config, foot, resolved, facing);
      // start() treats sub-epsilon paths as stationary; report them as rejected.
      return distance(foot, target) >= 1e-6 ? target : null;
    }
    function tick(now) {
      if (!trip) return false;
      if (trip.started === null) trip.started = now;
      let progress = Math.min(1, Math.max(0, (now - trip.started) / trip.duration)) * trip.total;
      for (let i = 0; i < trip.lengths.length; i++) {
        if (progress <= trip.lengths[i] || i === trip.lengths.length - 1) {
          const a = trip.path[i], b = trip.path[i + 1], t = trip.lengths[i] ? Math.min(1, progress / trip.lengths[i]) : 1;
          foot = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
          if (Math.abs(b[0] - a[0]) > 1e-6) facing = b[0] < a[0] ? "left" : "right";
          break;
        }
        progress -= trip.lengths[i];
      }
      if (now - trip.started >= trip.duration) { const resolve = trip.resolve; trip = null; resolve(true); return true; }
      return false;
    }
    function placement(box) {
      const scale = scaleAt(foot[1], config.calibration);
      return [foot[0] + (box[0] - config.home[0]) * scale,
        foot[1] + (box[1] - config.home[1]) * scale, box[2] * scale, box[3] * scale];
    }
    function setFacing(direction) {
      if (trip || direction === facing || !["left", "right"].includes(direction)) return false;
      facing = direction;
      return true;
    }
    return { start, target, targetPosition, positionAt, tick, cancel, placement, setFacing,
      pause: elapsed => { if (trip?.started != null) trip.started += elapsed; },
      home: () => distance(foot, config.home) < 1e-6,
      snapshot: () => ({ foot: [...foot], scale: scaleAt(foot[1], config.calibration), moving: Boolean(trip), mirror: facing !== config.facing }) };
  }
  return { inside, segmentInside, route, scaleAt, normalize, targetFrom, create };
});
