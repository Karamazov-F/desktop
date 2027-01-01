"use strict";

window.PetI18n?.bindDom();

// Both layers use the same contain transform; intentional near cropping is
// encoded in the scene canvas rather than independent sprite centering.
const image = new URLSearchParams(window.location.search).get("image");
if (image) {
  try {
    const url = new URL(image);
    if (url.protocol === "file:") document.getElementById("scene-background").src = url.href;
  } catch (_) { /* Invalid host input stays blank; main owns error reporting. */ }
}
let scene = null, frame = null, requestId = null, paused = false;
let spaceEpoch = null, present = true; // Epoch gates every location-owned action.
let lifeFact = null, lifePaint = null, lifeRevision = 0, pendingAction = null;
const sceneSleeping = () => scene?.roleId && lifeFact?.roleId === scene.roleId &&
  ["asleep", "falling_asleep"].includes(lifeFact.phase);
let spaceJourney = null, positionJourney = null;
const scenePress = document.getElementById("scene-press");
let pressAnimation = null;
function clearDesktopPress() {
  pressAnimation?.cancel();
  pressAnimation = null;
  scenePress.hidden = true;
}
window.petApi.onWallpaperDesktopPress?.(({ x, y, epoch, double }) => {
  if (!present || epoch !== spaceEpoch || !Number.isFinite(x) || !Number.isFinite(y)) return;
  pressAnimation?.cancel();
  scenePress.style.left = `${x}px`;
  scenePress.style.top = `${y}px`;
  scenePress.dataset.double = String(double);
  scenePress.hidden = false;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animation = scenePress.animate([
    { opacity: 1, scale: still ? 1 : 0.58 },
    { opacity: 0, scale: still ? 1 : double ? 1.65 : 1.18 },
  ], { duration: still ? 200 : double ? 430 : 300, easing: "cubic-bezier(.2,.65,.3,1)" });
  pressAnimation = animation;
  animation.onfinish = () => {
    if (pressAnimation !== animation) return;
    scenePress.hidden = true;
    pressAnimation = null;
  };
});
function reportPositionEnd(payload, arrived) {
  if (!payload?.positionMove) return;
  window.petApi.reportPetPositionEnd?.({ id: payload.positionMove.id, owner: payload,
    arrived, position: player.positionAt() });
}
function finishPositionJourney(arrived) {
  const journey = positionJourney;
  if (!journey) return;
  positionJourney = null;
  reportPositionEnd(journey, arrived);
}
window.petApi.onPetPositionStop?.(({ id, owner }) => {
  if (positionJourney?.positionMove.id !== id ||
      !["roleId", "surface", "generation", "epoch"].every(key => positionJourney[key] === owner?.[key])) return;
  finishPositionJourney(false);
  player.presentCurrent("idle");
});
const expressionView = window.PetExpressionView?.floating();
let expressionAnchor = null, sleepDockAnchor = null, expressionAvoid = [];
// The reserved slot is placed first (docs/specs/pet-attached-ui.md §4); the
// input page lays the reply and tip out clear of it. expressionAvoid is the
// entry bar only: text never feeds back into the slot.
const expressionSlots = window.PetExpressionSlot?.tracker();
let reportedSlot = null;
function reportExpressionSlot(slot) {
  const rect = slot?.rect ?? null;
  const key = JSON.stringify([spaceEpoch, rect]);
  if (key === reportedSlot || !Number.isSafeInteger(spaceEpoch)) return;
  reportedSlot = key;
  try { window.petApi.reportWallpaperExpressionSlot?.({ epoch: spaceEpoch, rect }); } catch (_) {}
}
function resetExpressionSlot() { expressionSlots?.reset(); reportedSlot = null; }
window.petApi.onWallpaperDialogueBounds?.(value => {
  if (!present || value?.epoch !== spaceEpoch) return;
  expressionAvoid = Array.isArray(value.rects) ? value.rects : [];
  position();
});
window.petApi.onPetExpression?.(value => { if (present && !paused && !spaceJourney) expressionView?.show(value); });
let expressionFrame = null, nextSleepExpressionAt = 0;
const smokeCanvas = document.getElementById("scene-travel-smoke");
const smokeCtx = smokeCanvas?.getContext?.("2d");
let smokeTail = null;
const sourceFrameVisible = () => present && frame && !character.hidden;
function canPresentFrame() {
  if (!spaceJourney) return present;
  if (spaceJourney.ready || spaceJourney.plan) return false;
  return !spaceJourney.source || (present && !sourceFrameVisible());
}
function reportSpaceJourney(journey, type, detail) {
  const { id, epoch, roleId, generation, sceneGeneration, sequence } = journey;
  window.petApi.reportPetSpaceTravel?.({ id, epoch, roleId, generation, sceneGeneration, sequence, type, ...detail });
}
function releaseTravelSmoke() {
  if (!smokeCanvas || smokeCanvas.hidden) return;
  smokeCanvas.hidden = true;
  smokeCanvas.width = 0;
  smokeCanvas.height = 0;
}
function paintTravelSmoke(journey, age) {
  const smoke = window.PetTransitionSmoke;
  // The play command owns the handoff and its smoke. The periodic pause
  // notice can still describe an older occlusion sample.
  if (!smokeCtx || document.hidden || !journey.smoke || !(age >= 0 && age < smoke.SMOKE_TOTAL_MS)) {
    releaseTravelSmoke();
    return;
  }
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(innerWidth * dpr), height = Math.round(innerHeight * dpr);
  if (!width || !height) { releaseTravelSmoke(); return; }
  if (smokeCanvas.width !== width) smokeCanvas.width = width;
  if (smokeCanvas.height !== height) smokeCanvas.height = height;
  smokeCtx.setTransform(1, 0, 0, 1, 0, 0);
  smokeCtx.clearRect(0, 0, width, height);
  // The smoke arrives in the viewport coordinates used at play time.
  const from = journey.smokeViewport, to = sceneViewport();
  const scale = to.scale / from.scale;
  smokeCtx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * (to.x - from.x * scale), dpr * (to.y - from.y * scale));
  smoke.draw(smokeCtx, { wallpaper: journey.smoke }, "wallpaper", age);
  smokeCanvas.hidden = false;
}
function resetSpaceJourney(arrived = false) {
  if (spaceJourney?.plan && arrived && spaceJourney.smoke) smokeTail = spaceJourney;
  else {
    smokeTail = null;
    releaseTravelSmoke();
  }
  spaceJourney = null;
  character.hidden = !present || !frame;
  if (!present) {
    presenter.clear(); frame = null;
    character.removeAttribute("src");
    floatingText.hidden = true;
    expressionView?.clear();
  }
}
function beginSpaceJourney(command) {
  if (!scene || command.epoch !== spaceEpoch ||
      (scene.roleId && command.roleId !== scene.roleId)) return;
  finishPositionJourney(false);
  pendingAction = null;
  smokeTail = null;
  releaseTravelSmoke();
  spaceJourney = { ...command, source: command.direction === "exit" };
  if (!spaceJourney.source) {
    character.hidden = true;
    expressionView?.clear();
    player.presentCurrent("idle");
  }
  start();
}
function actualSceneBounds(next, box = next.bounds) {
  const [x, y, w, h] = next.placement, [l, t, r, b] = box;
  const left = x + l * w, right = x + r * w;
  const axis = (next.mirror && next.foot) ? 2 * next.foot[0] : null;
  return { left: axis === null ? left : axis - right, top: y + t * h,
    right: axis === null ? right : axis - left, bottom: y + b * h };
}
let outlineCanvas = null;
// The visible alpha box of a decoded frame, normalized to its own size. Read once when an
// exit is reported for art that carries neither a body box nor frameBounds (older packs).
function drawnOutline(image) {
  try {
    const width = image?.naturalWidth, height = image?.naturalHeight;
    if (!(width > 0 && height > 0)) return null;
    outlineCanvas ||= document.createElement("canvas");
    outlineCanvas.width = width; outlineCanvas.height = height;
    const ctx = outlineCanvas.getContext("2d", { willReadFrequently: true });
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    let left = width, top = height, right = -1, bottom = -1;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (!pixels[(y * width + x) * 4 + 3]) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (top === height) top = y;
      bottom = y;
    }
    return right < left ? null : [left / width, top / height, (right + 1) / width, (bottom + 1) / height];
  } catch (_) { return null; } // An unreadable picture has no outline; the main process then treats it as unseen.
  finally { if (outlineCanvas?.width) outlineCanvas.width = outlineCanvas.height = 0; }
}
function advanceJourney(now) {
  const journey = spaceJourney;
  if (journey && !journey.ready && !journey.plan && (journey.source ? sourceFrameVisible() : frame?.name === "idle")) {
    journey.ready = true;
    player.setPaused(true, now);
    // Keep the prepared picture. A pending decode cannot replace it after this receipt.
    presenter.clear();
    let pose = {};
    if (journey.source) {
      const home = scene.ground?.home;
      // The maker's body box for the drawn state comes first, then the frame's own outline,
      // then the visible alpha of the picture on screen.
      const box = frame.clip.bodyBounds || frame.clip.frameBounds?.[frame.index] || drawnOutline(character);
      if (box) {
        pose = { bounds: actualSceneBounds(frame, box), foot: frame.foot };
      } else if (frame.name === "idle" && (!frame.foot || (frame.foot[0] === home?.[0] && frame.foot[1] === home?.[1]))) {
        pose = { atHome: true };
      }
    }
    reportSpaceJourney(journey, "ready", pose);
  }
  const drawing = journey?.plan ? journey : smokeTail;
  if (!drawing) return;
  const absolute = (performance.timeOrigin ?? 0) + now;
  if (absolute < drawing.startAt) return;
  const visual = drawing.plan ? window.PetPhysics.sampleWallpaperTransition(drawing.plan, drawing.startAt, absolute)
    : { wallpaperSmoke: absolute - drawing.startAt };
  paintTravelSmoke(drawing, visual.wallpaperSmoke);
  if (drawing === smokeTail) {
    if (visual.wallpaperSmoke >= window.PetTransitionSmoke.SMOKE_TOTAL_MS) smokeTail = null;
    return;
  }
  const wasVisible = !character.hidden;
  character.hidden = !visual.wallpaperVisible || !frame;
  if (character.hidden && wasVisible && drawing.source) {
    floatingText.hidden = true;
    expressionView?.clear();
  }
  if (!drawing.started) {
    drawing.started = true;
    reportSpaceJourney(drawing, "started");
  }
  const arrival = !drawing.source && drawing.ready && frame?.name === "idle" && !character.hidden &&
    spaceEpoch === drawing.epoch + 1 && absolute >= drawing.startAt + drawing.plan.clearAt &&
    (present ? "present" : paused && drawing.clearedAtTarget ? "prepared" : null);
  const painted = drawing.arrivalPaint === arrival;
  drawing.arrivalPaint = arrival;
  if (!arrival || !painted || drawing.arrived === arrival) return;
  drawing.arrived = arrival;
  reportSpaceJourney(drawing, "arrived", { targetEpoch: spaceEpoch, ...(arrival === "prepared" && { prepared: true }) });
}
const identityKeys = ["roleId", "surface", "generation", "intentId", "epoch"];
function ownsAction(action) {
  return Boolean(action && lifeFact && identityKeys.every(key => action[key] === lifeFact[key]));
}
function reportAction(type, action) {
  if (action !== pendingAction || !ownsAction(action)) return;
  if (action.seen.has(type)) return;
  action.seen.add(type);
  if ((action.source !== "tree" && type !== "observed") || type === "failed") pendingAction = null;
  try { return Promise.resolve(window.petApi.reportBodyProgress?.({ ...lifeFact, type })).catch(() => {}); } catch (_) {}
}
function paintAction(next) {
  const action = next.actionOwner;
  if (action !== pendingAction || !ownsAction(action) || next.name !== action.name) return;
  if (action.positionMove ? !next.treeFinished || positionJourney !== action
    : action.seen.has("started") && (next.treeFinished ? action.seen.has("completed") : action.move || !next.clip.loop || action.seen.has("settled"))) return;
  if (action.paintQueued) return;
  action.paintQueued = true;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    action.paintQueued = false;
    if (!present || paused || frame?.name !== action.name || frame.actionOwner !== action || !ownsAction(action)) return;
    if (action.positionMove) {
      if (frame.treeFinished && positionJourney === action) finishPositionJourney(true);
      return;
    }
    if (lifeFact.observe && !action.seen.has("observed") && !character.hidden && !document.hidden && !spaceJourney &&
        !scene.transitionClips?.includes(action.name)) {
      const box = actualSceneBounds(frame), { x, y, scale } = sceneViewport();
      if (box.left < box.right && box.top < box.bottom && x + box.right * scale > 0 && y + box.bottom * scale > 0 &&
          x + box.left * scale < innerWidth && y + box.top * scale < innerHeight) reportAction("observed", action);
    }
    reportAction("started", action);
    if (action.source === "tree") {
      if (frame.treeFinished) {
        const completed = reportAction("completed", action);
        if (!action.move && !frame.clip.loop) completed?.then(result => {
          if (result?.ok) player.resumeTreeClip(action, performance.now());
        });
      } else if (!action.move && frame.clip.loop) reportAction("settled", action);
    }
  }));
}
window.petApi.onPetLifeSnapshot?.(next => {
  const old = lifeFact;
  lifeFact = next; lifePaint = null; lifeRevision++;
  if (!ownsAction(pendingAction)) pendingAction = null;
  const replaced = old && (!next || ["roleId", "surface", "epoch", "generation"].some(key => old[key] !== next[key]));
  if (scene?.behaviorTreeEnabled && ((next?.treeCanceled && next.intentId !== old?.intentId) || replaced)) {
    finishPositionJourney(false);
    if (present && !paused && !spaceJourney) player.presentCurrent(sceneSleeping() ? "sleep" : "idle");
  }
});
function reportPaint(next) {
  const fact = lifeFact;
  if (!present || !fact || fact.surface !== "wallpaper" || paused || scene?.transitionClips?.includes(next.name)) return;
  const returned = next.name === "idle" && !next.actionOwner && fact.phase === "awake" && !fact.relocating &&
    pendingAction?.source === "tree" && ownsAction(pendingAction) && pendingAction.name !== "idle" &&
    pendingAction.seen.has("completed") && !pendingAction.seen.has("painted_idle") ? pendingAction : null;
  const type = returned ? "painted_idle" : next.name === "sleep" && fact.phase === "falling_asleep" ? "painted_sleep"
    : next.name !== "sleep" && (fact.phase === "waking" || fact.relocating) ? "painted_awake" : null;
  if (!returned && pendingAction?.source === "tree" && next.actionOwner !== pendingAction) return;
  const key = `${fact.generation}:${fact.intentId}:${type}`;
  if (!type || key === lifePaint) return;
  lifePaint = key;
  const revision = lifeRevision;
  // Decoding/DOM replacement alone is not a paint. Allow a rendering opportunity,
  // then confirm that this frame still belongs to the same visible intention.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!present || revision !== lifeRevision || paused || frame?.name !== next.name ||
        (next.actionOwner?.source === "tree" && frame.actionOwner !== next.actionOwner)) {
      if (revision === lifeRevision) lifePaint = null;
      return;
    }
    if (returned) return reportAction(type, returned);
    try { Promise.resolve(window.petApi.reportBodyProgress?.({ ...fact, type })).catch(() => {}); } catch (_) {}
  }));
}
const environment = document.getElementById("scene-environment");
const effects = window.PetSceneEnvironment.create(document.getElementById("scene-effects"));
let character = document.getElementById("scene-character");
const floatingText = document.getElementById("scene-floating-text");
function sceneViewport() {
  const scale = Math.min(innerWidth / scene.size.width, innerHeight / scene.size.height);
  return { scale, x: (innerWidth - scene.size.width * scale) / 2, y: (innerHeight - scene.size.height * scale) / 2 };
}
function position() {
  if ((!present && !spaceJourney) || !scene || !frame) return;
  const { scale, x: insetX, y: insetY } = sceneViewport();
  const [x, y, width, height] = frame.placement;
  character.style.left = `${insetX + x * scale}px`;
  character.style.top = `${insetY + y * scale}px`;
  character.style.width = `${width * scale}px`;
  character.style.height = `${height * scale}px`;
  character.style.transformOrigin = frame.foot ? `${(frame.foot[0] - x) / width * 100}% ${(frame.foot[1] - y) / height * 100}%` : "50% 50%";
  character.style.transform = frame.mirror ? "scaleX(-1)" : "none";
  const now = performance.now();
  if (!spaceJourney) {
    if (frame.name === "sleep" && (expressionFrame !== "sleep" || now >= nextSleepExpressionAt)) {
      expressionView?.show({ id: "sleep", duration: 10000 });
      nextSleepExpressionAt = now + 180000;
    } else if (expressionFrame === "sleep" && frame.name !== "sleep") {
      expressionView?.chance(["rainbow", "sparkles", "tea"], 0.15);
    } else if (expressionFrame !== frame.name && ["walk", "run"].includes(frame.name)) {
      expressionView?.chance(["plane", "magnify", "balloon", "key"], 0.15);
    }
    expressionFrame = frame.name;
  }
  // An existing expression stays anchored to the visible source.
  if (expressionView && expressionAnchor && expressionSlots) {
    const groundScale = frame.foot && scene.ground ? window.PetSceneGround.scaleAt(frame.foot[1], scene.ground.calibration) : 1;
    const anchor = window.PetExpressionView.sceneAnchor(expressionAnchor, frame.foot, groundScale);
    const sourceFacing = scene.ground?.facing ?? "right";
    const facing = frame.mirror ? (sourceFacing === "left" ? "right" : "left") : sourceFacing;
    const center = frame.mirror && frame.foot ? 2 * frame.foot[0] - anchor.x : anchor.x;
    const head = window.PetExpressionSlot.forehead({
      x: center - anchor.halfWidth, y: anchor.y, width: 2 * anchor.halfWidth, height: anchor.height,
    }, facing, { width: 2 * expressionAnchor.halfWidth, height: expressionAnchor.height });
    // Memoised on the head: a standing body costs one key compare per frame.
    const slot = expressionSlots.update({ head: { x: insetX + head.x * scale, width: head.width * scale, reference: head.reference,
      y: insetY + head.y * scale, height: head.height * scale,
      halfWidth: head.halfWidth * scale, bodyLeft: insetX + head.bodyLeft * scale,
      bodyRight: insetX + head.bodyRight * scale, facing }, view: { width: innerWidth, height: innerHeight }, keepOut: expressionAvoid });
    expressionView.position(slot);
    reportExpressionSlot(slot);
  }
  const definition = scene.states[frame.name], effect = definition.floatingText;
  floatingText.hidden = !effect;
  if (effect) {
    // Share the decoded animation's frame phase. Pause, resume and state exits
    // therefore cannot leave an independent text timer running over the scene.
    const count=(frame.clip||definition).frames.length;
    const phase = count > 1 ? frame.index / count : 0.5;
    floatingText.textContent = effect.text;
    floatingText.style.left = `${(innerWidth - scene.size.width * scale) / 2 + effect.position[0] * scale}px`;
    floatingText.style.top = `${(innerHeight - scene.size.height * scale) / 2 + (effect.position[1] - effect.rise * phase) * scale}px`;
    floatingText.style.fontSize = `${effect.fontSize * scale}px`;
    floatingText.style.color = effect.color;
    floatingText.style.opacity = String(Math.sin(Math.PI * phase));
  }
}
const presenter = window.PetSceneImage.create({createImage:()=>new Image(),commit:(decoded,next)=>{
  const journey = spaceJourney;
  if (!canPresentFrame()) return;
  const previous = character;
  decoded.hidden = Boolean(journey && !journey.source);
  decoded.id = "scene-character"; decoded.alt = "";
  character = decoded;
  frame = next;
  position();
  previous.replaceWith(character);
  if (!journey) { reportPaint(next); paintAction(next); }
  const [x, y, w, h] = next.placement, [l, t, r, b] = next.bounds;
  const left = x + l * w, right = x + r * w;
  let dockBounds, dockReference, quickBounds;
  if (!journey && expressionAnchor) {
    const foot = next.foot || expressionAnchor.home;
    const groundScale = next.foot && scene.ground ? window.PetSceneGround.scaleAt(foot[1], scene.ground.calibration) : 1;
    const actor = window.PetExpressionView.sceneAnchor(expressionAnchor, foot, groundScale);
    const radius = actor.halfWidth + Math.abs(actor.x - foot[0]);
    dockBounds = [foot[0] - radius, actor.y, foot[0] + radius, actor.y + actor.height];
    dockReference = { width: 2 * (expressionAnchor.halfWidth + Math.abs(expressionAnchor.x - expressionAnchor.home[0])),
      height: expressionAnchor.height };
    const quickAnchor = next.name === "sleep" && sleepDockAnchor ? sleepDockAnchor : expressionAnchor;
    const quick = quickAnchor === expressionAnchor ? actor : window.PetExpressionView.sceneAnchor(quickAnchor, next.foot, groundScale);
    const center = next.mirror ? 2 * foot[0] - quick.x : quick.x;
    quickBounds = [center - quick.halfWidth, quick.y, center + quick.halfWidth, quick.y + quick.height];
  }
  const poseBaseFacing = scene.ground?.facing ?? "right";
  const poseFacing = next.mirror ? (poseBaseFacing === "left" ? "right" : "left") : poseBaseFacing;
  if (!journey) window.petApi.reportWallpaperPose?.({ dockBounds, dockReference, quickBounds, identity: lifeFact, foot: next.foot, position: player.positionAt(next.foot), facing: poseFacing, bounds: [next.mirror ? 2 * next.foot[0] - right : left, y + t * h,
    next.mirror ? 2 * next.foot[0] - left : right, y + b * h] });
  character.dataset.action = next.name;
  character.dataset.frame = next.index;
  character.dataset.variant = next.variant;
  character.dataset.frameCount = next.clip.frames.length;
  character.dataset.fps = next.clip.fps;
  character.dataset.foot = JSON.stringify(next.foot || null);
},onError:(error,next)=>{
  lifeRevision++;
  lifePaint = null;
  if (pendingAction?.name === next.name &&
      (pendingAction.source !== "tree" || pendingAction === next.actionOwner)) {
    if (pendingAction.positionMove) { finishPositionJourney(false); pendingAction = null; }
    else reportAction("failed", pendingAction);
  }
  console.warn("Scene frame decode failed",next.name,next.index,error.message); }});
const player = window.PetScenePlayback.create(next => {
  if (!canPresentFrame()) return;
  const action = pendingAction;
  presenter.request(action?.source !== "tree" && action?.accepted && action.name === next.name ? { ...next, actionOwner: action } : next);
  const def=next.clip||scene.states[next.name], upcoming=[];
  for(let step=1;step<=3;step++){
    const index=next.index+step;
    if(index<def.frames.length)upcoming.push(def.frames[index]);
    else if(def.loop)upcoming.push(def.frames[index%def.frames.length]);
  }
  presenter.warm(upcoming);
});
window.petApi.onFacing?.(request => {
  if (!present || paused || spaceJourney || lifeFact?.surface !== "wallpaper" || !request ||
      !identityKeys.filter(key => key !== "intentId").every(key => request[key] === lifeFact[key])) return;
  player.setFacing(request.direction);
});
function animate(now) {
  if (spaceJourney && canPresentFrame()) {
    player.setPaused(false, now);
    player.tick(now);
  } else if (spaceJourney) player.setPaused(true, now);
  else if (present && !paused) player.tick(now);
  if (spaceJourney || smokeTail) advanceJourney(now);
  if (!paused) effects.tick(now);
  requestId = !paused || spaceJourney || smokeTail ? requestAnimationFrame(animate) : null;
}
function start() {
  if (requestId === null) requestId = requestAnimationFrame(animate);
}
window.petApi.onWallpaperScene?.(next => {
  clearDesktopPress();
  finishPositionJourney(false);
  if (spaceJourney) reportSpaceJourney(spaceJourney, "failed");
  resetSpaceJourney(); scene = next; frame = null; pendingAction = null; lifeRevision++; lifePaint = null;
  presenter.clear(); character.removeAttribute("src");
  expressionAnchor = window.PetExpressionView?.prepareScene(next);
  sleepDockAnchor = window.PetExpressionView?.prepareScene(next, "sleep");
  expressionAvoid = []; resetExpressionSlot();
  expressionView?.clear(); expressionFrame = null;
  floatingText.hidden = true;
  const background = document.getElementById("scene-background");
  const transparent = next.mode === "transparent";
  if (transparent) background.removeAttribute("src");
  else background.src = next.background;
  const layer = transparent ? undefined : next.environment;
  environment.pause(); environment.removeAttribute("src"); environment.hidden = !layer || layer.kind === "image-effects";
  effects.load(layer, next.background).catch(error => console.warn("Environment effects failed", error.message));
  if (!environment.hidden) {
    environment.muted = true; environment.src = layer.video;
    environment.style.maskImage = `url("${layer.mask}")`;
    if (!paused) environment.play().catch(error => console.warn("Environment playback failed", error.name));
  }
  player.load(next); player.setPaused(paused || !present, performance.now());
  if (present) player.presentCurrent(sceneSleeping() ? "sleep" : "idle");
  if (!paused) start();
});
window.petApi.onPetSpaceTravel?.(command => {
  if (command.type === "prepare") { beginSpaceJourney(command); return; }
  if (!spaceJourney || command.id !== spaceJourney.id || command.sequence < spaceJourney.sequence) return;
  if (command.type === "clear") {
    resetSpaceJourney(command.arrived);
    player.setPaused(paused || !present, performance.now());
    if (present && scene) player.presentCurrent(sceneSleeping() ? "sleep" : "idle");
    if (!paused || smokeTail) start();
  } else if (command.type === "play") {
    Object.assign(spaceJourney, command, { started: false, smokeViewport: sceneViewport() });
    start();
  } else if (command.type === "smoke" && spaceJourney.source && spaceJourney.plan?.route === "jump" &&
      command.sequence === spaceJourney.sequence) {
    spaceJourney.smoke = command.smoke;
  }
});
window.petApi.onWallpaperIntent?.(payload => {
  const canAct = !spaceJourney && payload.name && present && (spaceEpoch === null || payload.epoch === spaceEpoch);
  const tree = payload.source === "tree";
  if (payload.positionMove) {
    if (!canAct || paused || !ownsAction(payload)) { reportPositionEnd(payload, false); return; }
    finishPositionJourney(false);
    const action = positionJourney = tree ? { ...payload, seen: new Set() } : payload;
    pendingAction = tree ? action : null;
    const finish = arrived => {
      if (positionJourney !== action || (tree && arrived)) return;
      finishPositionJourney(arrived);
      if (pendingAction === action) pendingAction = null;
    };
    player.moveToPosition(payload.name, payload.positionMove.position, tree ? action : null).then(finish, () => finish(false));
    return;
  }
  if (tree && (!canAct || paused)) {
    if (ownsAction(payload)) {
      const rejected = pendingAction = { ...payload, seen: new Set() };
      reportAction("failed", rejected);
    }
    return;
  }
  if (canAct) {
    finishPositionJourney(false);
    const action = pendingAction = { ...payload, accepted: false, seen: new Set() };
    const failed = () => reportAction("failed", action);
    const playback = payload.source === "space-gesture" && payload.name === "idle"
      ? player.presentCurrent("idle") : player.request(payload.name, payload.move, payload.source, tree ? action : null);
    Promise.resolve(playback).then(ok => {
      if (ok === false) failed();
      else action.accepted = true;
    }).catch(failed);
  }
});
window.petApi.onWallpaperPause?.(({ paused: nextPaused, current }) => {
  paused = Boolean(nextPaused);
  if (paused && !spaceJourney) { if (positionJourney) { finishPositionJourney(false); player.presentCurrent("idle"); } expressionView?.clear(); lifeRevision++; lifePaint = null; pendingAction = null; }
  player.setPaused(paused || !present, performance.now()); effects.setPaused(paused, performance.now());
  if (paused) environment.pause();
  else if (!environment.hidden) environment.play().catch(error => console.warn("Environment playback failed", error.name));
  if (paused && !spaceJourney && !smokeTail) { cancelAnimationFrame(requestId); requestId = null; }
  else {
    const fallback = current === "sleep" ? "idle" : current || "idle";
    if (present && scene && !spaceJourney) player.presentCurrent(sceneSleeping() ? "sleep" : fallback);
    start();
  }
});
window.petApi.onPetSpaceChanged?.(next => {
  if (!Number.isSafeInteger(next?.epoch) || next.epoch < 0 || typeof next.presence !== "boolean" || next.epoch < spaceEpoch) return;
  // Keep the background ripple while its double-click journey leaves.
  const leavingAfterDoubleClick = pressAnimation && scenePress.dataset.double === "true" &&
    !next.presence && next.epoch === spaceEpoch + 1;
  if (!leavingAfterDoubleClick && (next.epoch !== spaceEpoch || !next.presence)) clearDesktopPress();
  if (spaceJourney && next.travelId === spaceJourney.id) {
    spaceEpoch = next.epoch;
    present = next.presence;
    lifeRevision++; lifePaint = null;
    if (!present) {
      if (!spaceJourney.source && next.epoch === spaceJourney.epoch + 1 && Number.isSafeInteger(next.clearId) && next.clearId > 0) {
        spaceJourney.clearedAtTarget = true;
      }
      confirmHidden(next);
    }
    else if (spaceJourney.source && !spaceJourney.ready && !sourceFrameVisible()) {
      player.presentCurrent(sceneSleeping() ? "sleep" : "idle");
    }
    return;
  }
  if (positionJourney) { finishPositionJourney(false); player.presentCurrent("idle"); }
  resetSpaceJourney();
  spaceEpoch = next.epoch; present = next.presence; expressionAvoid = []; resetExpressionSlot(); pendingAction = null; lifeRevision++; lifePaint = null;
  player.setPaused(paused || !present, performance.now());
  if (present) {
    if (scene) player.presentCurrent(sceneSleeping() ? "sleep" : "idle");
    if (!paused) start();
    return;
  }
  presenter.clear(); frame = null; character.removeAttribute("src");
  expressionView?.clear(); expressionFrame = null;
  character.hidden = floatingText.hidden = true;
  confirmHidden(next);
});
window.petApi.onWallpaperGrab?.(({ epoch, smoke }) => {
  if (present || !scene || epoch !== spaceEpoch || !smoke || spaceJourney) return;
  smokeTail = { smoke, smokeViewport: sceneViewport(), startAt: performance.timeOrigin + performance.now() };
  start();
});
function confirmHidden(next) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (present || spaceEpoch !== next.epoch) return;
    try { Promise.resolve(window.petApi.confirmPetSpaceHidden({ epoch: next.epoch, clearId: next.clearId })).catch(() => {}); } catch (_) {}
  }));
}
window.addEventListener("resize", () => {
  if (spaceJourney && !spaceJourney.plan) {
    reportSpaceJourney(spaceJourney, "failed");
    resetSpaceJourney();
  }
  position();
});
document.addEventListener?.("visibilitychange", () => {
  if (document.hidden) releaseTravelSmoke();
});
window.addEventListener("pagehide", releaseTravelSmoke);
