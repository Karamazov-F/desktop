// Window movement is independent of the sprite's fps/frame clock. All units
// are Electron screen DIP and seconds, including on mixed-DPI displays; the
// stage uses the same physics in CSS px (= DIP) for the pet's feet. Main
// require()s this; the stage page loads it as a script (PetPhysics).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetPhysics = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
const GRAVITY = 1700;
// The post-jump drop reuses this gravity. Keep a 120 DIP drop under 1.6 s from rest.
const MIN_JUMP_GRAVITY = 100;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function releaseVelocity(samples, now) {
  const recent = samples.filter(s => now - s.t <= 120 && s.dt > 0);
  let weight = 0, vx = 0, vy = 0;
  for (const s of recent) {
    const w = (1 - (now - s.t) / 160) * s.dt;
    weight += w; vx += s.dx / s.dt * w; vy += s.dy / s.dt * w;
  }
  return weight ? { vx: clamp(vx / weight, -2200, 2200), vy: clamp(vy / weight, -2200, 2200) } : { vx: 0, vy: 0 };
}

/**
 * One step of a throw. With `bounce: false` (a person put down, never thrown)
 * the body stops dead on the floor. `impact` is the downward speed at which it
 * met the floor in this step, 0 if it did not.
 */
function stepFlight(body, limits, elapsed, { bounce = true, gravity = GRAVITY, ledges } = {}) {
  const next = { ...body, impact: 0 };
  if (next.crossingX !== undefined) delete next.crossingX;
  if (next.crossingIndex !== undefined) delete next.crossingIndex;
  // Small fixed substeps avoid tunnelling and refresh-rate dependent bounces.
  let remaining = clamp(elapsed, 0, 0.05);
  while (remaining > 0) {
    const dt = Math.min(remaining, 1 / 240); remaining -= dt;
    const airborne = next.y < limits.floor;
    next.vy += gravity * dt;
    next.vx *= Math.exp(-0.25 * dt);
    // Ledges are sorted top to bottom. Record the first downward crossing
    // before any floor bounce without altering the underlying throw.
    if (ledges && next.crossingX === undefined && next.vy > 0 && !next.impact) {
      for (const ledge of ledges) {
        if (ledge.y > next.y + next.vy * dt) break;
        if (ledge.y < next.y || ledge.lost) continue;
        const x = clamp(next.x + next.vx * (ledge.y - next.y) / next.vy, limits.left, limits.right);
        if (x < ledge.minX || x > ledge.maxX) continue;
        next.crossingX = x;
        next.crossingIndex = ledge.slot;
        break;
      }
    }
    next.x += next.vx * dt; next.y += next.vy * dt;
    if (next.x < limits.left || next.x > limits.right) {
      next.x = clamp(next.x, limits.left, limits.right);
      next.vx *= -0.58;
    }
    if (next.y < limits.top) { next.y = limits.top; next.vy = Math.abs(next.vy) * 0.35; }
    if (next.y >= limits.floor) {
      next.y = limits.floor;
      if (airborne) next.impact = Math.max(next.impact, next.vy);
      next.vy = bounce && next.vy > 160 ? -next.vy * 0.24 : 0;
      next.vx = bounce ? next.vx * Math.exp(-8 * dt) : 0;
    }
  }
  next.resting = next.y >= limits.floor - 0.1 && Math.abs(next.vy) < 1 && Math.abs(next.vx) < 7;
  if (next.resting) { next.y = limits.floor; next.vx = next.vy = 0; }
  return next;
}

const isPoint = point => Number.isFinite(point?.x) && Number.isFinite(point?.y);

// Screen DIP, seconds and positive-down Y. Supply at most one launch mode.
// Acceleration is the upward takeoff impulse in DIP/s² over takeoffDuration seconds.
function planJump({ from, to, gravity = GRAVITY, apexHeight, takeoffSpeed, takeoffAcceleration, takeoffDuration } = {}) {
  if (!isPoint(from) || !isPoint(to) || !Number.isFinite(gravity) || gravity < MIN_JUMP_GRAVITY) return null;
  const modes = [apexHeight, takeoffSpeed, takeoffAcceleration].filter(value => value !== undefined);
  if (modes.length > 1 || modes.some(value => !Number.isFinite(value) || value < 0) ||
      (takeoffAcceleration !== undefined ? !Number.isFinite(takeoffDuration) || takeoffDuration <= 0 : takeoffDuration !== undefined)) return null;
  const speed = takeoffSpeed ?? (takeoffAcceleration === undefined
    ? Math.sqrt(2 * gravity * (Math.max(0, from.y - to.y) + (apexHeight ?? 64)))
    : takeoffAcceleration * takeoffDuration);
  const discriminant = speed ** 2 + 2 * gravity * (to.y - from.y);
  if (!Number.isFinite(discriminant) || discriminant < 0) return null;
  const duration = (speed + Math.sqrt(discriminant)) / gravity;
  const vx = (to.x - from.x) / duration;
  if (duration <= 0 || duration > 5 || !Number.isFinite(vx)) return null;
  const apexY = from.y - speed ** 2 / (2 * gravity);
  return { from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, gravity, speed, duration, vx, apexY };
}

function sampleJump(plan, seconds) {
  const t = clamp(seconds, 0, plan.duration);
  const arrived = t === plan.duration;
  const point = arrived ? plan.to : { x: plan.from.x + plan.vx * t, y: plan.from.y - plan.speed * t + plan.gravity * t ** 2 / 2 };
  return { ...point, vx: plan.vx, vy: plan.gravity * t - plan.speed, arrived };
}

const SMOKE_COVER_MS = 150;
const SMOKE_CLEAR_MS = 500;
const CROUCH_MS = 50;
const TRANSITION_FLIGHT_SECONDS = 0.4;

function budgetFlight(options) {
  const raw = planJump(options);
  if (!raw || raw.duration <= TRANSITION_FLIGHT_SECONDS) return raw;
  const gravity = raw.gravity * (raw.duration / TRANSITION_FLIGHT_SECONDS) ** 2;
  const adjusted = planJump({ ...options, gravity });
  return adjusted && { ...adjusted, duration: TRANSITION_FLIGHT_SECONDS };
}

// startAt and now are milliseconds on the same monotonic clock. Geometry is
// in DIP. Callers prepare this once, before issuing the shared startAt.
function planWallpaperTransition({ direction, route, from, to } = {}) {
  if (direction !== "return" && direction !== "exit") return null;
  if (route === "edge" || route === "hidden") {
    const smoke = route === "edge";
    return { direction, route, smokeAt: 0, swapAt: smoke ? SMOKE_COVER_MS : 0, clearAt: smoke ? SMOKE_CLEAR_MS : 0 };
  }
  if (route !== "jump" || !isPoint(from) || !isPoint(to)) return null;
  const returning = direction === "return";
  const apexY = to.y - 120;
  if (returning ? from.y < apexY : (from.x !== to.x || from.y > to.y)) return null;
  // planJump's apexHeight is measured from the higher endpoint.
  const flight = returning ? budgetFlight({ from, to, apexHeight: Math.min(from.y, to.y) - apexY })
    : from.y === to.y ? null : budgetFlight({ from, to, takeoffSpeed: 0 });
  if (!flight && (returning || from.y !== to.y)) return null;
  const duration = (flight?.duration ?? 0) * 1000;
  const smokeAt = returning ? CROUCH_MS + duration : 0;
  const clearAt = smokeAt + SMOKE_CLEAR_MS;
  return { direction, route, flight, from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, smokeAt,
    swapAt: smokeAt + SMOKE_COVER_MS, clearAt, touchAt: returning ? smokeAt : clearAt + duration };
}

function sampleWallpaperTransition(plan, startAt, now) {
  const returning = plan.direction === "return";
  const swapped = now >= startAt + plan.swapAt;
  const smokeAge = now - (startAt + plan.smokeAt);
  const touchAge = now - (startAt + (plan.touchAt ?? 0));
  const dustAge = plan.route === "jump" && !returning ? touchAge : -1;
  const frame = { petVisible: returning !== swapped, wallpaperVisible: returning === swapped,
    wallpaperSmoke: plan.route === "hidden" ? -1 : smokeAge,
    petSmoke: plan.route === "jump" ? smokeAge : -1, dustAge };
  if (plan.route !== "jump") return frame;

  const flightAge = now - (startAt + (returning ? CROUCH_MS : plan.clearAt));
  if (touchAge >= 0) {
    frame.motion = { ...plan.to, phase: "land", age: touchAge };
  } else if (flightAge >= 0) {
    frame.motion = { ...sampleJump(plan.flight, flightAge / 1000), phase: "air" };
  } else if (returning) {
    const elapsed = now - startAt;
    frame.motion = { ...plan.from, phase: elapsed < 0 ? "ground" : "crouch", progress: clamp(elapsed / CROUCH_MS, 0, 1) };
  } else {
    frame.motion = { ...plan.from, phase: "hold" };
  }
  return frame;
}

// The wallpaper renderer centers and contains the authored scene in the display bounds.
function wallpaperJumpPoint(target, scene, wallpaper, stage) {
  const size = scene?.size;
  if (!isPoint(wallpaper) || !isPoint(stage) || ![size?.width, size?.height, wallpaper.width, wallpaper.height]
    .every(value => Number.isFinite(value) && value > 0)) return null;
  const point = target.anchor === "home" ? { x: scene.ground?.home?.[0] / size.width, y: scene.ground?.home?.[1] / size.height } : target;
  if ((target.anchor !== undefined && target.anchor !== "home") || !isPoint(point) ||
      point.x < 0 || point.x > 1 || point.y < 0 || point.y > 1) return null;
  const scale = Math.min(wallpaper.width / size.width, wallpaper.height / size.height);
  return {
    x: wallpaper.x - stage.x + (wallpaper.width - size.width * scale) / 2 + point.x * size.width * scale,
    y: wallpaper.y - stage.y + (wallpaper.height - size.height * scale) / 2 + point.y * size.height * scale,
  };
}

return { releaseVelocity, stepFlight, isPoint, planJump, sampleJump, wallpaperJumpPoint,
  planWallpaperTransition, sampleWallpaperTransition, SMOKE_COVER_MS, SMOKE_CLEAR_MS };
});
