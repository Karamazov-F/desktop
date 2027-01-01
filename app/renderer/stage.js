/**
 * Stage page: draws the current pack in work-area coordinates,
 * and asks main for the mouse over the pet and interactive props.
 * Which clip shows when is decided by PetBody.
 *
 * Frames load on demand and stream: a state becomes playable once its first
 * READY_FRAMES are decoded, and the rest arrive while it plays (decoding runs
 * several times faster than playback; a frame not in yet holds the last one).
 * So idle shows quickly, and an action released earlier starts again within
 * one decode slice. Each frame file is read and decoded straight into an
 * ImageBitmap at the size it is drawn, off the main thread; alpha masks are
 * built from those small bitmaps a few frames at a time between paints.
 * Playback bitmaps keep only the visible pixels and a transparent gutter.
 * Unused clips are released after the picture changes; only the start of
 * the hanging clip is warmed before a press.
 *
 * The pet stands on the bottom edge of the work area. A move request walks
 * it left or right at one constant speed (PetMotion) while the walking clip
 * plays at its own rate: the walk-in transition plays in place, the pet
 * travels only while the walking loop is on screen, and once the distance is
 * covered it is asked back to idle (through its stop transition). Facing
 * left is the right-facing art mirrored, with a short turn in between.
 * Movement repaints at most 60 times a second.
 *
 * While the pet sleeps, is happy or
 * makes a sound, zzz, hearts or notes rise from its head (PetParticles); they
 * are drawn by code in the picture-book palette, never take the mouse, and
 * repaint at most 60 times a second like movement.
 *
 * Gestures on the pet (Haku 2026-10-28): a click squashes it and plays a short
 * action (not the one played last), a double click opens the chat page, a
 * right click opens the pet menu, and rubbing back and forth over its head
 * three times is petting: it plays "petted" (or "happy") with hearts while the
 * rubbing goes on, and goes back to idle after. The pet's visible rectangle is
 * reported to main at most 60 times a second, so the input box and menu sit
 * beside it and follow it as it walks.
 *
 * Picking up (Haku 2026-10-28): pressing on the pet and moving past the drag
 * slop lifts it and stops its previous action. The picture switches to the
 * pack's hanging clip, its airborne picture, or its default. It follows the
 * hand from the press point, easing to the clip's authored grip if present. A pet
 * leans gently with the hand's speed (a character does not). Let go,
 * a pet flies on with the hand's speed, bounces and lands with a squash and a
 * puff of dust, facing the way it flew; a character drops straight down.
 * Whatever ends a drag other than the button coming up (cancelled pointer,
 * lost capture, lost focus) lets go without a throw; hiding, a new role or a
 * new size puts the pet straight down. While it is held or flying, actions
 * from the tray, menu and autonomy are ignored, not replayed.
 *
 * One pose map takes the picture from where frameRect places it (feet at
 * footX, footY) to the screen: mirror, turn and squash around the feet, then
 * the swing around the hand. Drawing, hit testing, the head point and the
 * reported rectangle all use it.
 *
 * Pointer moves only record the latest position. The hit test runs at most
 * once per painted frame, and again when the picture changes under a still
 * cursor, so mouse polling rate never sets the IPC rate.
 */
const canvas = document.getElementById("stage");
const ctx = canvas.getContext("2d");
const travelSmokeCanvas = document.getElementById("stage-travel-smoke");
const travelSmokeCtx = travelSmokeCanvas?.getContext?.("2d");
const Geometry = window.PetGeometry;
const Body = window.PetBody;
const Motion = window.PetMotion;
const WindowPerch = window.PetWindowPerch;
const Locomotion = window.PetLocomotion;
const Particles = window.PetParticles;
const FoodPickupFx = window.PetFoodPickupFx;
const Pointer = window.PetPointer;
const Behavior = window.PetBehavior;
const Petting = window.PetPetting;
const Physics = window.PetPhysics;
const Affine = Motion.Affine;
const MASK_SIZE = 128;
const EDGE_GAP = 40;
const RENEW_MS = 400;
const SLICE = 4;                          // frames decoded and masked between two paints
const READY_FRAMES = 8;                   // a state plays once this many frames are in
const HIT_ALPHA = 0.2;                    // a fading picture stops taking the mouse below this opacity
const MOTION_MS = 1000 / 60;              // movement repaints at most this often
const RECT_MS = 1000 / 60;                // the pet's rectangle goes to main at most this often (the input box rides over the pet)
const HEAD_DEPTH = 0.3;                   // the head reaches this far below the top of the picture (frame heights)
const PARTICLE_MS = 1000 / 30;            // particles alone (rising a pixel a frame) at most this often
const MAX_STEP_MS = 50;                   // a long gap between frames (e.g. after hiding) never teleports the pet
const GRAB_EASE_MS = 120;                 // the hold point eases to the hanging clip's own point over this long
const DUST_IMPACT = 200;                  // landings faster than this (px/s) kick up dust
const REACTION_REPORT_WAIT_MS = 1500;     // maximum wait for an interaction's clip to start

let loadToken = 0;
let dialogueReady = false, dialogueLoading = false;
function updateDialogueReadiness(ready) {
  if (dialogueReady === ready) return;
  dialogueReady = ready;
  window.setStageDialogueReady?.(ready);
}
let actor = null;     // the role on screen
let incoming = null;  // a role whose idle is still loading; the old role keeps drawing meanwhile
let scale = 1;
let layout = null; // box in CSS pixels: left, top, width, height, footX, groundY
let lastKey = "";
let dirty = true;
let shown = null;  // { state, frame } of the opaque layer, for hit testing
let hover = false;
let nestHover = false;
let launcherDismissedAt = null; // cursor position when a double click opened chat
let composeHover = false;  // what main was last told about the cursor resting on the pet
let composeLifted = false; // whether that was told with the pet in the hand
let renewTimer = null;
let pointer = null;
let playStage = null, playJump = null;
let sampledPointer = null, cursorCovered = false;
let pointerMoved = false;
let press = null;
let pressSerial = 0;
let lastClick = null;      // { t, x, y } of the last click, for double clicks
let clickTimer = 0;
let lastClickAction = null;
let pokeSerial = 0;
let grabSerial = 0;
const petting = Petting.createPetting();
let pettingReaction = null;
let treePetting = false;
let layoutContext = null, layoutRevision = 0, stableLayoutSent = "", stableAnchor = null;
let stableLayoutDirty = true;
let rectSent = "";
let rectPending = null;
let rectAt = -Infinity;
let rectTimer = 0;
let visible = true;
let spaceEpoch = null, present = true;
let frameRequest = 0;
let lastPaintAt = -Infinity;
let lastMotionKey = "";
let lastStepAt = null;
let grab = null;    // the pet in the hand: { id, offset, ease, hand, foot, samples, swingX, swingAt, swing }
let flight = null;  // let go and on its way down: { body, bounce, pet, offset, vx }
let windowPerch = null;
let lastWindowBindingId = 0;
let travelAfterPerch = null;

const expressionView = window.PetExpressionView?.floating({ beforeShow: ({ kind, owner }) => {
  if (!foodPickup || foodPickup.phase === "celebrated" || owner === "food-pickup") return;
  if (foodPickup.phase === "celebrate-requested" && kind !== "model" && kind !== "think") return false;
  finishFoodPickup();
} });
const dialogueHost = document.getElementById("stage-dialogue");
window.petApi.onPetExpression?.(value => { if (visible && present && !spaceJourney) expressionView?.show(value); });
let expressionActor = null, expressionGrab = null, expressionState = null, sleepExpressionAt = 0;
// Built on the first put-down; the pick itself never runs while dragging.
let pickDropExpression = () => (pickDropExpression = globalThis.PetExpressionPick?.createDropPicker?.() ?? (() => "tea"))();
let reloadLife = null;
const life = window.PetStageLife?.create({ api: window.petApi, actor: () => actor,
  onChanged: next => {
    if (actor?.hint && (!samePerchOwner(actor.hint, next) || next.treeCanceled || next.relocating)) clearClipHint(actor);
    if (foodPickup && !ownsFoodPickup()) finishFoodPickup();
    if (flight?.probe && !samePerchOwner(flight.probe.identity, next)) discardDrop("owner-changed");
    if (windowPerch && !samePerchOwner(windowPerch.identity, next)) putDownPerch();
    playStage?.ownerChanged(next);
    stableLayoutDirty = true; dirty = true;
  },
});
window.petApi.onPetLifeSnapshot?.(next => {
  if (reloadLife) reloadLife.snapshot = next;
  else {
    const walk = actor?.place?.travel;
    life?.sync(next);
    if (walk && !actor?.place?.travel) reportMovementEnd(walk.state, "tree-canceled");
    else if (walk?.bodyRequest?.source === "tree" && !life?.current(walk.bodyRequest))
      standStill(actor, performance.now(), "tree-canceled");
  }
});
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

let behaviorClosed = false;
let nestTarget = null;
let nestArtRect = null;
let nestImage, nestDoor, nestForeground, nestMask, nestFrontMask;
// The frameless stage's CSS origin is its window origin in screen DIP.
const nestGesture = window.createNestGesture?.(canvas, event => ({
  x: window.screenX + event.clientX, y: window.screenY + event.clientY,
}));
let seatSurface = null;
function clearSeatSurface() {
  if (!seatSurface) return;
  const layer = seatSurface.canvas;
  layer.hidden = true;
  layer.width = 0;
  layer.height = 0;
  seatSurface = null;
  dirty = true;
}
function syncSeatSurface() {
  const seat = actor?.place?.inNest;
  if (!seat || !layout || !nestTarget?.artwork || !visible || !present) {
    clearSeatSurface();
    return;
  }
  const { width, height, footX, footY } = layout;
  const art = nestTarget.artwork;
  const dpr = window.devicePixelRatio || 1;
  if (seatSurface?.seat !== seat || seatSurface.width !== width || seatSurface.height !== height ||
      seatSurface.artWidth !== art.width || seatSurface.artHeight !== art.height || seatSurface.dpr !== dpr) {
    const layer = document.getElementById("stage-nest-pet");
    // Allow room for the full sprite, doorway foreground and rising particles at every seat position.
    const padding = Math.ceil(Math.max(width, height, art.width, art.height) * 2);
    if (layer.width !== Math.ceil(2 * padding * dpr)) layer.width = Math.ceil(2 * padding * dpr);
    if (layer.height !== layer.width) layer.height = layer.width;
    layer.style.width = layer.style.height = `${layer.width / dpr}px`;
    seatSurface = { seat, canvas: layer, ctx: layer.getContext("2d"), padding, width, height,
      artWidth: art.width, artHeight: art.height, dpr };
    dirty = true;
  }
  const x = Math.round(footX) - seatSurface.padding, y = Math.round(footY) - seatSurface.padding;
  if (x !== seatSurface.x || y !== seatSurface.y) {
    seatSurface.x = x; seatSurface.y = y;
    seatSurface.canvas.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }
}
function updateNestArtRect() {
  if (nestTarget?.artwork && !nestImage) {
    // Build the registered foreground once, outside animation and pointer hot paths.
    nestDoor = new Path2D(window.PetNestGeometry.NEST_ART.doorway);
    nestImage = new Image();
    nestImage.addEventListener("load", () => {
      nestForeground = document.createElement("canvas");
      nestForeground.width = nestImage.naturalWidth;
      nestForeground.height = nestImage.naturalHeight;
      const front = nestForeground.getContext("2d");
      front.drawImage(nestImage, 0, 0);
      nestMask = alphaMask(nestImage);
      front.globalCompositeOperation = "destination-out";
      front.setTransform(nestForeground.width, 0, 0, nestForeground.height, 0, 0);
      front.fill(nestDoor);
      nestFrontMask = alphaMask(nestForeground);
      updateNestArtRect();
      pointerMoved = true;
      syncPropsHover();
      dirty = true;
    });
    nestImage.src = "../assets/props/nest.png";
  }
  nestArtRect = nestTarget?.artwork && nestImage.naturalWidth
    ? window.PetNestGeometry.nestArtworkRect(nestTarget.artwork, nestImage.naturalWidth, nestImage.naturalHeight)
    : null;
}
function nestHit(x, y) {
  const rect = nestArtRect;
  if (!rect || x < rect.x || x >= rect.x + rect.width || y < rect.y || y >= rect.y + rect.height) return false;
  const mask = present && actor?.place?.inNest ? nestFrontMask : nestMask;
  return mask?.bits[Math.floor((y - rect.y) / rect.height * mask.h) * mask.w +
    Math.floor((x - rect.x) / rect.width * mask.w)] === 1;
}
const FOOD_SIZE = 42;
const foodLayer = document.getElementById("stage-food");
let food = null;
let foodDrag = null;
let foodPickup = null;
let foodFrame = 0, foodStepAt = null;
let propsHoverFrame = 0;
window.petApi.onStageFood?.(next => {
  const sameVersion = next && next.id === food?.id && next.version === food.version;
  const heldByDrag = next?.interactive && next.held && next.id === food?.id &&
    next.id === foodDrag?.id && next.version === foodDrag.version + 1;
  if (sameVersion) {
    food.interactive = next.interactive;
  } else if (heldByDrag) {
    // The hold update carries the pickup point. Let the drag frame use the latest pointer point.
    food = { ...next, image: food.image, x: food.x, y: food.y };
    queueFoodFrame();
  } else {
    if (foodFrame) cancelAnimationFrame(foodFrame);
    foodFrame = 0; foodStepAt = null;
    if (!next) {
      food = null;
      foodLayer.replaceChildren();
    } else {
      const image = food?.id === next.id ? food.image : new Image(FOOD_SIZE, FOOD_SIZE);
      if (image !== food?.image) {
        image.alt = "";
        image.onload = () => { pointerMoved = true; syncPropsHover(); };
        image.src = "../assets/props/" + next.icon;
        foodLayer.replaceChildren(image);
      }
      food = { ...next, image };
      placeFood();
    }
  }
  if (foodDrag && (!food?.interactive || (!sameVersion && !heldByDrag))) clearFoodDrag();
  pointerMoved = true;
  syncPropsHover();
  if (food && !food.held && !food.resting) queueFoodFrame();
});
window.petApi.onStageFoodEaten?.(({ id, rarity }) => {
  if (!food || food.id !== id || !visible || document.hidden || !present || spaceJourney || windowPerch || behaviorClosed ||
      !layout || !actor || actor.resourceGeneration !== loadToken) return;
  const pickup = FoodPickupFx.start({ ...food, rarity }, layout, facingSign());
  food = null;
  foodLayer.replaceChildren();
  expressionView?.clear();
  foodPickup = { ...pickup, actor, identity: life?.identity(), at: performance.now(), phase: "flight", interrupted: false };
  if (grab) {
    interruptFoodPickup();
    grab.expressionEligible = false;
  }
  dirty = true;
});

function ownsFoodPickup() {
  const identity = life?.identity();
  return foodPickup.actor === actor && actor.resourceGeneration === loadToken &&
    foodPickup.identity?.generation === identity?.generation && foodPickup.identity?.epoch === identity?.epoch;
}

function finishFoodPickup() {
  if (!foodPickup) return;
  foodPickup = null;
  dirty = true;
}

function interruptFoodPickup() {
  if (!foodPickup || foodPickup.interrupted) return;
  if (!ownsFoodPickup() || foodPickup.phase === "celebrated") { finishFoodPickup(); return; }
  foodPickup.interrupted = true;
  foodPickup.phase = "celebrate-requested";
  dirty = true;
}

function advanceFoodPickup(now) {
  if (!foodPickup) return;
  const age = now - foodPickup.at;
  if (!ownsFoodPickup()) { finishFoodPickup(); return; }
  if (foodPickup.phase === "flight" && age >= FoodPickupFx.FLIGHT_MS) {
    foodPickup.phase = "celebrate-requested";
    dirty = true;
  }
  if (foodPickup.phase === "celebrated" && age >= FoodPickupFx.END_MS) finishFoodPickup();
}

function foodHit(x, y) {
  return food?.interactive && food.image.naturalWidth > 0 && Math.hypot(x - food.x, y - food.y) <= FOOD_SIZE / 2;
}
function syncPropsHover() {
  if (present || !visible || spaceJourney) return;
  if (!nestArtRect && !nestGesture?.capturing) {
    setHover(Boolean(foodDrag || (pointer && foodHit(pointer.x, pointer.y))));
    return;
  }
  if (propsHoverFrame) return;
  propsHoverFrame = requestAnimationFrame(() => {
    propsHoverFrame = 0;
    if (present || !visible) return;
    const foodOwns = foodDrag || (pointer && foodHit(pointer.x, pointer.y));
    const nestOwns = !foodOwns && (nestGesture?.capturing || (pointer && nestHit(pointer.x, pointer.y)));
    setHover(Boolean(foodOwns || nestOwns), Boolean(nestOwns));
  });
}
function queueFoodFrame() {
  if (foodFrame) return;
  foodStepAt ??= performance.now();
  foodFrame = requestAnimationFrame(stepFood);
}
function stepFood(now) {
  foodFrame = 0;
  const dt = Math.min(MAX_STEP_MS, Math.max(0, now - foodStepAt)) / 1000;
  foodStepAt = null;
  if (!food) return;
  if (foodDrag) {
    food.x = foodDrag.point.x;
    food.y = foodDrag.point.y;
  } else if (!food.held && !food.resting) {
    const half = FOOD_SIZE / 2;
    Object.assign(food, Physics.stepFlight(food, { left: half, right: window.innerWidth - half,
      top: half, floor: window.innerHeight - half }, dt));
    if (food.resting) window.petApi.foodWorldEvent?.({ type: "settled", id: food.id, version: food.version,
      x: window.screenX + food.x, y: window.screenY + food.y }).catch(() => {});
    else { foodStepAt = now; queueFoodFrame(); }
  }
  placeFood();
  if (foodDrag) foodDrag.returning.move(foodDrag.point);
  pointerMoved = true;
  syncPropsHover();
}
function placeFood() {
  const half = FOOD_SIZE / 2;
  food.image.style.transform = `translate(${food.x - half}px, ${food.y - half}px)`;
}
function clearFoodDrag(point) {
  const { pointer: id, target, returning } = foodDrag;
  foodDrag = null;
  if (target?.hasPointerCapture?.(id)) target.releasePointerCapture(id);
  pointerMoved = true;
  return returning.finish(point);
}
function startFoodDrag(event) {
  event.preventDefault();
  const point = { x: event.clientX, y: event.clientY };
  const drag = foodDrag = { id: food.id, version: food.version, pointer: event.pointerId, point,
    returning: beginBagReturn(false, point), samples: [], at: performance.now() };
  drag.target = event.target;
  drag.target?.setPointerCapture?.(drag.pointer);
  syncComposeHover();
  syncFoodDock();
  drag.accepted = window.petApi.foodWorldEvent({ type: "hold", id: drag.id, version: drag.version, x: event.screenX, y: event.screenY })
    .catch(() => false);
  void drag.accepted.then(ok => {
    if (!ok && foodDrag === drag) {
      clearFoodDrag();
      if (food && !food.resting) queueFoodFrame();
      syncPropsHover();
    }
  });
}
function trackFoodDrag(event) {
  const now = performance.now(), point = { x: event.clientX, y: event.clientY };
  const drag = foodDrag;
  if (point.x === drag.point.x && point.y === drag.point.y) return;
  drag.samples.push({ t: now, dt: (now - drag.at) / 1000, dx: point.x - drag.point.x, dy: point.y - drag.point.y });
  while (drag.samples[0] && now - drag.samples[0].t > 120) drag.samples.shift();
  drag.point = point;
  drag.at = now;
  queueFoodFrame();
}
function endFoodDrag(event) {
  const drag = foodDrag;
  if (event) trackFoodDrag(event);
  const speed = event ? Physics.releaseVelocity(drag.samples, performance.now()) : {};
  const point = event ? { x: event.screenX, y: event.screenY } :
    { x: window.screenX + drag.point.x, y: window.screenY + drag.point.y };
  const result = clearFoodDrag(event && drag.point);
  void drag.accepted.then(ok => ok && window.petApi.foodWorldEvent({ type: result === "return" ? "return" : "release",
    id: drag.id, version: drag.version + 1, rethrow: result === "place", ...point, ...speed })).catch(() => {});
}
function onStageNest(target) {
  const previous = nestTarget;
  nestTarget = target;
  updateNestArtRect();
  if (!target) nestGesture?.cancel();
  pointerMoved = true;
  syncPropsHover();
  const seat = actor?.place?.inNest;
  if (!seat) return;
  if (target && (target.moving || previous?.moving)) {
    const sameSize = previous?.artwork?.width === target.artwork.width && previous.artwork.height === target.artwork.height;
    actor.particles?.translate(target.anchorX - seat.x, target.anchorY - seat.y);
    seat.x = target.anchorX;
    seat.y = target.anchorY;
    locate(sameSize && seatSurface?.seat === seat);
    syncSeatSurface();
    canvas.dataset.x = layout.footX.toFixed(1);
    canvas.dataset.lift = (layout.groundY - layout.footY).toFixed(1);
    if (!target.moving) reportRect(performance.now());
  } else if (!target || seat.x !== target.anchorX || seat.y !== target.anchorY) {
    standStill(actor, performance.now(), "nest-left");
    leaveNest();
    reportPlacement();
  }
}
window.petApi.onStageNest?.(onStageNest);
const interactionReports = [];
function cancelInteractionReports() {
  treePetting = false;
  clearTimeout(clickTimer);
  clickTimer = 0;
  lastClick = null;
  for (const entry of interactionReports.splice(0)) { entry.ready = true; clearTimeout(entry.timer); }
}
function treeGesture(type, point, pokeId) {
  const identity = life?.identity();
  if (!identity || !actor?.pack.behaviorTreeEnabled || behaviorClosed || !visible || !present) return;
  try { return Promise.resolve(window.petApi.reportPetTreeEvent?.({ type, identity,
    ...((type === "grab" || type === "release") && grabSerial && { grabId: grabSerial }),
    ...(point ? { point } : {}), ...(pokeId ? { pokeId } : {}) })).catch(() => false); }
  catch (_) { return undefined; }
}
window.addEventListener("beforeunload", () => { nestGesture?.cancel(); finishFoodPickup(); cancelWindowPerch("closed"); life?.reset(); behaviorClosed = true; cancelInteractionReports(); reportNoPet(); });
/** Reporting must never hold up a gesture, including when the receiving window is gone. */
function reportInteraction(kind, effects = {}, asleep, reaction, onReactionFailed, pokeId) {
  if (behaviorClosed) return;
  const entry = { owner: actor, identity: life?.identity() && { ...life.identity() }, kind, effects, asleep, reaction, pokeId, position: stagePosition(), ready: !reaction };
  interactionReports.push(entry);
  const finish = actionName => {
    if (entry.ready) return;
    entry.ready = true;
    entry.effects = { ...effects, actionName };
    clearTimeout(entry.timer);
  };
  if (reaction) {
    entry.timer = setTimeout(() => { finish(); flushInteractionReports(); }, REACTION_REPORT_WAIT_MS);
    entry.started = () => finish(currentReactionName(reaction));
    const failed = () => {
      onReactionFailed?.();
      if (entry.ready) return;
      finish();
      flushInteractionReports();
    };
    Promise.resolve(play(reaction)).then(ok => {
      if (!ok) { failed(); return; }
      if (entry.ready) return;
      entry.accepted = true;
      flushInteractionReports();
    }, failed);
  }
  flushInteractionReports();
}

function flushInteractionReports() {
  for (const entry of interactionReports) {
    if (!entry.ready && entry.accepted && entry.owner === actor && shown?.state === entry.reaction &&
        actor?.body?.state === entry.reaction && playable(actor, entry.reaction)) entry.started();
  }
  while (interactionReports[0]?.ready) {
    const entry = interactionReports.shift();
    if (entry.owner !== actor || behaviorClosed) continue;
    try {
      const payload = { kind: entry.kind, reflex: window.PetInteractionReflex(entry.kind, entry.effects) };
      if (entry.pokeId) payload.pokeId = entry.pokeId;
      if (entry.identity) Object.assign(payload, { roleId: entry.identity.roleId, generation: entry.identity.generation, epoch: entry.identity.epoch, space: "desktop" });
      if (entry.asleep !== undefined) payload.asleep = entry.asleep;
      if (entry.position !== null) payload.position = entry.position;
      Promise.resolve(window.petApi?.reportBehavior?.(payload)).catch(() => {});
    } catch (_) {}
  }
}

// A requested clip may still be loading or queued. Only name it if it is already playing.
const currentReactionName = name => name !== "idle" && actor?.body?.state === name && playable(actor, name)
  ? actor.pack.states[name]?.label : undefined;

// The native window and hit coordinates always cover the work area. Keep
// only the painted region in its backing store: each extra 3840x2100 RGBA
// front/back buffer would otherwise cost about 31 MiB, even for a tiny pet.
const viewport = { w: 0, h: 0, left: 0, top: 0, dpr: 0 };

function fitPaintRegion(look, pose, particles, dpr) {
  if (!look && !spaceJourney) return;
  const { w, h } = viewport;
  let width = w, height = h, left = 0, top = 0;
  // Travel smoke and pickups use absolute stage coordinates. The seated pet
  // already has its own surface. Keep those paths and small screens unchanged.
  if (look && !seatSurface && !spaceJourney && !foodPickup && (w > 1024 || h > 1024)) {
    const size = Math.max(1024, Math.ceil(2.5 * Math.max(layout.width, layout.height) * dpr));
    let x0 = layout.footX, x1 = x0, y0 = layout.footY, y1 = y0;
    const include = (x, y, rx, ry) => {
      x0 = Math.min(x0, x - rx); x1 = Math.max(x1, x + rx);
      y0 = Math.min(y0, y - ry); y1 = Math.max(y1, y + ry);
    };
    if (look.air?.frame) {
      const frame = look.air.frame.image;
      if (frame.bitmap) {
        const r = bitmapRect(frame);
        const rx = Math.abs(r.x + r.w / 2 - layout.footX) + r.w / 2;
        const ry = Math.abs(r.y + r.h / 2 - layout.footY) + r.h / 2;
        const radius = Math.hypot(rx * look.air.sx, ry * look.air.sy);
        include(layout.footX, layout.footY, radius, radius);
      }
    } else {
      const [a, b, c, d] = pose;
      for (const layer of look.layers) {
        const frame = look.fishing?.image ?? frameAt(layer.state, layer.frame);
        if (!frame?.bitmap) continue;
        const r = bitmapRect(frame);
        const p = Affine.apply(pose, r.x + r.w / 2, r.y + r.h / 2);
        include(p.x, p.y, (Math.abs(a * r.w) + Math.abs(c * r.h)) / 2,
          (Math.abs(b * r.w) + Math.abs(d * r.h)) / 2);
      }
    }
    for (const p of particles) include(p.x, p.y, p.size + 2, p.size + 2);
    // Quantize growth, not the painted pose. Keep a two-device-pixel gutter
    // and avoid moving the layer at all while its existing area still fits.
    const axis = (min, max, limit, old) => {
      const lo = Math.max(0, Math.floor(min * dpr) - 2);
      const hi = Math.min(limit, Math.ceil(max * dpr) + 2);
      const length = Math.min(limit, Math.max(size, Math.ceil((hi - lo) / 256) * 256));
      const start = old <= lo && old + length >= hi ? old : Math.floor((lo + hi - length) / 2);
      return [Math.max(0, Math.min(start, limit - length)), length];
    };
    [left, width] = axis(x0, x1, w, viewport.left);
    [top, height] = axis(y0, y1, h, viewport.top);
  }
  if (width !== canvas.width || height !== canvas.height || viewport.dpr !== dpr) {
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    if (canvas.style) {
      canvas.style.width = `${width / dpr}px`;
      canvas.style.height = `${height / dpr}px`;
    }
    seatedWorld = null;
  }
  if (viewport.left !== left || viewport.top !== top || viewport.dpr !== dpr) {
    if (canvas.style) canvas.style.transform = `translate3d(${left / dpr}px, ${top / dpr}px, 0)`;
    viewport.left = left; viewport.top = top; viewport.dpr = dpr;
  }
}

function fitCanvas() {
  if (spaceJourney?.stage) {
    reportSpaceJourney(spaceJourney, "failed");
    clearSpaceJourney();
  }
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr);
  if ((windowPerch || flight?.probe) && layout && (viewport.w !== w || viewport.h !== h ||
      layout.groundY !== window.innerHeight ||
      layout.maxX !== groundRange(Geometry.rendererSize(actor.pack.size, scale)).maxX)) {
    discardDrop("stage-resized");
    dropWindowPerch("stage-resized");
  }
  if (viewport.w !== w || viewport.h !== h) {
    if (flight?.jump && layout) {
      cancelJump();
      dropFromJump(performance.now(), { x: layout.footX, y: layout.footY, vy: 0 }, flight.gravity);
    }
    viewport.w = w; viewport.h = h; viewport.dpr = 0; seatedWorld = null;
  }
  relayout();
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("角色画面加载失败")); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
    image.src = url;
  });
}

const widthOf = image => image.naturalWidth || image.width;
const heightOf = image => image.naturalHeight || image.height;

let maskCanvas = null;
let cropCanvas = null;
// Geometry is prepared once per decoded image, never from a paint/hit path.
const frameCentres = new WeakMap();

function maskSize(image) {
  const k = MASK_SIZE / Math.max(widthOf(image), heightOf(image));
  return { w: Math.max(1, Math.round(widthOf(image) * k)), h: Math.max(1, Math.round(heightOf(image) * k)) };
}

/** Opaque/transparent map of one frame, sampled down to MASK_SIZE on its long side. */
function alphaMask(image) {
  const { w, h } = maskSize(image);
  maskCanvas = maskCanvas || document.createElement("canvas");
  if (maskCanvas.width !== w || maskCanvas.height !== h) { maskCanvas.width = w; maskCanvas.height = h; }
  const c = maskCanvas.getContext("2d", { willReadFrequently: true });
  c.clearRect(0, 0, w, h);
  c.drawImage(image, 0, 0, w, h);
  const data = c.getImageData(0, 0, w, h).data, bits = new Uint8Array(w * h);
  for (let i = 0; i < bits.length; i++) bits[i] = data[i * 4 + 3] > 40 ? 1 : 0;
  // The visible box (fractions of the frame), for placing the input box beside the pet.
  let left = w, right = -1, top = h, bottom = -1, sumX = 0, count = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (bits[y * w + x]) {
    sumX += x + 0.5; count++;
    if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
  }
  const box = right < 0 ? { left: 0, top: 0, right: 1, bottom: 1 } : { left: left / w, top: top / h, right: (right + 1) / w, bottom: (bottom + 1) / h };
  // The head is taken as the middle of the topmost opaque row.
  let head = { u: 0.5, v: 0 };
  for (let y = 0; y < h; y++) {
    let sum = 0, n = 0;
    for (let x = 0; x < w; x++) if (bits[y * w + x]) { sum += x; n++; }
    if (n) { head = { u: (sum / n + 0.5) / w, v: y / h }; break; }
  }
  return { w, h, bits, head, box, centre: count ? sumX / count / w : 0.5 };
}

/** Frame coordinates contained and bottom-aligned in the declared pack canvas. */
function packFrame(pack, image) {
  const ratio = Math.min(pack.size.width / widthOf(image), pack.size.height / heightOf(image));
  const w = widthOf(image) * ratio / pack.size.width, h = heightOf(image) * ratio / pack.size.height;
  return { x: (1 - w) / 2, y: 1 - h, w, h };
}

/** One constant per state, fixed by its first decoded frame, independent of tail motion. */
function stateCentre(owner, name, image, mask) {
  if (owner.centres[name] === undefined) {
    const r = packFrame(owner.pack, image);
    owner.centres[name] = r.x + mask.centre * r.w;
  }
  return owner.centres[name];
}

async function sampleOutlineFrame(owner, url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(String(response.status));
  const blob = await response.blob();
  if (!live(owner)) return null;
  const source = await createImageBitmap(blob);
  let bitmap;
  try {
    if (!live(owner)) return null;
    const { w, h } = maskSize(source);
    // Keep the decoded dimensions for pack placement and match Canvas 2D's low smoothing quality.
    bitmap = await createImageBitmap(source, { resizeWidth: w, resizeHeight: h, resizeQuality: "low" });
    if (!live(owner)) return null;
    const { centre, box } = alphaMask(bitmap);
    return { rect: packFrame(owner.pack, source), centre, box };
  } finally {
    bitmap?.close();
    source.close();
  }
}

/**
 * Load-time envelope preparation is independent of the base animation clock.
 * Each batch closes its source and mask bitmaps, retaining only numeric geometry.
 * A control anchor is published only after the complete common-state union exists.
 */
async function prepareOutline(owner) {
  let radius = 0, top = Infinity, bottom = -Infinity;
  let dropHeight = 0;
  const { pack } = owner;
  const canDrop = pack.id === "cat-niangao" && pack.kind === "pet" && pack.behaviorTreeEnabled &&
    pack.windowPerch?.perch?.frames?.length && pack.grab?.clip?.frames?.length;
  const names = Object.keys(owner.pack.states).filter(name => Body.isPlayableName(name, owner.pack) && owner.pack.states[name]?.frames?.length);
  for (const name of names) {
    const urls = owner.pack.states[name].frames;
    for (let i = 0; i < urls.length; i += SLICE) {
      if (!live(owner)) return;
      const samples = await Promise.all(urls.slice(i, i + SLICE).map(url => sampleOutlineFrame(owner, url)));
      if (!live(owner)) return;
      for (const { rect: r, centre: maskCentre, box: b } of samples) {
        const centre = owner.centres[name] ??= r.x + maskCentre * r.w;
        radius = Math.max(radius, centre - (r.x + b.left * r.w), r.x + b.right * r.w - centre);
        const frameTop = r.y + b.top * r.h;
        top = Math.min(top, frameTop);
        if (canDrop && ["idle", "walk", "run", "sleep"].includes(name)) {
          dropHeight = Math.max(dropHeight, owner.foot.y - frameTop);
        }
        bottom = Math.max(bottom, r.y + b.bottom * r.h);
      }
      await nextTask();
    }
  }
  if (!live(owner)) return;
  const outline = { radius, top, bottom };
  if (canDrop && dropHeight) {
    const height = await measureDropHeight(owner, dropHeight);
    if (!live(owner)) return;
    if (height) outline.dropHeight = height;
  }
  owner.outline = outline;
  if (owner === actor) { stableAnchor = null; relayout(); }
}

async function measureDropHeight(owner, dropHeight) {
  const { pack } = owner;

  // The general envelope also includes screen climbing. Measure just the two
  // additional clips used by a hand drop, without retaining their bitmaps.
  // Neither a missing frame nor a partial sample may relax the box limit.
  try {
    for (const name of [Body.GRAB, PERCH_IDLE]) {
      const anchor = name === Body.GRAB ? owner.foot.y : pack.windowPerch.support.y;
      const urls = clipOf(pack, name).frames;
      for (let i = 0; i < urls.length; i += SLICE) {
        const samples = await Promise.all(urls.slice(i, i + SLICE).map(url => sampleOutlineFrame(owner, url)));
        if (!live(owner)) return;
        for (const { rect, box } of samples) {
          dropHeight = Math.max(dropHeight, anchor - (rect.y + box.top * rect.h));
        }
        await nextTask();
        if (!live(owner)) return;
      }
    }
    // Two mask rows cover sampling and filtering at the top of the silhouette.
    return dropHeight + 2 / MASK_SIZE;
  } catch {
    return null; // Keep the original clearance and the completed control envelope.
  }
}

/** Foot point of the pack as a fraction of its box (pack.size). */
function footOf(pack, image) {
  if (pack.footAnchor && Number.isFinite(pack.footAnchor.x) && Number.isFinite(pack.footAnchor.y)) return pack.footAnchor;
  const scratch = document.createElement("canvas");
  const k = Math.min(1, 512 / Math.max(widthOf(image), heightOf(image)));
  scratch.width = Math.max(1, Math.round(widthOf(image) * k));
  scratch.height = Math.max(1, Math.round(heightOf(image) * k));
  const c = scratch.getContext("2d", { willReadFrequently: true });
  c.drawImage(image, 0, 0, scratch.width, scratch.height);
  const foot = Geometry.alphaFoot(c.getImageData(0, 0, scratch.width, scratch.height).data, scratch.width, scratch.height);
  // Frames are contained in the pack box, bottom aligned (as the old pet window drew them).
  const ratio = Math.min(pack.size.width / widthOf(image), pack.size.height / heightOf(image));
  return {
    x: ((pack.size.width - widthOf(image) * ratio) / 2 + foot.x * widthOf(image) * ratio) / pack.size.width,
    y: (pack.size.height - heightOf(image) * ratio + foot.y * heightOf(image) * ratio) / pack.size.height,
  };
}

/**
 * Decode target for a pack's frames: the drawn box in device pixels, given as
 * one side only so a frame keeps its own aspect. The side is chosen from the
 * first idle frame, which every frame of a pack normally matches.
 */
function decodeOptions(pack, sample) {
  const box = Geometry.rendererSize(pack.size, scale), dpr = window.devicePixelRatio || 1;
  const byWidth = box.width / widthOf(sample) <= box.height / heightOf(sample);
  return byWidth
    ? { resizeWidth: Math.max(1, Math.round(box.width * dpr)), resizeQuality: "high" }
    : { resizeHeight: Math.max(1, Math.round(box.height * dpr)), resizeQuality: "high" };
}

/** Pixel bounds of nonzero alpha, with a transparent pixel for linear filtering. */
function cropBounds(bitmap) {
  const { width, height } = bitmap;
  cropCanvas ??= document.createElement("canvas");
  if (cropCanvas.width !== width) cropCanvas.width = width;
  if (cropCanvas.height !== height) cropCanvas.height = height;
  const ctx = cropCanvas.getContext("2d", { willReadFrequently: true });
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, width, height);
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0, i = 3; y < height; y++) for (let x = 0; x < width; x++, i += 4) {
    if (!data[i]) continue;
    if (x < left) left = x;
    if (x > right) right = x;
    if (y < top) top = y;
    bottom = y;
  }
  if (right < 0) return null;
  const x = Math.max(0, left - 1), y = Math.max(0, top - 1);
  return { x, y, w: Math.min(width, right + 2) - x, h: Math.min(height, bottom + 2) - y };
}

async function decodeFrame(owner, url, active = () => true) {
  let blob;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(String(response.status));
    blob = await response.blob();
  } catch (_) {
    throw new Error("角色画面加载失败"); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
  }
  if (!active()) return null;
  const bitmap = await createImageBitmap(blob, owner.decode);
  let keepWhole = false;
  try {
    if (!active()) return null;
    const { width, height } = bitmap;
    // Keep the original mask sampling and avoid a pixel read/write round trip
    // for the retained bitmap (in particular for partially transparent colors).
    const mask = alphaMask(bitmap), bounds = cropBounds(bitmap);
    keepWhole = bounds?.w === width && bounds.h === height;
    const cropped = keepWhole ? bitmap : bounds && await createImageBitmap(bitmap, bounds.x, bounds.y, bounds.w, bounds.h);
    if (!active()) {
      if (!keepWhole) cropped?.close();
      return null;
    }
    return { frame: { bitmap: cropped, width, height, x: bounds?.x ?? 0, y: bounds?.y ?? 0 }, mask };
  } finally {
    if (!keepWhole) bitmap.close();
  }
}

const live = owner => owner === actor || owner === incoming;

function cancelStream(job) {
  if (!job) return;
  job.canceled = true;
  if (job.prefix) cancelStream(job.prefix);
  for (const { frame } of job.decoded || []) frame.bitmap?.close?.();
  job.decoded?.clear();
}

function releaseGrabTail(owner, keep) {
  cancelStream(owner.grabTail);
  owner.grabTail = null;
  for (const frame of owner.frames[Body.GRAB]?.splice(keep) || []) frame.bitmap?.close?.();
  owner.masks[Body.GRAB]?.splice(keep);
}

function release(owner, name) {
  if (owner.hint?.clip === name) {
    cancelStream(owner.hint.job);
    owner.hint = null;
  }
  cancelStream(owner.loads[name]);
  if (name === Body.GRAB) releaseGrabTail(owner, 0);
  for (const frame of owner.frames[name] || []) frame.bitmap?.close?.();
  delete owner.frames[name];
  delete owner.masks[name];
  delete owner.loads[name];
}

// Environmental art stays outside Body's selectable actions.
const PERCH_JUMP = "@perchJump", PERCH_IDLE = "@perchIdle";
const clipOf = (pack, name) => (name === Body.GRAB ? pack.grab?.clip
  : pack.windowPerch && name === PERCH_JUMP ? pack.windowPerch.jump
  : pack.windowPerch && name === PERCH_IDLE ? pack.windowPerch.perch
  : Object.prototype.hasOwnProperty.call(pack.states, name) ? pack.states[name] : null);
const playableCount = (owner, name) => name === Body.GRAB || name === Body.AIRBORNE ? 1
  : Math.min(READY_FRAMES, clipOf(owner.pack, name).frames.length);
const playable = (owner, name) => (owner.frames[name]?.length || 0) >= playableCount(owner, name);
const grabPrefix = owner => Math.min(READY_FRAMES, owner.pack.grab?.clip?.frames?.length || 0);
const usesGrabTail = (picture, prefix) => picture?.state === Body.GRAB && picture.frame >= prefix;

async function streamFrames(owner, name, limit, job, onBatch) {
  const urls = clipOf(owner.pack, name).frames;
  const list = owner.frames[name], masks = owner.masks[name];
  const decoded = job.decoded = new Set();
  const active = () => !job.canceled && live(owner);
  try {
    while (active() && list.length < limit) {
      const start = list.length;
      const end = Math.min(limit, start + (name === Body.GRAB && start === 0 ? 1 : SLICE));
      const batch = await Promise.all(urls.slice(start, end).map(async url => {
        const result = await decodeFrame(owner, url, active);
        if (!result) return null;
        if (active()) decoded.add(result);
        else result.frame.bitmap?.close();
        return result;
      }));
      if (!active()) return false;
      for (const result of batch) {
        const { frame, mask } = result;
        if (owner.pack.windowPerch && (name === PERCH_JUMP || name === PERCH_IDLE)) {
          // Both clips share the same authored canvas origin, including dangling paws.
          if (!frame.bitmap) throw new Error("Empty window perch frame");
          frame.support = owner.pack.windowPerch.support;
        } else frameCentres.set(frame, stateCentre(owner, name, frame, mask));
        list.push(frame); masks.push(mask);
        decoded.delete(result);
      }
      // The old buffer can run out between paints, before sampling notices.
      if (name === Body.GRAB) owner.body?.waitForGrabFrame(performance.now(), start);
      onBatch?.(start);
      if (end < limit) await nextTask();
    }
    return active();
  } finally {
    cancelStream(job);
  }
}

// Only loadState can promote a speculative prefix to a normal stream.
// Until then it has no effect on body state or playback receipts.
function clearClipHint(owner) {
  if (owner?.hint) release(owner, owner.hint.clip);
}

window.petApi.onPetClipHint?.(hint => {
  const owner = actor, identity = life?.identity();
  if (!owner?.body || !samePerchOwner(hint, identity) || !Number.isSafeInteger(hint.id)) return;
  const name = hint.clip;
  if (name === null) {
    if (owner.hint?.id === hint.id) clearClipHint(owner);
    return;
  }
  if (!present || !visible || grab || owner.body.held || flight || spaceJourney || identity.relocating ||
      hint.intentId !== identity.intentId || typeof name !== "string" || !Object.hasOwn(owner.pack.states, name) ||
      !owner.body.needs(name).includes(name)) return;
  clearClipHint(owner);
  if (owner.frames[name]) return;
  owner.frames[name] = [];
  owner.masks[name] = [];
  const job = {};
  owner.hint = { ...hint, job };
  job.done = streamFrames(owner, name, playableCount(owner, name), job).catch(() => {
    if (owner.hint?.job === job) clearClipHint(owner);
    return false; // A real request retries through its ordinary decode path.
  });
});

/**
 * `ready` settles when the first drawable frames arrive. `done` covers the
 * whole load, or just the resident prefix for the hanging clip.
 */
function loadState(owner, name) {
  if (owner.loads[name]) return owner.loads[name];
  owner.frames[name] ??= [];
  owner.masks[name] ??= [];
  const limit = name === Body.GRAB ? grabPrefix(owner) : clipOf(owner.pack, name).frames.length;
  let markPlayable;
  const ready = new Promise(resolve => { markPlayable = resolve; });
  const job = owner.loads[name] = { ready };
  if (owner.hint?.clip === name) {
    job.prefix = owner.hint.job;
    owner.hint = null;
  }
  const checkReady = () => { if (playable(owner, name)) markPlayable(true); };
  async function load() {
    if (job.prefix) {
      checkReady();
      await job.prefix.done;
      job.prefix = null;
      if (job.canceled || !live(owner)) return false;
      checkReady();
    }
    return streamFrames(owner, name, limit, job, checkReady);
  }
  job.done = load().catch(error => {
    if (!live(owner) || owner.loads[name] !== job) return false;
    console.warn("舞台未能载入角色动作", name, error); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
    if (name === Body.GRAB) {
      // Keep the contiguous prefix, including the picture already in use.
      delete owner.loads[name];
      return false;
    }
    if (owner === actor && owner.body && movementKind(owner) === name) {
      if (positionWalk?.walk.state === name) finishPositionWalk(false);
      standStill(owner, performance.now(), "decode-failed");
    }
    release(owner, name);
    // Never leave the body on, or heading to, a state whose frames are gone.
    owner.body?.drop(name, performance.now());
    if (owner === actor) life?.failed(name);
    return false;
  }).finally(() => {
    markPlayable(owner.loads[name] === job && playable(owner, name));
    scheduleTrim(owner);
  });
  return job;
}

function continueGrab(owner) {
  const count = owner.pack.grab?.clip?.frames?.length;
  if (!count) return;
  const prefix = loadState(owner, Body.GRAB);
  if (count <= grabPrefix(owner) || (owner.grabTail && !owner.grabTail.failed)) return;
  const job = owner.grabTail = {};
  job.done = prefix.done.then(ok => {
    if (!ok || job.canceled || !live(owner)) return false;
    return streamFrames(owner, Body.GRAB, count, job);
  }).catch(error => {
    if (owner.grabTail !== job || !live(owner)) return false;
    job.failed = true;
    console.warn("舞台未能载入角色动作", Body.GRAB, error); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
    return false;
  }).then(ok => {
    if (!ok) job.failed = true;
    return ok;
  });
}

async function loadAirborne(owner) {
  owner.airborneLoading = true;
  try {
    const result = await decodeFrame(owner, owner.pack.airborne, () => live(owner));
    if (!result) return;
    const { frame, mask } = result;
    if (!live(owner)) { frame.bitmap?.close(); return; }
    owner.frames[Body.AIRBORNE] = [frame];
    owner.masks[Body.AIRBORNE] = [mask];
  } finally {
    owner.airborneLoading = false;
  }
}

/** Includes mask storage even for fully transparent frames. */
function decodedFrameBytes(owner) {
  let bytes = 0;
  for (const [name, frames] of Object.entries(owner.frames)) {
    for (const { bitmap } of frames) if (bitmap) bytes += bitmap.width * bitmap.height * 4;
    for (const mask of owner.masks[name] || []) bytes += mask.bits.byteLength;
  }
  return bytes;
}

function trim(owner) {
  if (!owner.body || owner !== actor) return;
  const keep = owner.body.inUse();
  if (owner.hint) keep.add(owner.hint.clip);
  keep.add(Body.GRAB);
  keep.add(Body.AIRBORNE);
  if (owner.pack.windowPerch && windowPerch?.target === "window") {
    if (!onWindow()) keep.add(PERCH_JUMP);
    keep.add(PERCH_IDLE);
  }
  if (owner.pending) for (const name of owner.body.needs(owner.pending)) keep.add(name);
  // A request can advance the body before the next paint. Those pixels
  // still own hit geometry until the stage replaces them.
  const shownLayers = visible && (present || spaceJourney) ? shown?.layers : null;
  const prefix = grabPrefix(owner);
  let keepTail = shownLayers?.some(layer => usesGrabTail(layer, prefix));
  for (const layer of shownLayers || []) keep.add(layer.state);
  for (const air of [flight?.air, spaceJourney?.air, playJump?.air]) {
    if (air) {
      keep.add(air.painted.state); keep.add(air.airborne.state);
      keepTail ||= usesGrabTail(air.painted, prefix) || usesGrabTail(air.airborne, prefix);
    }
  }
  for (const name of Object.keys(owner.frames)) if (!keep.has(name)) release(owner, name);
  if (!press && !owner.body.held && owner.grabTail && !keepTail) releaseGrabTail(owner, prefix);
}

function scheduleTrim(owner) {
  if (!owner?.body || owner !== actor || owner.trimTimer != null) return;
  owner.trimTimer = setTimeout(() => {
    owner.trimTimer = null;
    trim(owner);
  }, 0);
}

/** Stream only the requested target. The body keeps the current clip
 * grounded until the first playable frames arrive. */
async function play(name, request = null, { recover = false } = {}) {
  if (!present) return false;
  const epoch = spaceEpoch;
  const owner = actor;
  const replacingWalk = owner?.place?.travel && owner.place.travel.state !== name;
  if (!owner?.body || typeof name !== "string" || !Object.prototype.hasOwnProperty.call(owner.pack.states, name)) {
    if (replacingWalk) standStill(owner, performance.now());
    if (request?.source === "tree") life?.progress("failed", request);
    return false;
  }
  if (owner.hint && owner.hint.clip !== name) clearClipHint(owner);
  const clips = owner.body.needs(name);
  scheduleTrim(owner);
  const loading = owner.body.held ? [] : clips.map(n => loadState(owner, n).ready);
  if (!clips.length || !owner.body.request(name, performance.now(), request)) {
    owner.pending = null;
    if (replacingWalk) standStill(owner, performance.now());
    else if (owner.place?.travel?.state === name) standStill(owner, performance.now(), "decode-failed");
    if (request && !recover) life?.progress("failed", request);
    return false;
  }
  // The accepted action already controls the transition. Stop moving without
  // inserting a second (idle) hop while the replacement decodes.
  if (replacingWalk) endTravel(owner, "interrupted");
  // An older request may resolve with the same clip after an interruption.
  owner.pending = name;
  owner.pendingLoad = loading;
  const loaded = await Promise.all(loading);
  const ok = loaded[clips.indexOf(name)];
  if (!present || epoch !== spaceEpoch || owner !== actor || owner.pending !== name || owner.pendingLoad !== loading || (request && !life?.current(request))) return false;
  owner.pending = null;
  owner.pendingLoad = null;
  if (ok && !owner.body.held) {
    owner.body.prepared(name, performance.now());
    return true;
  }
  if (Motion.isMoving(name)) standStill(owner, performance.now(), "decode-failed");
  if (request && !recover) life?.progress("failed", request);
  return false;
}

function closeActor(old) {
  if (!old) return;
  old.paintSource = null;
  old.particleSource = null;
  if (old === actor) { cancelInteractionReports(); life?.cancel(false); }
  clearTimeout(old.trimTimer);
  for (const name of Object.keys(old.frames)) release(old, name);
}

function clearStageActor() {
  putDown(performance.now());
  stopPositionWalk();
  finishFacing(false);
  setHover(false);
  closeActor(incoming);
  incoming = null;
  closeActor(actor);
  actor = null;
  relayout();
}

/**
 * Loads `pack` and swaps it in once its idle can play. With `keep` (the same
 * role at another scale), the body carries over: what it shows and has
 * queued is decoded at the new size first, so the action on screen goes on.
 */
async function loadActor(pack, token, { keep = null, identity = null } = {}) {
  const hasIdle = pack?.states && Object.prototype.hasOwnProperty.call(pack.states, "idle") && pack.states.idle?.frames?.length;
  if (!pack?.size || !hasIdle) { clearStageActor(); return; }
  const first = await loadImage(pack.states.idle.frames[0]);
  if (token !== loadToken) return;
  const geometry = keep?.pack === pack && keep.outline ? keep : null;
  const owner = { resourceGeneration: token, layoutIdentity: identity || keep?.layoutIdentity, packId: pack.id, pack, centres: { ...geometry?.centres }, foot: footOf(pack, first), decode: decodeOptions(pack, first), frames: {}, masks: {}, loads: {}, pending: null, body: null };
  stateCentre(owner, "idle", first, alphaMask(first));
  first.src = "";
  closeActor(incoming);
  incoming = owner;
  const idleReady = loadState(owner, "idle").ready;
  const grabReady = pack.grab?.clip?.frames?.length ? loadState(owner, Body.GRAB).ready : null;
  // Optional airborne art can arrive after the actor starts painting idle.
  if (pack.airborne) void loadAirborne(owner).catch(() => {});
  // A failed optional frame keeps the conservative canvas envelope, never a partial union.
  owner.outline = geometry?.outline || null;
  if (!owner.outline) void prepareOutline(owner).catch(error => {
    if (!live(owner)) return;
    const centre = owner.centres.idle ?? 0.5;
    owner.outline = { radius: Math.max(centre, 1 - centre), top: 0, bottom: 1 };
    console.warn("舞台未能准备角色轮廓", error); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
    if (owner === actor) relayout();
  });
  const carried = keep?.body && keep === actor && keep.packId === pack.id ? keep : null;
  // What the carried body needs right now; the old role keeps playing (and
  // taking requests) meanwhile, so this is asked again after every wait.
  const needed = () => carried ? [...carried.body.inUse(performance.now()), ...(carried.pending ? carried.body.needs(carried.pending) : [])]
    .filter(name => clipOf(pack, name)) : [];
  const failed = new Set();
  const ok = await idleReady;
  // Warm the first hanging frame before exposing this actor to input.
  if (ok && grabReady) await grabReady;
  for (let round = 0; ok && round < 8; round++) {
    const missing = needed().filter(name => !playable(owner, name) && !failed.has(name));
    if (!missing.length || token !== loadToken || incoming !== owner) break;
    const results = await Promise.all(missing.map(name => loadState(owner, name).ready));
    missing.forEach((name, i) => { if (!results[i]) failed.add(name); });
  }
  if (token !== loadToken || incoming !== owner) return;
  if (!ok) { incoming = null; closeActor(owner); throw new Error("角色待机画面加载失败"); } // i18n-keep: 舞台加载内部错误或日志，未显示给用户
  const now = performance.now();
  if (carried && carried === actor) {
    // Motion started while decoding still belongs to the actor being replaced.
    stopScaleMotion(now);
    // The body asks the holder which role's frames are ready, so it can move over.
    owner.body = carried.body;
    owner.holder = carried.holder;
    owner.holder.owner = owner;
    owner.pending = carried.pending;
    owner.place = carried.place;
    owner.particles = carried.particles;
    // Never leave the body on a state the new size has no frames for.
    for (const name of owner.body.inUse(now)) if (name !== "idle" && !playable(owner, name)) owner.body.drop(name, now);
  } else {
    // The old actor may have been picked up again while the new role loaded.
    putDown(now);
    owner.holder = { owner };
    const holder = owner.holder;
    owner.body = Body.createBody(pack, { now: performance.now(), ready: name => playable(holder.owner, name),
      grabFrames: () => holder.owner.frames[Body.GRAB]?.length || 0,
      holdPicture: () => frozenFrameFor(holder.owner, "lift"),
      failed: name => {
        if (holder.owner === actor) {
          holder.owner.pending = null;
          if (holder.owner.place?.travel?.state === name) standStill(holder.owner, performance.now(), "decode-failed");
          life?.failed(name);
        }
      } });
  }
  const previous = actor;
  owner.anchorReference = Geometry.rendererSize(owner.pack.size, 1);
  // A scale swap may have decoded only the first few frames. Keep just the
  // hit geometry of the painted pixels until paint() replaces shown.
  if (carried && shown) {
    for (const layer of [shown, ...shown.layers]) {
      const image = carried.frames[layer.state]?.[layer.frame];
      const mask = carried.masks[layer.state]?.[layer.frame];
      if (!layer.painted && image && mask) layer.painted = { rect: frameRect(image, shown.layout), mask };
    }
  } else shown = null;
  actor = owner;
  incoming = null;
  closeActor(previous);
  scheduleTrim(owner);
  lastKey = "";
  relayout();
  // A request still loading for the old size is asked again at the new one.
  if (owner.pending) play(owner.pending, life?.currentRequest());
}

/** Stable symmetric body envelope. Turning never clamps the axis sideways. */
let spaceJourney = null, scriptedFacing = null;
let positionWalk = null;
const onWindow = () => windowPerch?.phase === "standing";
const travelRange = () => onWindow() ? windowPerch.range : layout;
function stagePosition() {
  const range = travelRange();
  if (!range) return null;
  if (range.minX === range.maxX && onWindow()) return 0.5;
  if (range.maxX <= range.minX) return null;
  return Math.min(1, Math.max(0, (layout.footX - range.minX) / (range.maxX - range.minX)));
}
function reportPositionEnd(payload, arrived, pickedUp = false, point) {
  if (!payload?.positionMove) return;
  window.petApi.reportPetPositionEnd?.({
    id: payload.positionMove.id, owner: payload, arrived, pickedUp, position: stagePosition(), ...(point && { point }),
  });
}
function finishPositionWalk(arrived, pickedUp = false) {
  if (pickedUp && actor?.body) reportMovementEnd(movementKind(actor), "picked-up");
  const motion = positionWalk;
  if (!motion) return;
  positionWalk = null;
  reportPositionEnd(motion.payload, arrived, pickedUp);
}
function stopPositionWalk() {
  if (!positionWalk) return;
  const { actor: owner, walk, bodyRequest } = positionWalk;
  const ownsWalk = owner === actor && owner.place?.travel === walk;
  if (ownsWalk) standStill(owner, performance.now());
  finishPositionWalk(false);
  if (ownsWalk && life?.current(bodyRequest)) life.cancel(true, { stopTree: false });
}
window.petApi.onPetPositionStop?.(({ id, owner }) => {
  if (flight?.jump && flight.payload.positionMove.id === id && samePerchOwner(flight.payload, owner)) {
    cancelJump();
    dropFromJump(performance.now(), { x: layout.footX, y: layout.footY, vy: 0 }, flight.gravity);
    return;
  }
  if (scriptedFacing?.positionMove.id === id &&
      ["roleId", "surface", "generation", "epoch"].every(key => scriptedFacing[key] === owner?.[key])) {
    finishFacing(false);
    return;
  }
  if (positionWalk?.payload.positionMove.id !== id ||
      !["roleId", "surface", "generation", "epoch"].every(key => positionWalk.payload[key] === owner?.[key])) return;
  stopPositionWalk();
});
function travelToPosition(payload, bodyRequest) {
  const owner = actor, now = performance.now();
  if (!owner?.body || stagePosition() === null) { reportPositionEnd(payload, false); return; }
  const position = payload.positionMove.position;
  const follow = payload.positionMove.followFood;
  if (follow && (food?.id !== follow || food.held || foodDrag)) { reportPositionEnd(payload, false); return; }
  const { minX, maxX } = travelRange();
  const difference = minX + (maxX - minX) * position - owner.place.x;
  if (!follow && Math.abs(difference) < 0.01) {
    standStill(owner, now);
    reportPositionEnd(payload, true);
    return;
  }
  const walk = { state: payload.action, remaining: Math.abs(difference),
    facing: difference < 0 ? "left" : "right", seen: false, bodyRequest };
  const motion = positionWalk = { payload, actor: owner, walk, bodyRequest };
  owner.place.travel = walk;
  if (owner.body.state === walk.state && owner.place.facing !== walk.facing) owner.body.interrupt(now);
  const failed = () => { if (positionWalk === motion) stopPositionWalk(); };
  play(walk.state, bodyRequest).then(ok => { if (ok !== true) failed(); }, failed);
}
function reportSpaceJourney(journey, type, detail) {
  const { id, epoch, roleId, generation, sceneGeneration, sequence } = journey;
  window.petApi.reportPetSpaceTravel?.({ id, epoch, roleId, generation, sceneGeneration, sequence, type, ...detail });
}
/** The visible (alpha) box of one picture at the current foot, unmirrored (1) or mirrored (-1). */
function visibleBox(image, mask, sign) {
  if (!image || !mask) return null;
  const r = frameRect(image), b = mask.box, x = layout.footX;
  const a = x + sign * (r.x + b.left * r.w - x), c = x + sign * (r.x + b.right * r.w - x);
  return { left: Math.min(a, c), top: r.y + b.top * r.h, right: Math.max(a, c), bottom: r.y + b.bottom * r.h };
}
// A decoded frame and its mask. The body can sample the same held picture every frame.
const frozenPictures = new WeakMap();
function pictureAt(owner, state, frame) {
  const count = owner.frames[state]?.length || 0;
  if (!count) return null;
  const index = Math.min(frame, count - 1);
  const image = owner.frames[state][index], mask = owner.masks[state]?.[index];
  let picture = frozenPictures.get(image);
  if (!picture) {
    picture = { state, frame: index, image, mask };
    frozenPictures.set(image, picture);
  }
  return picture;
}
// Return jumps keep their painted ground frame for crouch and landing. Exits and
// lifts prefer decoded airborne art, with the last drawn idle as their fallback.
function frozenFrameFor(owner, kind, fallback) {
  if (kind === "ground") {
    const ground = shown?.layers?.find(layer => layer.alpha > 0);
    return ground && pictureAt(owner, ground.state, ground.frame) || pictureAt(owner, "idle", 0);
  }
  return pictureAt(owner, Body.AIRBORNE, 0) ?? fallback ??
    (kind === "lift" && !owner.airborneLoading ? null : pictureAt(owner, "idle", owner.lastIdleFrame ?? 0));
}
/**
 * The picture this stage would hold across the switch if the jump began now,
 * as its visible box for each facing. The exit play receipt supersedes this estimate.
 */
function handoffBodies(direction) {
  const picture = frozenFrameFor(actor, direction === "exit" ? "airborne" : "ground");
  const left = picture && visibleBox(picture.image, picture.mask, -1);
  const right = picture && visibleBox(picture.image, picture.mask, 1);
  return left && right ? { left, right } : null;
}
// Stage-local DIP bounds of the held picture at the handoff, including its
// facing and each shape the smoke needs to cover.
function handoffBounds(journey, picture) {
  const { direction, plan } = journey;
  const point = direction === "exit" ? plan.from : plan.to;
  const box = TransitionSmoke && picture && visibleBox(picture.image, picture.mask, facingSign());
  if (!box || !Physics.isPoint(point)) return null;
  const dx = point.x - layout.footX, dy = point.y - layout.footY;
  return Airborne.shapedBounds({ left: box.left + dx, top: box.top + dy, right: box.right + dx, bottom: box.bottom + dy },
    point, Airborne.handoffShapes(direction, Physics.SMOKE_COVER_MS));
}
function currentStageGeometry() {
  const { footX: x, footY: y, width, height, groundY } = layout;
  const { radius, top, bottom } = actor.outline;
  const bodies = handoffBodies(spaceJourney?.direction);
  return { foot: { x, y }, width, groundY, minY: actor.foot.y * height,
    frame: { left: x - radius * width, top: y + (top - actor.foot.y) * height,
      right: x + radius * width, bottom: y + (bottom - actor.foot.y) * height },
    ...(bodies && { bodies }), facing: actor.place.facing === "left" ? "left" : "right",
    canWalk: Boolean(clipOf(actor.pack, "walk")) };
}

const Airborne = window.PetAirborne;
const TransitionSmoke = window.PetTransitionSmoke;
let airPausedAt = null;
const airborne = Airborne?.createAirbornePlayer({
  pause: at => { airPausedAt = at; },
  resume: at => {
    airPausedAt = null;
    if (actor?.body) {
      actor.body.interrupt(at);
      dirty = true;
    }
  },
});
function beginAirborne(now, ground = frozenFrameFor(actor, "ground"), lifted = frozenFrameFor(actor, "airborne", ground)) {
  if (!ground) return null;
  return airborne?.begin({ painted: ground, airborne: lifted }, now);
}
function transformAirborne(owner, look, motion, now) {
  if (!look || (!owner.air && motion.phase !== "land")) return;
  if (owner.holdLanding && owner.air && motion.phase === "land") {
    // The cloud hiding a return was sized for this frame: keep it until the pet hides.
    look.air = { ...Airborne.shape(motion), frame: owner.air.painted };
    return;
  }
  const image = owner.air && airborne.sample(owner.air, motion, now);
  const landed = motion.phase === "land";
  if (landed) {
    owner.air = null;
    Object.assign(look, actor.body.sample(now));
  }
  look.air = image || Airborne.shape(motion);
  if (landed) look.squash = { sx: look.air.sx, sy: look.air.sy };
}
function stopJourneyMotion(journey, now, reason) {
  if (journey.air) {
    airborne.cancel(journey.air, now);
    journey.air = null;
    reportMovementEnd("jump", reason);
  }
  if (journey.walk && actor?.body) {
    standStill(actor, now, reason);
    journey.walk = null;
  }
}
function clearSpaceJourney(reason = "journey-cleared", forceIdle = false) {
  if (!spaceJourney && !travelAfterPerch) return;
  const now = performance.now();
  hideJourneySmoke();
  if (spaceJourney) stopJourneyMotion(spaceJourney, now, reason);
  if (forceIdle && spaceJourney && actor?.body) {
    actor.pending = null;
    actor.body.interrupt(now);
    lastStepAt = null;
  }
  spaceJourney = null;
  travelAfterPerch = null;
  if ((present || forceIdle) && actor?.place) {
    actor.place.lift = 0;
    actor.place.turn = null;
    if (layout) actor.place.x = Math.max(layout.minX, Math.min(layout.maxX, actor.place.x));
    locate();
  }
  if (!present) {
    shown = null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    expressionView?.clear();
  } else if (visible && !frameRequest) {
    frameRequest = requestAnimationFrame(draw);
  }
  canvas.hidden = !present;
  dirty = true;
  syncFoodDock();
}
function beginSpaceJourney(command) {
  if (command.epoch !== spaceEpoch || (command.direction === "return") !== present) return;
  if (spaceJourney?.id === command.id) return;
  if (command.direction === "return" && (windowPerch || grab || flight)) {
    discardDrop("space-travel");
    travelAfterPerch = command;
    if (onWindow()) descendWindowPerch(null);
    else if (windowPerch?.target === "window") dropWindowPerch("space-travel");
    return;
  }
  clearSpaceJourney("journey-replaced");
  stopPositionWalk();
  finishFacing(false);
  finishFoodPickup();
  leaveNest();
  clearPress();
  if (foodDrag) endFoodDrag();
  setHover(false);
  clearClipHint(actor);
  spaceJourney = { ...command, actor: null, bodyVisible: present };
  if (actor?.body) standStill(actor, performance.now(), "journey-replaced");
  syncFoodDock();
  updateDialogueReadiness(false);
  if (!frameRequest) frameRequest = requestAnimationFrame(draw);
}
function startJourneyWalk(journey, command, now) {
  const { side, edge } = command, left = side === "left";
  const direction = left ? -1 : 1;
  const { footX, width, minX, maxX } = layout;
  const radius = actor.outline.radius * width;
  const previous = journey.walk;
  if (command.kind === "approach" && direction * (footX - edge) >= 0) {
    if (previous?.kind === "edge") {
      previous.halfway = true;
      reportSpaceJourney(journey, "halfway");
      return;
    }
    if (journey.bodyVisible === false) {
      reportSpaceJourney(journey, "halfway");
      reportSpaceJourney(journey, "gate", { edge: true, stage: currentStageGeometry() });
      return;
    }
  }
  const entering = command.kind === "entry";
  const clamp = x => Math.max(minX, Math.min(maxX, x));
  const outside = edge + direction * (radius + 1);
  const inside = clamp(edge - direction * width);
  const target = command.kind === "approach" ? clamp(command.targetX) : entering ? inside : outside;
  if (entering) actor.place.x = journey.stage.canWalk ? outside : inside;
  actor.place.lift = 0;
  actor.place.turn = null;
  actor.place.facing = target < actor.place.x ? "left" : "right";
  // Place the body on the shared timeline. The gait needs the presence IPC.
  const at = entering && !present ? null : now;
  journey.walk = { kind: command.kind, target, edge, direction, at, halfway: false };
  if (journey.stage.canWalk && at !== null) play("walk");
  locate();
  dirty = true;
}
function stepJourneyWalk(journey, now, dt) {
  const walk = journey.walk;
  if (!walk) return;
  if (walk.at === null) {
    if (!present) return;
    walk.at = now;
    if (journey.stage.canWalk) play("walk");
  }
  const { target, edge, direction, kind } = walk;
  if (journey.stage.canWalk && actor.body.state !== "walk" && now - walk.at < 250) return;
  const place = actor.place;
  const distance = target - place.x, stride = Motion.speedOf("walk", layout.width) * dt;
  place.x += Math.sign(distance) * Math.min(Math.abs(distance), stride);
  locate();
  if (kind === "edge" && !walk.halfway && direction * (place.x - edge) >= 0) {
    walk.halfway = true;
    reportSpaceJourney(journey, "halfway");
  }
  if (Math.abs(distance) > stride) return;
  journey.walk = null;
  if (kind === "edge") {
    expressionView?.clear();
    journey.bodyVisible = false;
  }
  standStill(actor, now, "journey-arrived");
  dirty = true;
  if (kind === "entry") journey.normal = true;
  else reportSpaceJourney(journey, "gate", { edge: kind === "edge", stage: currentStageGeometry() });
}
function stepSpaceJourney(now, dt, look) {
  const journey = spaceJourney;
  if (!journey || !actor?.body || !layout || actor.packId !== journey.roleId || actor.resourceGeneration !== loadToken) return;
  if (!journey.actor) {
    if (!actor.outline || !look?.layers.some(layer => frameAt(layer.state, layer.frame))) return;
    journey.actor = actor;
    journey.stage = currentStageGeometry();
    reportSpaceJourney(journey, "ready", { stage: journey.stage });
  }
  if (journey.actor !== actor) return;
  stepJourneyWalk(journey, now, dt);
  if (!journey.plan) return;
  const absolute = (performance.timeOrigin ?? 0) + now;
  if (absolute < journey.startAt) return;
  const frame = Physics.sampleWallpaperTransition(journey.plan, journey.startAt, absolute);
  const wasVisible = journey.bodyVisible ?? present;
  journey.bodyVisible = frame.petVisible && !(journey.direction === "return" && journey.edgeDone);
  journey.visual = frame;
  if (!journey.bodyVisible) {
    if (wasVisible) expressionView?.clear();
    return;
  }
  if (frame.motion) {
    placeJumpFoot(frame.motion);
    if (frame.motion.phase === "land" && journey.landedAt === undefined) journey.landedAt = now;
    if (journey.air || frame.motion.phase === "land" && now - journey.landedAt < 220) transformAirborne(journey, look, frame.motion, now);
    else if (frame.motion.phase === "land") journey.normal = true;
  } else if (journey.direction === "exit" && !journey.entryStarted) {
    journey.entryStarted = true;
    // A hidden target may already have been transferred while this was queued.
    standStill(actor, now);
    startJourneyWalk(journey, { ...journey, kind: "entry" }, now);
  }
}
window.petApi.onPetSpaceTravel?.(command => {
  if (command.type === "prepare") { beginSpaceJourney(command); return; }
  if (command.type === "clear" && travelAfterPerch?.id === command.id) travelAfterPerch = null;
  const journey = spaceJourney;
  if (!journey || command.id !== journey.id || command.sequence < journey.sequence) return;
  if (command.type === "clear") {
    clearSpaceJourney(command.arrived ? "journey-arrived" : "journey-cleared", command.arrived === false);
    return;
  }
  if (!journey.actor || journey.actor !== actor || !layout) return;
  if (command.type === "play" && journey.paintReports && journey.playSequence === command.sequence) return;
  journey.sequence = command.sequence;
  const now = performance.now();
  if (command.type === "walk") {
    if (journey.plan) {
      stopJourneyMotion(journey, now, "route-changed");
      journey.plan = journey.visual = null;
      hideJourneySmoke();
    }
    startJourneyWalk(journey, command, now);
  }
  if (command.type === "play") {
    stopJourneyMotion(journey, now, "route-changed");
    const edgeDone = journey.bodyVisible === false && journey.direction === "return";
    Object.assign(journey, command, { edgeDone, playSequence: command.sequence, paintReports: new Set(),
      visual: null, normal: false, entryStarted: false });
    if (journey.direction === "exit") {
      // The destination may still hold its last sleep pose while waiting for presence.
      actor.pending = null;
      actor.body.interrupt(now);
    }
    if (journey.plan.route === "jump") {
      const exiting = journey.direction === "exit";
      const held = frozenFrameFor(actor, exiting ? "airborne" : "ground");
      journey.air = beginAirborne(now, held, exiting ? held : frozenFrameFor(actor, "airborne", held));
      journey.holdLanding = !exiting;
      const { from, to } = journey.plan;
      if (from.x !== to.x) actor.place.facing = to.x < from.x ? "left" : "right";
      actor.place.turn = null;
      const petBounds = handoffBounds(journey, held);
      const smoke = petBounds && TransitionSmoke.prepare({ wallpaperBounds: [petBounds], petBounds: [petBounds] });
      journey.smoke = smoke?.pet ?? command.smoke;
      if (exiting && petBounds) reportSpaceJourney(journey, "played", { petBounds });
    }
    canvas.hidden = false;
  }
  dirty = true;
});
function hideJourneySmoke() {
  if (!travelSmokeCtx || travelSmokeCanvas.hidden) return;
  travelSmokeCanvas.hidden = true;
  travelSmokeCanvas.width = 0;
  travelSmokeCanvas.height = 0;
}

function paintJourney(now) {
  const journey = spaceJourney;
  if (!journey?.visual) return;
  if (TransitionSmoke) {
    const dpr = window.devicePixelRatio || 1;
    const { petSmoke, dustAge } = journey.visual;
    if (travelSmokeCtx && journey.smoke && petSmoke >= 0 && petSmoke < Physics.SMOKE_CLEAR_MS) {
      const { width, height } = canvas;
      if (travelSmokeCanvas.width !== width || travelSmokeCanvas.height !== height) {
        travelSmokeCanvas.width = width;
        travelSmokeCanvas.height = height;
      }
      travelSmokeCtx.setTransform(1, 0, 0, 1, 0, 0);
      travelSmokeCtx.clearRect(0, 0, width, height);
      travelSmokeCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      TransitionSmoke.draw(travelSmokeCtx, { pet: journey.smoke }, "pet", petSmoke);
      travelSmokeCanvas.hidden = false;
    } else hideJourneySmoke();
    if (layout && dustAge >= 0) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      TransitionSmoke.drawDust(ctx, { x: layout.footX, y: layout.footY }, layout.width, dustAge);
    }
  }
  reportJourneyPaint(journey, "started");
  if (journey.direction === "exit" && present && spaceEpoch === journey.epoch + 1 &&
      journey.normal && shown?.state === "idle" && shown.layers.length) {
    reportJourneyPaint(journey, "arrived", { targetEpoch: spaceEpoch });
  }
}

function reportJourneyPaint(journey, type, detail) {
  if (journey.paintReports.has(type)) return;
  journey.paintReports.add(type);
  reportSpaceJourney(journey, type, detail);
}


const samePerchOwner = (a, b) => Boolean(a && b &&
  ["roleId", "surface", "generation", "epoch"].every(key => a[key] === b[key]));

function dropCeiling(height) {
  const full = Math.max(actor.foot.y, actor.pack.windowPerch?.support.y ?? 0) * height;
  return Math.min(full, Math.ceil((actor.outline?.dropHeight ?? 1) * height));
}

function perchGeometry(dropped = Boolean(windowPerch?.grabId)) {
  const art = actor.pack.windowPerch;
  return { minX: layout.minX, maxX: layout.maxX, groundY: layout.groundY,
    minY: dropped ? dropCeiling(layout.height) : Math.max(actor.foot.y, art?.support.y ?? 0) * layout.height,
    edgeInset: Math.max(actor.outline?.radius ?? 0.5, art ? 0.5 : 0) * layout.width,
    ...(art && { controlsInset: 150 }) };
}

function perchReport(owner, type, reason) {
  window.petApi.reportWindowPerch?.({ type, bindingId: owner.bindingId, id: owner.id, identity: owner.identity,
    ...(owner.grabId && { grabId: owner.grabId, slot: owner.slot }),
    onWindow: onWindow(), ...(reason && { reason }),
    ...(layout && { x: layout.footX, y: layout.footY }),
    ...(windowPerch === owner && { watchX: perchWatchX(owner) }) });
}

function perchWatchX(owner) {
  if (onWindow()) return layout.footX;
  return owner.target === "window" ? owner.plan.to.x : owner.supportX ?? layout.footX;
}

function takeOverBody(now) {
  stopPositionWalk();
  finishFacing(false);
  life?.cancel(true, { stopTree: false });
  actor.pending = null;
  actor.place.travel = null;
  actor.body.interrupt(now);
}

function cancelWindowPerch(reason) {
  discardDrop(reason);
  // Pickup transfers the landing to the drag. Keep its pending space request.
  if (reason !== "picked-up") travelAfterPerch = null;
  const owner = windowPerch;
  if (!owner) return false;
  windowPerch = null;
  scheduleTrim(actor);
  if (flight?.perch === owner) flight = null;
  actor.pending = null;
  actor.place.travel = null;
  actor.body.interrupt(performance.now());
  pointerMoved = dirty = true;
  perchReport(owner, "interrupted", reason);
  return true;
}

function putDownPerch() {
  if (!cancelWindowPerch("stage-cleared")) return;
  actor.place.lift = 0;
  locate();
}

function startPerchEffect(owner, now) {
  standStill(actor, now);
  owner.from = { x: layout.footX, y: layout.footY };
  owner.phase = owner.plan.mode;
  owner.at = now;
  if (owner.jumpClock && owner.phase === "jump") {
    actor.place.turn = null;
    actor.place.facing = owner.plan.to.x < owner.from.x ? "left" : "right";
  }
  if (owner.phase === "walk-off") startPerchFlight(owner);
}

function startPerchWalk(owner, gait, now) {
  const distance = owner.plan.via.x - actor.place.x;
  if (Math.abs(distance) < 0.01) {
    placePerchFoot(owner.plan.via);
    startPerchEffect(owner, now);
    return;
  }
  const walk = { state: gait, facing: distance < 0 ? "left" : "right",
    remaining: Math.abs(distance), perch: owner };
  owner.phase = "walk";
  actor.place.travel = walk;
  const failed = () => {
    if (windowPerch === owner && owner.phase === "walk") dropWindowPerch("walk-failed");
  };
  play(gait).then(ok => { if (!ok) failed(); }, failed);
}

function startPerchFlight(owner) {
  owner.phase = "fall";
  const pet = actor.pack.kind === "pet";
  flight = { body: { x: layout.footX, y: layout.footY, vx: 0, vy: 0 }, bounce: pet, pet, perch: owner,
    notifyTree: Boolean(owner.grabId && !owner.stood) };
  pointerMoved = dirty = true;
  perchReport(owner, "falling", owner.failure);
}

function dropWindowPerch(reason) {
  const owner = windowPerch;
  if (!owner) return;
  // The current fall or ground paint still owns the landing receipt.
  if (owner.phase === "fall" || (owner.target === "ground" && owner.phase === "settle")) {
    owner.failure ??= reason;
    return;
  }
  takeOverBody(performance.now());
  // A jump invalidated while approaching still owes a failure, even if its
  // feet never left the floor. It does not start a zero-height flight.
  owner.failure = reason;
  owner.target = "ground";
  scheduleTrim(actor);
  owner.readyToConfirm = false;
  if (layout.footY >= layout.groundY) {
    owner.phase = "settle";
    owner.at = performance.now() - Motion.PERCH_TIMING.settle;
    dirty = true;
  } else startPerchFlight(owner);
}

const perchGait = () => ["walk", "run", "trot"].find(name => actor.pack.states[name]?.frames?.length);

function descendWindowPerch(id) {
  const owner = windowPerch, gait = perchGait(), now = performance.now();
  const plan = WindowPerch.planPerchDown(owner.frame, perchGeometry(), { x: layout.footX, canWalk: Boolean(gait) });
  owner.id = id;
  owner.supportX = layout.footX;
  takeOverBody(now);
  if (!plan.ok) { dropWindowPerch(plan.reason); return; }
  owner.target = "ground";
  owner.plan = plan;
  if (plan.mode === "walk-off") startPerchWalk(owner, gait, now);
  else startPerchEffect(owner, now);
  dirty = true;
}

window.petApi.onWindowPerch?.(command => {
  const identity = life?.identity(), owner = windowPerch;
  if (!command || !samePerchOwner(command.identity, identity)) return;
  if (command.type === "dropMiss") {
    if (flight?.probe?.grabId === command.grabId && !flight?.drop) discardDrop("no-support");
    return;
  }
  if (!Number.isSafeInteger(command.bindingId) || command.bindingId <= 0) return;
  const { type, bindingId, id, frame } = command;
  const bound = owner?.bindingId === bindingId && samePerchOwner(owner.identity, command.identity);
  // The host checks visibility again after paint. If the surface vanished in
  // transit, integrate the same crossing step without it, including lower sills.
  const pending = bound && owner.pendingDrop;
  if (pending && type === "dropConfirmed" && command.slot === owner.slot) {
    owner.pendingDrop = null;
    return;
  }
  if (pending && (type === "invalidate" || (type === "retryDrop" && command.slot === owner.slot))) {
    windowPerch = null;
    flight = pending.flight;
    flight.body = pending.before;
    flight.retryTime = pending.dt;
    flight.landed = false;
    owner.range.lost = true;
    if (type === "invalidate") discardDrop("window-changed");
    placePerchFoot(flight.body);
    reportPlacement();
    dirty = true;
    return;
  }
  if (type === "refreshSills") {
    const drop = pending?.flight?.drop || flight?.drop;
    if (drop?.bindingId === bindingId) {
      const geometry = perchGeometry(true);
      drop.ledges = drop.ledges.filter(item => !command.removed.includes(item.slot));
      for (const { slot, frame } of command.added) {
        const range = WindowPerch.windowPerchRange(frame, geometry);
        if (range.ok) drop.ledges.push({ ...range, frame, slot });
      }
      drop.ledges.sort((a, b) => a.y - b.y);
    }
    return;
  }
  if (flight?.drop?.bindingId === bindingId && ["invalidate", "cancel", "update"].includes(type)) {
    discardDrop("window-changed");
    return;
  }
  if (type === "invalidate" || type === "cancel") {
    if (bound && (type === "invalidate" || (owner.id !== null && id === owner.id && !onWindow()))) {
      dropWindowPerch(type === "cancel" ? "cancelled"
        : typeof command.reason === "string" ? command.reason : "window-invalid");
    }
    return;
  }
  if (type === "update") {
    if (!bound || !layout || (owner.target === "ground" && ["fall", "settle"].includes(owner.phase))) return;
    const range = WindowPerch.windowPerchRange(frame, perchGeometry());
    if (owner.mochi && onWindow() && Number.isSafeInteger(command.frameId)) {
      if (command.frameId <= (owner.frameId || 0)) return;
      owner.frameId = command.frameId;
      if (command.translate) {
        // Use the current walking foot, not the observer's older snapshot.
        // Position walks re-evaluate their ratio against travelRange every tick.
        const x = WindowPerch.translatedFoot(owner.frame, frame, range, layout.footX);
        if (x === null) { dropWindowPerch("window-invalid"); return; }
        owner.frame = frame;
        owner.range = range;
        placePerchFoot({ x, y: range.y });
        dirty = true;
        return;
      }
    }
    const x = perchWatchX(owner);
    const shift = frame?.left - owner.frame.left;
    if (!range.ok || range.y !== owner.range.y || x < range.minX || x > range.maxX ||
        (shift !== 0 && shift === frame.right - owner.frame.right) ||
        (owner.target === "ground" && owner.phase === "walk" &&
          (frame.left !== owner.frame.left || frame.right !== owner.frame.right))) {
      dropWindowPerch("window-invalid");
    } else if (range.minX !== owner.range.minX || range.maxX !== owner.range.maxX || frame.bottom !== owner.frame.bottom ||
        frame.left !== owner.frame.left || frame.right !== owner.frame.right) {
      owner.frame = frame;
      owner.range = range;
      dirty = true;
    }
    return;
  }
  if (!["window", "ground", "drop"].includes(type) || !Number.isSafeInteger(id) || id <= 0) return;
  const reject = reason => perchReport(command, "rejected", reason);
  if (type === "drop") {
    if (flight?.drop?.bindingId === bindingId || bound) return;
    if (bindingId <= lastWindowBindingId || !flight?.probe || flight.probe.grabId !== command.grabId ||
        performance.now() - flight.probe.at > MAX_STEP_MS ||
        flight.drop || flight.landed || !visible || !present || !layout || !actor?.body || owner ||
        actor.resourceGeneration !== loadToken || spaceJourney || travelAfterPerch || grab) {
      reject("stale-drop");
      return;
    }
    lastWindowBindingId = bindingId;
    const geometry = perchGeometry(true);
    const ledges = (command.frames || [frame]).map((candidate, slot) =>
      ({ ...WindowPerch.windowPerchRange(candidate, geometry), frame: candidate, slot }))
      .filter(edge => edge.ok && (flight.body.vy < 0 || flight.body.y <= edge.y)).sort((a, b) => a.y - b.y);
    // The host may still be watching a fully obscured original window.
    if (!ledges.length && !(command.confirmDrop && command.frames?.length === 0)) {
      discardDrop("missed-drop"); reject("missed-drop"); return;
    }
    flight.drop = { bindingId, id, identity, grabId: command.grabId, mochi: command.mochi, confirmDrop: command.confirmDrop, ledges };
    return;
  }
  if (!visible || !present || !layout || !actor?.body || actor.resourceGeneration !== loadToken || spaceJourney || grab || flight ||
      actor.place.inNest || (type === "window" && owner) || (type === "ground" && (!bound || !onWindow()))) {
    reject("unavailable");
    return;
  }
  if (type === "ground") { descendWindowPerch(id); return; }
  if (bindingId <= lastWindowBindingId) { reject("stale-binding"); return; }
  lastWindowBindingId = bindingId;
  const geometry = perchGeometry(), gait = perchGait(), now = performance.now();
  const plan = WindowPerch.planPerchUp(frame, geometry, { x: layout.footX, canWalk: Boolean(gait),
    maxJumpHeight: layout.height * 1.5 });
  if (!plan.ok || (actor.pack.windowPerch && plan.mode !== "jump")) { reject(plan.reason); return; }
  takeOverBody(now);
  finishFoodPickup();
  const next = windowPerch = { bindingId, id, identity, frame, range: WindowPerch.windowPerchRange(frame, geometry),
    plan, target: "window", mochi: command.mochi === true };
  if (actor.pack.windowPerch) void preparePerchClips(next, actor, gait);
  else if (plan.mode === "jump") startPerchWalk(next, gait, now);
  else startPerchEffect(next, now);
  dirty = true;
  perchReport(next, "started");
});

async function preparePerchClips(owner, role, gait) {
  // Check both complete clips before leaving the ground. A corrupt tail must
  // not turn into a frozen first frame followed by a successful receipt.
  owner.phase = "loading";
  const { via, to, height } = owner.plan;
  // Leave room for a visible descent in the last third of the air frames.
  const apexHeight = Math.min(height / 2, to.y - perchGeometry().minY);
  owner.arc = Physics.planJump({ from: via, to, apexHeight });
  const loaded = owner.arc && await Promise.all([PERCH_JUMP, PERCH_IDLE].map(name => loadState(role, name).done));
  if (actor !== role || windowPerch !== owner || owner.phase !== "loading") return;
  if (!loaded?.every(Boolean) || role.resourceGeneration !== loadToken) {
    windowPerch = null;
    scheduleTrim(role);
    perchReport(owner, "rejected", "perch-unavailable");
    return;
  }
  const clock = clip => ({ count: clip.frames.length, intervalMs: 1000 / clip.fps, loop: clip.loop });
  owner.jumpClock = clock(role.pack.windowPerch.jump);
  owner.idleClock = clock(role.pack.windowPerch.perch);
  startPerchWalk(owner, gait, performance.now());
}

function perchPicture(look, state, frame) {
  Object.assign(look, { state, frame, layers: [{ state, frame, alpha: 1 }], hop: null,
    squash: { sx: 1, sy: 1, dy: 0 } });
}

// A walk or a pose can already be hopping to idle. Keep its squash and
// timing. Only a plain standing frame (not the authored landing) needs a hop.
function perchRest(owner, look, now, walk) {
  const request = life?.currentRequest();
  const explicitIdle = request?.action === "idle" && !request.seen.has("settled");
  // Keep the previous pose through walk preparation and the outgoing half
  // of the gait hop. The first actual walk frame takes over at the apex.
  if (walk && owner.resting && look.state === "idle" && !explicitIdle && !look.hop?.swapped) {
    const { squash, hop } = look;
    perchPicture(look, PERCH_IDLE, window.PetClipClock.frameIndex(owner.idleClock, now - owner.idleAt));
    look.squash = squash;
    look.hop = hop;
    return;
  }
  if (walk || look.state !== "idle" || explicitIdle) {
    owner.resting = false;
    owner.restAt = null;
    return;
  }
  const hop = look.hop;
  let squash = look.squash;
  if (hop) {
    owner.restAt = null;
    if (hop.target === "idle" && hop.swapped) {
      if (!owner.resting) owner.idleAt = now;
      owner.resting = true;
    }
    if (!owner.resting) return;
  } else if (!owner.resting || owner.restAt != null) {
    owner.restAt ??= now;
    const progress = (now - owner.restAt) / Body.HOP_MS;
    squash = Motion.hop(progress, 219);
    if (progress < Body.APEX) { look.squash = squash; return; }
    if (!owner.resting) owner.idleAt = now;
    owner.resting = true;
    if (progress >= 1) owner.restAt = null;
  }
  perchPicture(look, PERCH_IDLE, window.PetClipClock.frameIndex(owner.idleClock, now - owner.idleAt));
  look.hop = hop;
  look.squash = squash;
}

function stepPerchJump(owner, look, elapsed) {
  const { takeoff, contact } = actor.pack.windowPerch;
  const { jumpClock, arc } = owner;
  const frame = window.PetClipClock.frameIndex(jumpClock, elapsed);
  owner.airborne = frame >= takeoff && frame < contact;
  if (owner.airborne) {
    const p = (elapsed / jumpClock.intervalMs - takeoff) / (contact - takeoff);
    placePerchFoot(Physics.sampleJump(arc, arc.duration * p));
  } else if (frame >= contact) placePerchFoot(arc.to);
  if (!window.PetClipClock.finished(jumpClock, elapsed)) return perchPicture(look, PERCH_JUMP, frame);
  owner.resting = true;
  owner.idleAt = look.at;
  perchPicture(look, PERCH_IDLE, 0);
  dirty = owner.readyToConfirm = true;
}

function stepPerchEffect(owner, now, look) {
  const elapsed = now - owner.at;
  const { fade, settle } = Motion.PERCH_TIMING;
  let point;
  if (owner.phase === "jump") {
    if (owner.jumpClock) return stepPerchJump(owner, look, elapsed);
    point = Motion.perchJump(owner.from, owner.plan.to, perchGeometry().minY, elapsed);
    look.squash = point.squash;
    if (!point.done) return placePerchFoot(point);
  } else if (owner.phase === "fade") {
    if (elapsed < fade) { look.perchAlpha = 1 - elapsed / fade; return; }
    point = owner.plan.to;
  } else if (owner.phase !== "settle") return;

  if (point) {
    placePerchFoot(point);
    owner.fadeIn = owner.phase === "fade";
    owner.phase = "settle";
    owner.at = now;
    actor.body.poke(now);
    Object.assign(look, actor.body.sample(now));
  }
  if (owner.fadeIn) look.perchAlpha = Math.min(1, (now - owner.at) / fade);
  if (now - owner.at >= settle && !owner.readyToConfirm) dirty = owner.readyToConfirm = true;
}

function placePerchFoot({ x, y }) {
  actor.place.x = x;
  actor.place.lift = layout.groundY - y;
  locate();
}

function confirmPerchPaint() {
  const owner = windowPerch;
  if (!owner?.readyToConfirm || !shown?.layers.some(layer => layer.alpha > 0)) return;
  if (owner.target === "window" && owner.jumpClock && shown.state !== PERCH_IDLE) return;
  owner.readyToConfirm = false;
  if (owner.target === "window") {
    owner.stood = true;
    owner.phase = "standing";
    if (owner.grabId) reportPlacement();
    perchReport(owner, "standing");
    owner.id = null;
    dirty = true; // Publish the new standing range with the next rectangle.
    return;
  }
  windowPerch = null;
  perchReport(owner, "landed", owner.failure);
  resumeTravelAfterPerch();
}

function resumeTravelAfterPerch() {
  const next = travelAfterPerch;
  travelAfterPerch = null;
  if (next && next.epoch === spaceEpoch) beginSpaceJourney(next);
}

function playRange(box) {
  const inset = Math.min(innerWidth / 2, box.width * 0.1);
  return { minX: inset, maxX: innerWidth - inset, minY: Math.min(innerHeight * 0.5, box.height * 0.22) };
}

function groundRange(box) {
  const radius = (actor?.outline?.radius ?? 0.5) * box.width;
  return { minX: EDGE_GAP + radius, maxX: window.innerWidth - EDGE_GAP - radius };
}

/**
 * Places the pet with its feet on the taskbar edge at its own x. A new role
 * starts at the bottom-right of the work area, facing right.
 */
function relayout() {
  stableAnchor = null;
  stableLayoutDirty = true;
  locate();
  dirty = true;
}

function heldCeiling(height) {
  return actor.outline?.dropHeight ? dropCeiling(height) : actor.foot.y * height;
}

/** Works out the layout from the pet's place without asking for a repaint; walking repaints at its own rate. */
function locate(translatingSeat = false, playing = false) {
  if (!actor?.body) { layout = null; return; }
  const box = Geometry.rendererSize(actor.pack.size, scale);
  if (!actor.place) actor.place = { x: groundRange(box).maxX, facing: "right", turn: null, travel: null };
  const range = playing ? playRange(box) : groundRange(box);
  const seat = actor.place.inNest;
  if (seat) actor.place.x = seat.x;
  else if (!spaceJourney) {
    const { minX, maxX } = onWindow() ? windowPerch.range : range;
    actor.place.x = Math.min(maxX, Math.max(minX, actor.place.x));
  }
  const footX = actor.place.x;
  // A held pet, its release and the resulting perch share one physical foot.
  const ceiling = grab || flight?.pet || windowPerch?.grabId
    ? heldCeiling(box.height) : actor.foot.y * box.height;
  const lift = seat ? window.innerHeight - seat.y
    : Math.max(0, Math.min(actor.place.lift || 0, window.innerHeight - (playing ? range.minY : ceiling)));
  actor.place.lift = lift;
  const footY = window.innerHeight - lift;
  const left = footX - actor.centres.idle * box.width;
  const top = footY - actor.foot.y * box.height;
  if (!layout || layout.width !== box.width || layout.height !== box.height ||
      (!translatingSeat && (layout.footX !== footX || layout.footY !== footY))) stableLayoutDirty = true;
  layout = { left, top, width: box.width, height: box.height, footX, footY, reference: actor.anchorReference, groundY: window.innerHeight, ...range };
}

window.petApi.onFacing?.(request => {
  const current = life?.identity();
  if (!visible || !present || spaceJourney || grab || flight || (windowPerch && !onWindow()) ||
      !actor?.place || actor.place.travel || !current ||
      !["left", "right"].includes(request?.direction) ||
      !["roleId", "surface", "generation", "epoch"].every(key => request[key] === current[key])) {
    reportPositionEnd(request, false);
    return;
  }
  finishFacing(false);
  if (request.positionMove) scriptedFacing = request;
  face(actor.place, request.direction, performance.now());
  dirty = stableLayoutDirty = true;
});
function finishFacing(arrived) {
  if (!scriptedFacing) return;
  const request = scriptedFacing;
  scriptedFacing = null;
  reportPositionEnd(request, arrived);
}

/** Turns the pet to `facing`, through a short mirrored turn. */
function face(place, facing, now) {
  if (facing === place.facing) return;
  const from = place.turn ? (Motion.facingScale(place.turn, now) < 0 ? "left" : "right") : place.facing;
  place.turn = { from, to: facing, at: now };
  place.facing = facing;
}

function leaveNest() {
  const place = actor?.place;
  if (!place?.inNest) return;
  place.inNest = null;
  clearSeatSurface();
  place.lift = 0;
  locate();
  reportStableLayout();
  dirty = true;
}

function reportPlacement(request) {
  const airborne = flight || playJump || (windowPerch?.phase === "jump" && (!windowPerch.jumpClock || windowPerch.airborne));
  if (actor?.place) life?.placement?.(Boolean(actor.place.inNest), Boolean(grab), Boolean(airborne), request);
}

/**
 * A move request: walks left or right on the ground. Up and down mean
 * nothing for a pet on the taskbar, so they only play the action, if any.
 */
function travel(request, now, bodyRequest = null) {
  const owner = actor;
  if (!owner?.body || !layout) { if (bodyRequest?.source === "tree") life?.progress("failed", bodyRequest); return; }
  const has = name => Object.prototype.hasOwnProperty.call(owner.pack.states, name);
  const moving = has(request.action) && Motion.isMoving(request.action) ? request.action
    : has("walk") ? "walk" : has("run") ? "run" : null;
  if (!["left", "right", "current"].includes(request.direction) || !moving) {
    if (Motion.isMoving(request.action)) {
      standStill(owner, now);
      if (bodyRequest?.source === "tree") life?.progress("failed", bodyRequest);
    }
    else play(request.action, bodyRequest);
    return;
  }
  const perchRange = onWindow() ? windowPerch.range : null;
  // A move can arrive before resize relayout, so read the current ground bounds.
  const range = perchRange ?? groundRange(Geometry.rendererSize(owner.pack.size, scale));
  const width = perchRange ? range.maxX - range.minX : window.innerWidth;
  const autonomousMove = window.PetAutonomousMove;
  const move = autonomousMove.resolveWalkMove({ source: bodyRequest?.source, move: request, width,
    facing: owner.place.facing, targets: [
      { direction: "left", maxDistance: owner.place.x - range.minX },
      { direction: "right", maxDistance: range.maxX - owner.place.x },
    ] });
  const plan = Motion.planTravel({ from: owner.place.x, facing: owner.place.facing, direction: request.direction,
    ...move, distance: move?.distance || 0, minX: range.minX, maxX: range.maxX,
    minTravel: autonomousMove.isAutonomousMove(bodyRequest?.source) ? width * autonomousMove.minVisibleStepRatio : Motion.MIN_TRAVEL });

  if (!plan.distance) { standStill(owner, now); if (bodyRequest) life?.progress("failed", bodyRequest); return; }
  owner.place.travel = { state: moving, remaining: plan.distance, facing: plan.facing, seen: false, bodyRequest };
  // Reversals of the same gait still use one hop, with the old gait frozen.
  if (owner.body.state === moving && owner.place.facing !== plan.facing) owner.body.interrupt(now);
  play(moving, bodyRequest);
}

function reportMovementEnd(kind, reason) {
  if (reason && (Motion.isMoving(kind) || kind === "jump")) window.petApi.reportStageMotionEnd?.({ kind, reason });
}
function movementKind(owner) {
  return owner.place?.travel?.state ||
    (Motion.isMoving(owner.pending) ? owner.pending : owner.body.movement());
}

/**
 * A walk that goes nowhere (up or down, too short, no room): a pet that is
 * walking, or about to, stops and goes back to idle rather than walking on
 * the spot. One that is not walking just stays as it is.
 */
function standStill(owner, now, reason = "interrupted") {
  if (endTravel(owner, reason)) owner.body.interrupt(now);
}

function endTravel(owner, reason) {
  const kind = movementKind(owner);
  owner.place.travel = null;
  if (!kind) return false;
  owner.pending = null;
  dirty = true;
  reportMovementEnd(kind, reason);
  return true;
}

/** Moves the pet along its walk while the walking loop is on screen. */
function step(now, look, dt) {
  const place = actor?.place;
  if (!place) return;
  if (place.turn && now - place.turn.at >= Motion.TURN_MS) place.turn = null;
  if (grab) { followHand(now, look, dt); return; }
  if (flight) {
    if (flight.jump) stepJump(now, dt);
    else fly(now, dt, look);
    return;
  }
  const walk = place.travel;
  if (!look) return;
  if (windowPerch && !onWindow() && windowPerch.phase !== "walk") {
    stepPerchEffect(windowPerch, now, look);
    return;
  }
  const perched = onWindow() && windowPerch.idleClock;
  if (perched && windowPerch.mochi) perchRest(windowPerch, look, now, walk);
  if (!walk) {
    if (windowPerch?.phase === "walk") { dropWindowPerch("walk-interrupted"); return; }
    if (perched && !windowPerch.mochi && look.state === "idle" && !look.hop) {
      // Explicit idle requests still need their own painted life receipt.
      const request = life?.currentRequest();
      if (request?.action !== "idle" || request.seen.has("settled")) {
        perchPicture(look, PERCH_IDLE, window.PetClipClock.frameIndex(windowPerch.idleClock, now - windowPerch.idleAt));
      }
    }
    if (Motion.isMoving(look.state) && !look.hop && !look.preparing && !look.treeFinished) {
      standStill(actor, now, "orphaned-gait"); Object.assign(look, actor.body.sample(now));
    }
    return;
  }
  if (look.state !== walk.state) {
    // Walked, then something else took over. Until the walk first shows it
    // stays wanted, however long what plays before it takes.
    if (walk.seen) {
      place.travel = null;
      reportMovementEnd(walk.state, "interrupted");
      if (walk.perch) dropWindowPerch("walk-interrupted");
    }
    return;
  }
  if (look.frozen || (look.hop && !look.hop.swapped)) return;
  walk.seen = true;
  place.facing = walk.facing;
  place.turn = null;
  if (positionWalk?.walk === walk) {
    const { position, followFood } = positionWalk.payload.positionMove;
    if (followFood && (food?.id !== followFood || food.held || foodDrag)) { stopPositionWalk(); return; }
    const { minX, maxX } = travelRange();
    const target = followFood ? Math.max(minX, Math.min(maxX, food.x)) : minX + (maxX - minX) * position;
    const remaining = target - place.x;
    if (Math.abs(remaining) > 0.01) walk.facing = place.facing = remaining < 0 ? "left" : "right";
    walk.remaining = Math.abs(remaining);
  }
  const move = Math.min(walk.remaining, Motion.speedOf(walk.state, layout.width) * dt);
  place.x += place.facing === "left" ? -move : move;
  walk.remaining -= move;
  if (walk.perch && walk.remaining <= 0.01) {
    placePerchFoot(walk.perch.plan.via);
    startPerchEffect(walk.perch, now);
    return;
  }
  locate();
  const absolute = positionWalk?.walk === walk;
  const { minX, maxX } = travelRange();
  const reachedTarget = walk.remaining <= 0.01;
  if (reachedTarget || (!absolute && (place.x <= minX || place.x >= maxX))) {
    if (absolute && positionWalk.payload.positionMove.followFood && (!food.resting || !food.image.naturalWidth)) return;
    const reason = reachedTarget ? "arrived" : "boundary";
    if (walk.bodyRequest?.source === "tree") {
      const lastDecodedFrame = (actor.frames[walk.state]?.length || 0) - 1;
      if (lastDecodedFrame < 0) {
        if (absolute) finishPositionWalk(false);
        life?.progress("failed", walk.bodyRequest);
        standStill(actor, now, "decode-failed");
        Object.assign(look, actor.body.sample(now));
        return;
      }
      place.travel = null;
      if (absolute) positionWalk.arrived = true;
      actor.body.finishTreeMovement(now, walk.bodyRequest, lastDecodedFrame);
      reportMovementEnd(walk.state, reason);
      dirty = true;
    } else {
      if (absolute) finishPositionWalk(true);
      standStill(actor, now, reason);
    }
    Object.assign(look, actor.body.sample(now));
  }
}

/**
 * Picks the pet up at (x, y) and drops the previous action and requests.
 * The capture established at pointerdown continues until the pet is let go.
 */
function pickUp(x, y, id, now, origin) {
  if (!actor?.body || !layout) return;
  if (!origin) continueGrab(actor);
  // Rebase the press point on the current pose: the pet may have moved while pressed.
  // A pose hop lifts the image, not the physical layout. Transfer only the
  // last painted lift, before hold() clears the hop. Wallpaper has its own grip.
  const footY = layout.footY + (origin && id !== "wallpaper" ? shown?.hopY ?? 0 : 0);
  const offset = { x: (origin?.x ?? x) - layout.footX, y: (origin?.y ?? y) - footY };
  interruptFoodPickup();
  const expressionEligible = foodPickup?.phase !== "celebrate-requested";
  updateDialogueReadiness(false);
  finishPositionWalk(false, true);
  finishFacing(false);
  cancelWindowPerch("picked-up");
  cancelJump(true);
  flight = null;
  clearTimeout(clickTimer);
  clickTimer = 0;
  lastClick = null;
  pettingReaction = null;
  petting.away();
  actor.pending = null;
  actor.place.travel = null;
  const wasSeated = Boolean(actor.place.inNest);
  actor.place.inNest = null;
  clearSeatSurface();
  const tree = actor.pack.behaviorTreeEnabled;
  const asleep = tree ? life?.asleep() : life?.interrupt(now, { hold: true });
  actor.body.hold(now);
  clearClipHint(actor);
  grab = { asleep, id, expressionEligible, offset, held: { ...offset }, ease: null, hand: { x, y },
    previousHand: { x, y }, samples: [], swingX: x, swingAt: now,
    // Caught in the air, it swings on from the angle it had.
    swing: actor.pack.kind === "pet" ? { angle: actor.place.tilt?.angle || 0, vel: 0 } : null };
  // Apply the press-to-grab displacement once without treating it as throw velocity.
  if (origin) followHand(now, null, 0);
  if (wasSeated) reportStableLayout();
  reportPlacement();
  setHover(true);
  syncComposeHover(); // the press already held the cursor, so setHover may have nothing to change
  if (tree) {
    if (treePetting) treeGesture("desktopPetEnd");
    treePetting = false;
    grabSerial++;
    window.setStageDialogueGrab?.(grabSerial);
    treeGesture("grab");
  }
}

// The primary button went down on the shell, so no DOM pointer can be
// captured here. Only the matching handoff may move or release this grip.
window.petApi.onWallpaperGrab?.(({ epoch, type, x, y }) => {
  if (!present || epoch !== spaceEpoch || spaceJourney) return;
  if (type === "cancel") {
    if (grab?.id === "wallpaper") cancelPetPress();
    return;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const now = performance.now();
  if (type === "start") {
    if (!actor?.body || grab || press || foodDrag) return;
    locate();
    continueGrab(actor);
    const hold = hangingPoint() || { x: 0, y: -layout.height / 2 };
    pickUp(x, y, "wallpaper", now, { x: layout.footX + hold.x, y: layout.footY + hold.y });
  } else if (grab?.id === "wallpaper") {
    grab.hand = { x, y };
    if (type === "release") letGo(now, { thrown: true });
  }
});

/** Where the hanging clip is held, relative to the feet on screen; null until it is drawn. */
function hangingPoint() {
  const image = frameAt(Body.GRAB, 0), point = actor.pack.grab?.point;
  if (!image || !point) return null;
  const r = frameRect(image);
  return { x: facingSign() * (r.x + point.x * r.w - layout.footX), y: r.y + point.y * r.h - layout.footY };
}

/**
 * One frame in the hand: the feet follow the pointer at the hold offset
 * (easing to the hanging clip's point once it shows), the movement is kept
 * for the throw, and a pet swings from the hand.
 */
function followHand(now, look, dt) {
  const g = grab, place = actor?.place;
  if (!g || !place || !layout) return;
  if (!g.ease && look?.state === Body.GRAB) {
    const to = hangingPoint();
    if (to) g.ease = { to, at: now };
  }
  let offset = g.offset;
  if (g.ease) {
    const { to, at } = g.ease, k = Math.min(1, (now - at) / GRAB_EASE_MS), e = k * k * (3 - 2 * k);
    offset = g.held;
    offset.x = g.offset.x + (to.x - g.offset.x) * e;
    offset.y = g.offset.y + (to.y - g.offset.y) * e;
  }
  place.x = g.hand.x - offset.x;
  place.lift = layout.groundY - (g.hand.y - offset.y);
  locate();
  if (dt > 0) {
    // Project both hand positions through the same grip and bounds. Easing
    // can move the painted feet even when the hand is completely still.
    const x = Math.min(layout.maxX, Math.max(layout.minX, g.previousHand.x - offset.x));
    const y = Math.min(layout.groundY, Math.max(heldCeiling(layout.height), g.previousHand.y - offset.y));
    g.samples.push({ t: now, dt, dx: layout.footX - x, dy: layout.footY - y });
    while (g.samples.length && now - g.samples[0].t > 200) g.samples.shift();
  }
  g.previousHand.x = g.hand.x;
  g.previousHand.y = g.hand.y;
  if (!g.swing) return;
  // Use the pointer, not feet moved by the grip easing or the work-area clamp.
  // Swing has its own elapsed clock: travel/throw's 50ms cap must not turn a
  // 5fps pointer sample into four times its speed or slow the return to rest.
  const elapsed = Math.max(0, now - g.swingAt) / 1000;
  if (elapsed > 0) {
    g.swing = Motion.swing(g.swing, (g.hand.x - g.swingX) / elapsed, elapsed);
    g.swingX = g.hand.x;
    g.swingAt = now;
  }
  place.tilt = { angle: g.swing.angle, pivot: { x: layout.footX + offset.x, y: layout.footY + offset.y } };
}

/**
 * Lets go: thrown, a pet flies on with the hand's speed (the last pointer
 * position counted), a character drops straight down; otherwise it falls
 * from where it is.
 */
function letGo(now, { thrown, probe = thrown }) {
  const g = grab;
  if (!g) return;
  const dt = lastStepAt == null ? 0 : Math.min(MAX_STEP_MS, Math.max(0, now - lastStepAt)) / 1000;
  lastStepAt = now;
  followHand(now, null, dt);
  grab = null;
  window.setStageDialogueGrab?.(null);
  clearPress();
  if (!actor?.body || !actor.place || !layout) { setHover(false); return; }
  const pet = actor.pack.kind === "pet";
  const point = { x: g.hand.x, y: g.hand.y };
  // The pending perch handoff needs a ground landing, including over the nest.
  if (!travelAfterPerch && thrown && pet && actor.pack.behaviorTreeEnabled && actor.pack.states?.lie &&
      window.PetNestGeometry.nestContains(nestTarget, point)) {
    const owner = actor, seat = { x: nestTarget.anchorX, y: nestTarget.anchorY };
    actor.place.tilt = null;
    actor.body.release(now);
    actor.place.inNest = seat;
    actor.place.x = seat.x;
    actor.place.lift = layout.groundY - seat.y;
    locate();
    dirty = true;
    pointerMoved = true;
    reportPlacement();
    Promise.resolve(treeGesture("release", point)).then(accepted => {
      if (!accepted && actor === owner && owner.place.inNest === seat) leaveNest();
    });
    reportInteraction("drop", { onGround: true }, g.asleep);
    return;
  }
  const v = thrown && pet ? Physics.releaseVelocity(g.samples, now) : { vx: 0, vy: 0 };
  // Thrown fast enough, it will land facing the way it flies; its sides are kept in for that facing.
  const facing = pet && Math.abs(v.vx) > 150 ? (v.vx < 0 ? "left" : "right") : actor.place.facing;
  flight = { body: { x: layout.footX, y: layout.footY, vx: v.vx, vy: v.vy }, bounce: pet, pet, offset: g.held, facing, notifyTree: true };
  reportPlacement();
  const identity = life?.identity();
  if (probe && pet && !spaceJourney && !travelAfterPerch && identity?.roleId === "cat-niangao" &&
      actor.pack.behaviorTreeEnabled && actor.pack.windowPerch && layout.footY < layout.groundY &&
      window.petApi.reportWindowPerch) {
    flight.probe = { identity, grabId: grabSerial, at: now };
    window.petApi.reportWindowPerch({ type: "dropProbe", identity, grabId: grabSerial, minY: dropCeiling(layout.height), ...flight.body });
  }
  pointerMoved = true;
  // Use actual launch speed (characters and cancelled drags have zero), not merely pointerup.
  reportInteraction(Math.hypot(v.vx, v.vy) > 150 ? "throw" : "drop", { onGround: layout.footY >= layout.groundY }, g.asleep);
}

function placeJumpFoot(point, playing = false) {
  actor.place.x = point.x;
  actor.place.lift = layout.groundY - point.y;
  locate(false, playing);
}

function startJump(payload) {
  if (!visible || !present || !actor?.place || !layout || grab || flight || spaceJourney || windowPerch || actor.place.inNest ||
      !samePerchOwner(payload, life?.identity())) {
    reportPositionEnd(payload, false, Boolean(grab));
    return;
  }
  const request = payload.positionMove.jump;
  const from = request.from ?? { x: layout.footX, y: layout.footY };
  const jump = Physics.planJump({ ...request, from });
  if (!jump || !jumpFits(jump)) { reportPositionEnd(payload, false); return; }
  const now = performance.now();
  stopPositionWalk();
  finishFacing(false);
  const air = beginAirborne(now);
  standStill(actor, now);
  if (jump.vx) face(actor.place, jump.vx < 0 ? "left" : "right", now);
  flight = { jump, gravity: jump.gravity, payload, elapsed: 0, air };
  placeJumpFoot(from);
  updateDialogueReadiness(false);
  reportPlacement();
  dirty = true;
}

function jumpFits({ from, to, apexY }) {
  const { minX, maxX, minY, groundY } = perchGeometry();
  return apexY >= minY && [from, to].every(({ x, y }) => x >= minX && x <= maxX && y >= minY && y <= groundY);
}

function cancelJump(pickedUp = false) {
  if (!flight?.jump) return;
  if (flight.air) airborne.cancel(flight.air, performance.now());
  flight.air = null;
  reportPositionEnd(flight.payload, false, pickedUp);
}

function dropFromJump(now, point, gravity) {
  flight = { body: { x: point.x, y: point.y, vx: 0, vy: point.vy }, gravity, bounce: false, pet: false };
  if (point.y >= layout.groundY) land(now);
}

function stepJump(now, dt) {
  const f = flight;
  if (!samePerchOwner(f.payload, life?.identity()) || (spaceEpoch !== null && f.payload.epoch !== spaceEpoch) || !jumpFits(f.jump)) {
    cancelJump();
    dropFromJump(now, { x: layout.footX, y: layout.footY, vy: 0 }, f.gravity);
    return;
  }
  f.elapsed += dt;
  const point = Physics.sampleJump(f.jump, f.elapsed);
  placeJumpFoot(point);
  f.motion = { ...point, phase: point.arrived ? "land" : "air", age: 0 };
  if (point.arrived) {
    f.arrival = point;
    dirty = true;
  }
}

function discardDrop(reason) {
  if (!flight?.probe) return;
  const candidate = flight.drop;
  flight.probe = flight.drop = null;
  if (candidate) perchReport(candidate, "rejected", reason);
}

function catchDrop(f, now, look, before, dt) {
  const x = f.body.crossingX, slot = f.body.crossingIndex;
  const range = f.drop.ledges.find(edge => edge.slot === slot);
  if (!range || range.lost) return false;
  const { ledges, ...receipt } = f.drop;
  const to = { x, y: range.y };
  placePerchFoot(to);
  flight = null;
  touchDown(now, f);
  if (look) Object.assign(look, actor.body.sample(now));
  const owner = windowPerch = { ...receipt, range, frame: range.frame, slot, plan: { to }, target: "window", phase: "settle", at: now, readyToConfirm: true };
  if (receipt.confirmDrop) owner.pendingDrop = { flight: f, before, dt };
  // The landing itself uses the normal visible idle frame. Load only the
  // supported resting pose, never the takeoff animation or a second landing.
  const role = actor, clip = role.pack.windowPerch.perch;
  void loadState(role, PERCH_IDLE).done.then(ok => {
    if (!ok || actor !== role || windowPerch !== owner || owner.target !== "window") return;
    owner.idleClock = { count: clip.frames.length, intervalMs: 1000 / clip.fps, loop: clip.loop };
    owner.idleAt = performance.now();
    dirty = true;
  });
  return true;
}

/** One frame of flight: gravity and bounces inside the work area, dust at each hard landing. */
function fly(now, dt, look) {
  const f = flight, place = actor.place;
  // A close release can cross the edge before the first IPC round trip.
  // Defer at most one physics step, then integrate the saved time. A late
  // answer can never pull a falling or bouncing pet back up to the sill.
  if (f.probe?.at !== undefined) {
    const elapsed = Math.max(0, now - f.probe.at);
    if (!f.drop && elapsed < MAX_STEP_MS) return;
    dt = Math.min(elapsed, MAX_STEP_MS) / 1000;
    if (!f.drop) discardDrop("timeout");
    else delete f.probe.at;
  }
  const wasLanded = f.landed;
  const startedOnFloor = !wasLanded && f.body.y >= layout.groundY && f.body.vy >= 0;
  // The sides are locate's, for the way it will land facing.
  // Preserve the ordinary throw ceiling, but never snap a high release down.
  const ceiling = actor.foot.y * layout.height;
  const top = f.pet && actor.outline?.dropHeight ? Math.min(ceiling, f.body.y) : ceiling;
  const before = f.body;
  if (f.retryTime !== undefined) { dt = f.retryTime; delete f.retryTime; }
  f.body = Physics.stepFlight(f.body, { left: layout.minX, right: layout.maxX, top, floor: layout.groundY }, dt,
    { bounce: f.bounce, gravity: f.gravity, ledges: f.drop?.ledges });
  if (f.drop && f.body.crossingX !== undefined && catchDrop(f, now, look, before, dt)) return;
  if (f.drop && (f.body.impact > 0 || f.body.resting)) discardDrop("ground");
  place.x = f.body.x;
  place.lift = layout.groundY - f.body.y;
  locate();
  // A throw that starts on the floor can slide without recording an impact.
  // The first touch is the landing; later bounces only squash.
  if (!wasLanded && (startedOnFloor || f.body.impact > 0)) touchDown(now, f);
  else if (f.body.impact > DUST_IMPACT) actor.body.poke(now);
  if (f.pet && f.body.impact > DUST_IMPACT) {
    actor.particles?.burst("dust", now, { x: layout.footX, y: layout.groundY }, Math.round(Math.min(10, 3 + f.body.impact / 300)), layout.width);
  }
  // The swing settles while it falls, around the point it was held by.
  if (place.tilt) {
    const angle = place.tilt.angle * Math.exp(-8 * dt);
    place.tilt = Math.abs(angle) < 0.002 ? null : { angle, pivot: { x: layout.footX + f.offset.x, y: layout.footY + f.offset.y } };
  }
  if (f.body.resting) land(now);
  // draw() sampled the held picture before stepping physics. Replace it in
  // this same paint when the feet touch down, including a release on the floor.
  if (!wasLanded && f.landed && look) Object.assign(look, actor.body.sample(now));
}

/** Landing: upright and back to idle with a squash, a thrown pet turning the way it flew. */
function touchDown(now, f) {
  f.landed = true;
  actor.place.tilt = null;
  const state = actor.body.state;
  actor.body.release(now);
  if (f.perch || state === Body.GRAB || state === Body.AIRBORNE) actor.body.poke(now);
  if (f.facing) face(actor.place, f.facing, now);
  dirty = true;
}

/** At rest on the ground, landed if it had not touched down yet (it was let go on the ground, or put down). */
function land(now) {
  const f = flight;
  flight = null;
  const place = actor.place;
  place.lift = 0;
  locate();
  if (!f.landed) touchDown(now, f);
  if (f.notifyTree) treeGesture("release");
  if (f.perch) {
    f.perch.phase = "settle";
    f.perch.fadeIn = false;
    f.perch.at = now;
  } else resumeTravelAfterPerch();
  dirty = true;
}

/** Straight onto the ground with no flight: the page is hidden, or the role or its size changes. */
function putDown(now, { notifyTree = false } = {}) {
  const wasGrabbed = Boolean(grab);
  grab = null;
  if (wasGrabbed) window.setStageDialogueGrab?.(null);
  clearPress();
  if (notifyTree && treePetting) treeGesture("desktopPetEnd");
  cancelInteractionReports();
  putDownPerch();
  if (!wasGrabbed && !flight) return;
  cancelJump();
  flight = { pet: false, notifyTree };
  if (actor?.body && layout) land(now);
  else flight = null;
  scheduleTrim(actor);
}

function stopScaleMotion(now) {
  clearClipHint(actor);
  stopPositionWalk();
  if (actor.place) {
    actor.place.turn = null;
    standStill(actor, now);
  }
  finishFacing(false);
  putDown(now, { notifyTree: true });
}

/** Stable horizontal state axis, authored vertical foot, and bottom-aligned canvas. */
function frameRect(image, box = layout) {
  const ratio = Math.min(box.width / image.width, box.height / image.height);
  const w = image.width * ratio, h = image.height * ratio;
  const centre = image.support?.x ?? frameCentres.get(image) ?? actor.centres.idle;
  // footAnchor.x remains the authored foot in pack coordinates. Stage placement
  // uses the derived body axis instead, so asymmetric feet do not move the torso
  // on a turn. footAnchor.y retains its declared pack-canvas ground semantics.
  return { x: box.footX - centre * box.width + (box.width - w) / 2,
    y: box.footY - (image.support?.y ?? actor.foot.y) * box.height + box.height - h, w, h };
}

/** Place the stored pixels on the same sampling grid as the original bitmap. */
function bitmapRect(frame) {
  const { x, y, w, h } = frameRect(frame);
  const sx = w / frame.width, sy = h / frame.height;
  return { x: x + frame.x * sx, y: y + frame.y * sy,
    w: frame.bitmap.width * sx, h: frame.bitmap.height * sy };
}

// Reuse one CPU-backed source instead of feeding the accelerated stage a
// different cacheable ImageBitmap for every animation frame. Never read back
// the stage. Keep the original path for large frames and unavailable buffers.
const SOURCE_SIDE = 512; // at most 1 MiB of RGBA pixels per actor
function createPaintSource() {
  const plane = document.createElement("canvas");
  plane.width = plane.height = SOURCE_SIDE;
  const input = plane.getContext("2d", { willReadFrequently: true });
  if (!input?.isContextLost) return null;
  const source = { plane, input, last: null };
  plane.addEventListener("contextrestored", () => { source.last = null; });
  return source;
}

function drawBodyFrame(target, frame, r) {
  const { bitmap } = frame;
  const { width, height } = bitmap;
  // Keep edge clamping for art that runs right up to the original boundary.
  if (width <= SOURCE_SIDE && height <= SOURCE_SIDE &&
      frame.x + width < frame.width && frame.y + height < frame.height) {
    if (actor.paintSource === undefined) actor.paintSource = createPaintSource();
    const source = actor.paintSource;
    if (source && !source.input.isContextLost()) {
      if (source.last !== bitmap) {
        source.input.clearRect(0, 0, SOURCE_SIDE, SOURCE_SIDE);
        source.input.drawImage(bitmap, 0, 0);
        source.last = bitmap;
      }
      target.drawImage(source.plane, 0, 0, width, height, r.x, r.y, r.w, r.h);
      return;
    }
  }
  target.drawImage(bitmap, r.x, r.y, r.w, r.h);
}

/** A frame of a streaming state, or the last one decoded so far. */
function frameAt(state, frame) {
  const list = actor.frames[state];
  return list?.length ? list[Math.min(frame, list.length - 1)] : null;
}

let seatedWorld = null;
function paint(look) {
  // A prior trim may have kept the old tail for hit testing. Retry after this paint.
  if (actor?.grabTail && !press && !actor.body.held &&
      shown?.layers.some(layer => usesGrabTail(layer, grabPrefix(actor)))) scheduleTrim(actor);
  const dpr = window.devicePixelRatio || 1;
  const surface = look && seatSurface;
  // Squash and mirror around the common body/ground axis.
  const sx = look && look.squash.sx * Motion.facingScale(actor.place.turn, look.at) * (actor.place.turn ? 1 : facingSign());
  let dy = look && (look.squash.dy || 0) * layout.height / 219;
  if (dy < 0 && windowPerch?.grabId && layout.top < 0) {
    // Keep the hop, but only lift as far as the current cropped art permits.
    for (const layer of look.layers) {
      const frame = frameAt(layer.state, layer.frame);
      if (!frame?.bitmap) continue;
      const headroom = layout.footY - (layout.footY - bitmapRect(frame).y) * look.squash.sy;
      dy = Math.max(dy, -Math.max(0, headroom));
    }
  }
  const pose = look && poseMatrix(sx, look.squash.sy, dy);
  const particles = look && actor.particles.sample(look.at);
  fitPaintRegion(look, pose, particles, dpr);
  if (!surface || !seatedWorld || foodPickup || seatedWorld.pickup) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    seatedWorld = surface ? { pickup: Boolean(foodPickup) } : null;
  }
  const nestArt = actor?.place?.inNest && nestArtRect;
  if (!look) { shown = null; reportNoPet(); delete canvas.dataset.pack; delete canvas.dataset.state; canvas.dataset.frame = ""; canvas.dataset.src = ""; return; }
  const petCtx = surface?.ctx ?? ctx;
  const x = surface?.x ?? viewport.left / dpr, y = surface?.y ?? viewport.top / dpr;
  if (surface) {
    petCtx.setTransform(1, 0, 0, 1, 0, 0);
    petCtx.clearRect(0, 0, surface.canvas.width, surface.canvas.height);
    surface.canvas.hidden = false;
  }
  let observedIntent;
  const [a, b, c, d, e, f] = pose;
  petCtx.save();
  petCtx.setTransform(a * dpr, b * dpr, c * dpr, d * dpr, (e - x) * dpr, (f - y) * dpr);
  if (look.air?.frame) {
    const frame = look.air.frame.image;
    if (frame.bitmap) {
      const r = bitmapRect(frame), facing = facingSign();
      petCtx.setTransform(facing * dpr, 0, 0, dpr, (layout.footX - x) * dpr, (layout.footY - y) * dpr);
      Airborne.draw(petCtx, frame.bitmap, { x: r.x - layout.footX, y: r.y - layout.footY,
        width: r.w, height: r.h }, { x: 0, y: 0 }, { ...look.air, angle: look.air.angle * facing });
    }
  } else for (const layer of look.layers) {
    const frame = look.fishing?.image ?? frameAt(layer.state, layer.frame);
    if (!frame?.bitmap) continue;
    const r = bitmapRect(frame);
    petCtx.globalAlpha = layer.alpha * (look.perchAlpha ?? 1);
    drawBodyFrame(petCtx, frame, r);
    // A decoded state may still be fully faded, edge-on, travelling, or outside
    // the stage. Bind the actual draw to this intent, not a cached older pose.
    if (!look.fishing && layer.state === look.state && petCtx.globalAlpha > 0 && sx && !spaceJourney &&
        !grab && !flight && present && visible && !document.hidden && life?.identity()?.observe) {
      observedIntent = life.identity().intentId;
    }
  }
  petCtx.globalAlpha = 1;
  petCtx.restore();
  if (nestArt && nestForeground) {
    petCtx.setTransform(dpr, 0, 0, dpr, -x * dpr, -y * dpr);
    petCtx.drawImage(nestForeground, nestArt.x, nestArt.y, nestArt.width, nestArt.height);
  }
  paintParticles(petCtx, dpr, look.at, x, y, particles);
  const drawn = layer => ({ state: layer.state, frame: Math.min(layer.frame, (actor.frames[layer.state]?.length || 1) - 1),
    alpha: (layer.alpha ?? 1) * (look.perchAlpha ?? 1) });
  shown = { ...drawn(look), observedIntent, layers: look.layers.filter(layer => actor.frames[layer.state]?.length).map(drawn), squash: { sx, sy: look.squash.sy },
    inverse: Affine.invert(pose), layout, hopY: look.hop ? dy : 0, surfaceX: x, surfaceY: y };
  if (look.fishing) {
    shown.painted = shown.layers[0].painted = { rect: frameRect(look.fishing.image), mask: look.fishing.mask };
  }
  // Hit-test the same airborne picture, pivot and mirror that were just drawn.
  if (playJump && look.air?.frame) {
    const { frame, angle, sx: stretch, sy } = look.air;
    shown.layers = [{ ...frame, alpha: 1, painted: { mask: frame.mask, rect: frameRect(frame.image) } }];
    shown.inverse = Affine.invert(Affine.compose(Affine.rotateAbout(angle, layout.footX, layout.footY),
      poseMatrix(facingSign() * stretch, sy)));
  }
  if (!look.air?.frame && shown.state === "idle") actor.lastIdleFrame = shown.frame;
  canvas.dataset.pack = actor.packId;
  canvas.dataset.x = layout.footX.toFixed(1);
  canvas.dataset.lift = (layout.groundY - layout.footY).toFixed(1);
  canvas.dataset.tilt = (actor.place.tilt?.angle || 0).toFixed(4);
  canvas.dataset.facing = actor.place.facing;
  reportRect(look.at);
  canvas.dataset.state = look.state;
  canvas.dataset.frame = String(look.frame);
  canvas.dataset.src = look.fishing?.key || (look.state === Body.AIRBORNE ? actor.pack.airborne : clipOf(actor.pack, look.state)?.frames[shown.frame]) || "";
}

const facingSign = () => (actor?.place?.facing === "left" ? -1 : 1);

/**
 * The pose map (canvas order, CSS px): the picture as frameRect places it,
 * scaled by `sx` (mirror, turn, squash) and `sy` around the feet, then turned
 * by the swing around the hand.
 */
function poseMatrix(sx, sy, dy = 0) {
  const scaled = [sx, 0, 0, sy, layout.footX * (1 - sx), layout.footY * (1 - sy) + dy];
  const tilt = actor.place.tilt;
  return tilt?.angle ? Affine.compose(Affine.rotateAbout(tilt.angle, tilt.pivot.x, tilt.pivot.y), scaled) : scaled;
}

/** Where particles rise from: just above the head of the picture on screen, mirrored as it is drawn now. */
function headPoint(look) {
  const frame = Math.min(look.frame, (actor.frames[look.state]?.length || 1) - 1);
  const image = actor.frames[look.state]?.[frame], mask = actor.masks[look.state]?.[frame];
  if (!image || !mask) return null;
  const r = frameRect(image);
  // Mid-turn the picture still faces the old way until it is edge-on.
  const drawnSign = actor.place.turn ? Math.sign(Motion.facingScale(actor.place.turn, look.at)) || facingSign() : facingSign();
  return Affine.apply(poseMatrix(drawnSign, 1), r.x + mask.head.u * r.w, r.y + mask.head.v * r.h - 0.04 * r.h);
}

window.getStageExpressionHead = () => {
  if (!actor || !layout || !shown) return null;
  const sx = Math.sign(shown.squash.sx) || facingSign();
  return window.PetExpressionSlot.stageHead(actor, layout, sx < 0 ? "left" : "right");
};

const PARTICLE_STYLE = Object.freeze({
  hearts: { fill: "#F28C9A", line: "#C8566A" },
  zzz: { fill: "#8C9EDB", line: "rgba(255, 255, 255, 0.9)" },
  notes: { fill: "#E8A23A", line: "#A86A1E" },
  dust: { fill: "rgb(176, 160, 140)", line: "rgb(176, 160, 140)" },
});

// Outlines fade faster than fills (alpha squared), so a fading particle never
// leaves a dark ring on a dark desktop.
function paintHeart(ctx, size, alpha) {
  const s = size / 2;
  ctx.beginPath();
  ctx.moveTo(0, s * 0.7);
  ctx.bezierCurveTo(-s * 1.2, -s * 0.1, -s * 0.6, -s * 1.0, 0, -s * 0.4);
  ctx.bezierCurveTo(s * 0.6, -s * 1.0, s * 1.2, -s * 0.1, 0, s * 0.7);
  ctx.closePath();
  ctx.globalAlpha = alpha;
  ctx.fill();
  ctx.globalAlpha = alpha * alpha;
  ctx.stroke();
}

function paintZ(ctx, size, alpha) {
  // First use of a font can stall the renderer in the middle of a hop.
  const x = size * 0.20, y = size * 0.22;
  ctx.beginPath();
  ctx.moveTo(-x, -y);
  ctx.lineTo(x, -y);
  ctx.lineTo(-x, y);
  ctx.lineTo(x, y);
  ctx.lineCap = "round";
  const width = ctx.lineWidth;
  ctx.lineWidth = width * 2;
  ctx.globalAlpha = alpha * alpha;
  ctx.stroke();
  ctx.strokeStyle = ctx.fillStyle;
  ctx.lineWidth = width;
  ctx.globalAlpha = alpha;
  ctx.stroke();
}

function paintNote(ctx, size, alpha) {
  const s = size / 2;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  ctx.ellipse(-s * 0.3, s * 0.55, s * 0.38, s * 0.28, -0.4, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillRect(s * 0.02, -s * 0.9, s * 0.14, s * 1.45);
  // The flag is drawn in the note's own colour; only the head has an outline.
  const line = ctx.strokeStyle;
  ctx.strokeStyle = ctx.fillStyle;
  ctx.beginPath();
  ctx.moveTo(s * 0.16, -s * 0.9);
  ctx.quadraticCurveTo(s * 0.75, -s * 0.55, s * 0.55, -s * 0.05);
  ctx.lineWidth = s * 0.16;
  ctx.stroke();
  ctx.strokeStyle = line;
  ctx.lineWidth = Math.max(1, size * 0.1);
  ctx.globalAlpha = alpha * alpha;
  ctx.beginPath();
  ctx.ellipse(-s * 0.3, s * 0.55, s * 0.38, s * 0.28, -0.4, 0, Math.PI * 2);
  ctx.stroke();
}

/** Particles over the pet, never mirrored or squashed with it. */
function paintParticles(ctx, dpr, at, x, y, list = actor.particles.sample(at)) {
  canvas.dataset.particles = String(list.length);
  if (!list.length) return;
  // Group the same vector paths in device pixels. Keep the stage accelerated.
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const p of list) {
    const sx = (p.x - x) * dpr, sy = (p.y - y) * dpr;
    const pad = (p.size + 2) * dpr + 1;
    left = Math.min(left, Math.floor(sx - pad));
    top = Math.min(top, Math.floor(sy - pad));
    right = Math.max(right, Math.ceil(sx + pad));
    bottom = Math.max(bottom, Math.ceil(sy + pad));
  }
  const w = right - left, h = bottom - top;
  if (w > 0 && h > 0 && w <= SOURCE_SIDE && h <= SOURCE_SIDE) {
    if (actor.particleSource === undefined) actor.particleSource = createPaintSource();
    const source = actor.particleSource;
    if (source && !source.input.isContextLost()) {
      source.input.setTransform(1, 0, 0, 1, 0, 0);
      source.input.clearRect(0, 0, w, h);
      drawParticlePaths(source.input, list, dpr, -x * dpr - left, -y * dpr - top);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(source.plane, 0, 0, w, h, left, top, w, h);
      return;
    }
  }
  drawParticlePaths(ctx, list, dpr, -x * dpr, -y * dpr);
}

function drawParticlePaths(ctx, list, dpr, tx, ty) {
  ctx.setTransform(dpr, 0, 0, dpr, tx, ty);
  for (const p of list) {
    const style = PARTICLE_STYLE[p.kind];
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.rotate(p.tilt);
    ctx.fillStyle = style.fill;
    ctx.strokeStyle = style.line;
    ctx.lineWidth = Math.max(1, p.size * 0.1);
    ctx.lineJoin = "round";
    if (p.kind === "dust") { ctx.globalAlpha = p.alpha; ctx.beginPath(); ctx.arc(0, 0, p.size / 2, 0, Math.PI * 2); ctx.fill(); }
    else if (p.kind === "hearts") paintHeart(ctx, p.size, p.alpha);
    else if (p.kind === "zzz") paintZ(ctx, p.size, p.alpha);
    else paintNote(ctx, p.size, p.alpha);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}

const fishing = window.MochiFishing?.createPlayer(alphaMask, active => {
  const identity = life?.identity();
  if (identity) void window.petApi.reportBodyProgress({ ...identity, type: "fishing", active }).catch(() => {});
});
let fishingLevel = null;
function sampleFishing(look, now) {
  const idle = fishingLevel && actor?.packId === "cat-niangao" && present && visible && !document.hidden &&
    window.MochiFishing.idlePose(look) &&
    !actor.pending && !actor.place.inNest && !actor.place.turn && !actor.place.travel &&
    !windowPerch && !spaceJourney && !positionWalk && !scriptedFacing && !playStage?.mode && !playStage?.dragging &&
    !press && !grab && !flight && !foodPickup && !foodDrag && !nestGesture?.capturing && !window.petFoodDock?.dragging &&
    !petting.rubbing(now) && Math.abs(layout.footY - layout.groundY) < 1;
  const distance = idle && window.MochiFishing.zone(layout, sampledPointer, facingSign(), innerWidth, innerHeight);
  const frame = fishing.sample(now, fishingLevel, distance);
  if (frame) look.fishing = frame;
}

function draw(now) {
  if (!present && !spaceJourney) { frameRequest = 0; return; }
  frameRequest = visible || spaceJourney ? requestAnimationFrame(draw) : 0;
  if (airPausedAt !== null && !flight?.air && !spaceJourney?.air && !playJump?.air && airborne.cancelActive(now))
    reportMovementEnd("jump", "orphaned-air");
  let look = actor?.body && layout ? actor.body.sample(airPausedAt ?? now) : null;
  if (look) look.at = now;
  const dt = lastStepAt == null ? 0 : Math.min(MAX_STEP_MS, Math.max(0, now - lastStepAt)) / 1000;
  lastStepAt = now;
  const wasFlying = Boolean(flight);
  const playBox = playStage?.drawing && visible && present && look && !spaceJourney ? {
    w: innerWidth, h: innerHeight, x: layout.footX, y: layout.footY, ...playRange(layout),
    size: layout.width, speed: Math.max(320, Motion.speedOf("run", layout.width)),
  } : null;
  if (spaceJourney) {
    stepSpaceJourney(now, dt, look);
    if (spaceJourney.bodyVisible === false || (!present && !spaceJourney.bodyVisible)) look = null;
  } else if (!playBox || !playStage.frame(playBox, now, dt, look, sampledPointer || pointer)) step(now, look, dt);
  if (flight?.jump && flight.motion) transformAirborne(flight, look, flight.motion, now);
  if (positionWalk && (positionWalk.actor !== actor || (!positionWalk.arrived && positionWalk.walk !== actor?.place?.travel)))
    finishPositionWalk(false);
  if (visible && look && expressionActor !== actor) {
    expressionActor = actor;
    expressionState = null;
    expressionGrab = null;
    expressionView?.clear();
  }
  advanceFoodPickup(now);
  if (foodPickup && !foodPickup.interrupted && look && now - foodPickup.at < FoodPickupFx.HOP.ms) {
    const { ms, lift, squash } = FoodPickupFx.HOP;
    look.squash = Motion.hop((now - foodPickup.at) / ms, 219, lift, squash);
  }
  if (look) {
    if (!actor.particles) actor.particles = Particles.createParticles();
    // Being petted always gives hearts, whatever plays; a transition clip
    // never gives off particles, whatever it is called.
    const kind = petting.rubbing(now) && !grab && !flight ? "hearts"
      : actor.pack.transitionClips?.includes(look.state) ? null : Particles.kindFor(look.state);
    actor.particles.update(now, { kind, origin: kind ? headPoint(look) : null, width: layout.width, facing: actor.place.facing });
  }
  // The key uses the frame that can actually be drawn, so a streamed frame
  // arriving under a held picture repaints at once.
  const drawable = l => Math.min(l.frame, (actor.frames[l.state]?.length || 1) - 1);
  const facing = actor?.place?.turn ? Motion.facingScale(actor.place.turn, now).toFixed(3) : facingSign();
  if (fishing) sampleFishing(look, now);
  const key = look?.fishing?.key ?? (look ? look.layers.map(l => `${l.state}:${drawable(l)}:${l.alpha.toFixed(3)}`).join("|") + "|" + look.squash.sy.toFixed(4) + "|" + (look.squash.dy || 0).toFixed(4) + "|" + look.perchAlpha : "");
  if (look) syncSeatSurface();
  else clearSeatSurface();
  const footKey = seatSurface ? "nest" : look && `${layout.footX.toFixed(1)}|${layout.footY.toFixed(1)}`;
  // Rising particles count as movement, but alone they rise less than a pixel
  // a frame, so they repaint 30 times a second (a long sleep stays cheap).
  const motionKey = look ? `${footKey}|${(actor.place.tilt?.angle || 0).toFixed(4)}|${facing}|${actor.particles.alive ? Math.floor(now / PARTICLE_MS) : ""}` : "";
  // A new picture repaints at once; moving or turning alone at most 60 times a second.
  const pickupBeforeReflexes = foodPickup?.interrupted ? null : foodPickup;
  let repaint = dirty || Boolean(spaceJourney?.visual || look?.air) || key !== lastKey || ((pickupBeforeReflexes || motionKey !== lastMotionKey) && now - lastPaintAt >= MOTION_MS);
  if (repaint) {
    // Keep the 60 fps rhythm when only movement repaints, so a 144 Hz display
    // does not round it down to every third tick.
    const behind = now - lastPaintAt;
    lastPaintAt = !dirty && key === lastKey && behind < 2 * MOTION_MS ? now - (behind % MOTION_MS) : now;
    dirty = false; lastKey = key; lastMotionKey = motionKey;
    paint(look);
    if (flight?.arrival && shown?.layers.length) {
      const { arrival, payload, gravity } = flight;
      reportPositionEnd(payload, true, false, { x: layout.footX, y: layout.footY });
      // An elevated target is a waypoint until a caller supplies a platform or takes over.
      dropFromJump(now, arrival, gravity);
    }
    if (windowPerch) confirmPerchPaint();
    if (scriptedFacing && !actor?.place?.turn && shown?.layers.length) finishFacing(true);
    paintJourney(now);
    if (positionWalk?.arrived && look?.treeFinished && look.treeOwner === positionWalk.bodyRequest &&
        look.state === shown?.state && look.frame === shown.frame && shown.layers.length) finishPositionWalk(true);
  }
  if (actor) {
    const pose = look?.state, next = look?.hop?.target ?? look?.preparing, queued = look?.queuedName;
    const air = flight?.air ?? spaceJourney?.air ?? playJump?.air;
    if (pose !== actor.retainedPose || next !== actor.retainedNext || queued !== actor.retainedQueued ||
        air !== actor.retainedAir || actor.body.held !== actor.retainedHold || actor.pending !== actor.retainedPending) {
      Object.assign(actor, { retainedPose: pose, retainedNext: next, retainedQueued: queued,
        retainedAir: air, retainedHold: actor.body.held, retainedPending: actor.pending });
      scheduleTrim(actor);
    }
  }
  updateDialogueReadiness(Boolean(visible && !dialogueLoading && look && shown?.layers.some(layer => layer.alpha > 0) &&
    !spaceJourney && !grab && !flight && !wasFlying && (!windowPerch || onWindow()) && !look.hop));
  flushInteractionReports();
  if (present && visible && look) {
    reportPlacement();
    if (!look.fishing) life?.painted(look, shown);
    // A tree's arrival frame or one-shot tail must be painted before resuming idle.
    if (look.treeFinished && !actor.place.travel) {
      const moving = Motion.isMoving(look.state);
      if (look.state === shown?.state && look.frame === shown.frame && shown.layers.length) {
        if (moving) standStill(actor, now, null);
        // play() keeps the tail in use while the next tree clip is decoding.
        else if (look.treeOwner.completedAt !== undefined && !actor.pending && !grab && !flight && !spaceJourney &&
            now >= look.treeOwner.completedAt + window.PetAnimationTransitions.TREE_HANDOFF_MS) actor.body.interrupt(now);
      } else if (moving && !frameAt(look.state, look.frame)) {
        life?.progress("failed", look.treeOwner);
        standStill(actor, now, "decode-failed");
      }
    }
    if (stableLayoutDirty) reportStableLayout();
    if (expressionView) {
      // A journey starts no new reflex, but an expression already up still
      // follows the walking body until it leaves the view.
      if (!spaceJourney) {
        if (grab !== expressionGrab) {
          // Only a grab eligible to start a reflex can have a release reflex.
          if (grab?.expressionEligible && !expressionGrab?.expressionEligible) {
            expressionView.show({ id: "alert", kind: "grab", owner: "grab" });
          } else if (!grab && expressionGrab?.expressionEligible) {
            expressionView.show({ kind: "end", owner: "grab" });
            expressionView.show({ id: pickDropExpression() });
          }
          expressionGrab = grab;
        }
        if (foodPickup?.phase !== "celebrate-requested") {
          if (look.state === "sleep" && (expressionState !== "sleep" || now >= sleepExpressionAt)) {
            expressionView.show({ id: "sleep", duration: 10000 });
            sleepExpressionAt = now + 180000;
          } else if (expressionState === "sleep" && look.state !== "sleep") {
            expressionView.chance(["rainbow", "sparkles", "tea"], 0.15);
          } else if (expressionState !== look.state && ["walk", "run"].includes(look.state)) {
            expressionView.chance(["plane", "magnify", "balloon", "key"], 0.15);
          }
        }
        expressionState = look.state;
      }
    }
  }
  if (playBox && layout) {
    playBox.x = layout.footX;
    playBox.y = layout.footY;
    playStage.paint(now, playBox, sampledPointer || pointer, (x, y) => hitTest(x, y, false));
  }
  // Keep the mouse for the whole press, including motion before pickup.
  if (spaceJourney) setHover(false);
  else if (press || grab || foodDrag || playStage?.dragging || window.petFoodDock?.dragging) setHover(true);
  else if (nestGesture?.capturing) setHover(true, true);
  else if (cursorCovered) setHover(false);
  else if (pointerMoved || (pointer && (repaint || playBox))) {
    const onPlay = pointer && playStage?.find(pointer.x, pointer.y);
    const dockHit = pointer && window.petFoodDock?.hit(pointer.x, pointer.y);
    if (seedArrived && !dockHit) seedTarget(false);
    const onFood = pointer && foodHit(pointer.x, pointer.y);
    const petHit = pointer && !onPlay && playStage?.mode !== "cursor" && !dockHit && !onFood && hitTest(pointer.x, pointer.y);
    const onNest = Boolean(pointer && !onPlay && !dockHit && !petHit && !onFood && nestHit(pointer.x, pointer.y));
    // A new pose can expose a transparent pixel under a stationary cursor.
    // Only an actual move off the pet should re-arm the launcher.
    if (launcherDismissedAt && pointer && !petHit &&
        (pointer.x !== launcherDismissedAt.x || pointer.y !== launcherDismissedAt.y)) launcherDismissedAt = null;
    setHover(Boolean(onPlay || dockHit || petHit || onFood || onNest), onNest);
    if (petHit) window.petFoodDock?.revealDrop();
  }
  feelPetting(now);
  const celebrate = foodPickup?.phase === "celebrate-requested";
  const expressionSlot = visible && look && expressionView && (expressionView.active || celebrate)
    ? window.getStageExpressionSlot?.() ?? null : null;
  const celebrationShown = celebrate && expressionSlot && expressionView.show({ id: "celebrate", owner: "food-pickup" });
  // The slot is memoised on the head anchor, so this costs a key compare per frame.
  if (visible && look && expressionView?.active) expressionView.position(expressionSlot);
  if (celebrationShown && expressionView.visible) {
    if (foodPickup.interrupted) foodPickup = null;
    else foodPickup.phase = "celebrated";
  }
  // A reflex can end the flight during this frame. A moved slot can also cover
  // the previous heart even when the body did not need to repaint.
  if (!repaint && pickupBeforeReflexes && (!foodPickup || foodPickup.paintedSlot !== expressionSlot)) {
    paint(look);
    lastPaintAt = now;
    repaint = true;
  }
  if (repaint && foodPickup && !foodPickup.interrupted && layout) {
    foodPickup.paintedSlot = expressionSlot;
    const marks = FoodPickupFx.sample(foodPickup, layout, now - foodPickup.at);
    // Editor and viewport constraints can move the slot into the heart's path.
    // Keep D3's coordinates and draw the heart only where the slot leaves room.
    if (expressionView?.visible && FoodPickupFx.intersects(marks.heart?.rect, expressionSlot?.rect)) marks.heart = null;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    FoodPickupFx.paint(ctx, foodPickup, marks);
  }
  pointerMoved = false;
  syncComposeHover();
}

/**
 * The pet's visible rectangle on the stage (CSS px), from the box of the
 * picture on screen, mirrored with it. Sent to main when it changes, at most
 * every RECT_MS, the last change always arriving.
 */
function speechPetRect() {
  if (!actor || !shown) return null;
  const image = frameAt(shown.state, shown.frame), mask = shown.painted?.mask ?? actor.masks[shown.state]?.[shown.frame];
  if (!mask || (!image && !shown.painted)) return null;
  const r = shown.painted?.rect ?? frameRect(image), b = mask.box, pose = poseMatrix(facingSign(), 1);
  const corners = [[b.left, b.top], [b.right, b.top], [b.left, b.bottom], [b.right, b.bottom]]
    .map(([u, v]) => Affine.apply(pose, r.x + u * r.w, r.y + v * r.h));
  const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  return { left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top, facing: facingSign() };
}
function reportRect(now) {
  const box = speechPetRect();
  if (shown?.observedIntent && (!box || box.left + box.width <= 0 || box.top + box.height <= 0 ||
      box.left >= window.innerWidth || box.top >= window.innerHeight)) shown.observedIntent = undefined;
  if (!box) return;
  const { left, top, width, height } = box;
  const { minX, maxX } = travelRange();
  const range = onWindow() ? windowPerch.range : groundRange(Geometry.rendererSize(actor.pack.size, scale));
  const travel = { left: Math.max(0, actor.place.x - range.minX), right: Math.max(0, range.maxX - actor.place.x) };
  const position = stagePosition(), geometry = perchGeometry(false);
  const seat = actor.place.inNest;
  const rect = { identity: life?.identity(), travel, position, positionRange: { minX, maxX, entryInset: layout.width }, facing: actor.place.facing,
    windowPerch: { ...geometry, footX: layout.footX, footY: layout.footY, onWindow: onWindow(),
      bindingId: windowPerch?.bindingId ?? null,
      ...(windowPerch?.frameId && { frameId: windowPerch.frameId }),
      ...(windowPerch && { watchX: perchWatchX(windowPerch) }) },
    x: Math.round(left), y: Math.round(top), width: Math.round(width), height: Math.round(height),
    ...(seat && { nestAnchor: { x: seat.x, y: seat.y } }) };
  const key = `${rect.identity?.generation},${rect.identity?.epoch},${rect.facing},${rect.x},${rect.y},${rect.width},${rect.height},${position?.toFixed(4)},${minX.toFixed(2)},${maxX.toFixed(2)},${layout.width.toFixed(2)},${onWindow()},${windowPerch?.bindingId},${windowPerch?.frameId}`;
  if (key === rectSent) return;
  rectPending = { rect, key, context: layoutContext };
  if (rectTimer) return;
  const send = () => {
    rectTimer = 0;
    rectAt = performance.now();
    rectSent = rectPending.key;
    window.petApi.reportStagePetRect?.(rectPending.rect, rectPending.context);
  };
  if (now - rectAt >= RECT_MS) send();
  else rectTimer = setTimeout(send, RECT_MS - (now - rectAt));
}

/** All common states share one symmetric envelope, fixed after loading. */
function reportStableLayout(clear = false) {
  stableLayoutDirty = false;
  const identity = life?.identity() || actor?.layoutIdentity;
  if (!actor || !identity || layoutContext === null || actor.resourceGeneration !== loadToken) return;
  if (!stableAnchor && layout && actor.outline) {
    const b = actor.outline;
    stableAnchor = { x: -b.radius * layout.width, y: (b.top - actor.foot.y) * layout.height,
      width: 2 * b.radius * layout.width, height: (b.bottom - b.top) * layout.height };
  }
  const rect = !clear && visible && present && stableAnchor && layout ? {
    x: layout.footX + stableAnchor.x, y: layout.footY + stableAnchor.y,
    width: stableAnchor.width, height: stableAnchor.height,
  } : null;
  const seat = rect && actor.place.inNest;
  const key = JSON.stringify([layoutContext, identity.roleId, identity.generation, identity.epoch, actor.resourceGeneration, rect, Boolean(seat)]);
  if (stableLayoutSent === key) return;
  stableLayoutSent = key;
  window.petApi.reportStagePetLayout?.({ roleId: identity.roleId, generation: identity.generation, epoch: identity.epoch,
    resourceGeneration: actor.resourceGeneration, context: layoutContext, revision: ++layoutRevision, rect,
    ...(seat && { nestAnchor: { x: seat.x, y: seat.y } }) });
}
window.petApi.onStageLayoutContext?.(next => {
  if (!Number.isSafeInteger(next) || next < 1 || (layoutContext !== null && next <= layoutContext)) return;
  clearTimeout(rectTimer);
  rectTimer = 0;
  rectPending = null;
  rectSent = "";
  layoutContext = next; stableAnchor = null; stableLayoutSent = ""; stableLayoutDirty = true; dirty = true;
});

/** Nothing is drawn: main forgets the old rectangle, so nothing is placed beside a pet that is gone. */
function reportNoPet() {
  clearSeatSurface();
  reportStableLayout(true);
  clearTimeout(rectTimer);
  rectTimer = 0;
  rectPending = null;
  if (rectSent === "none") return;
  rectSent = "none";
  window.petApi.reportStagePetRect?.(null, layoutContext);
}

/** Where (x, y) falls in the picture on screen, as fractions of its frame; null outside it. */
function framePoint(x, y) {
  if (!shown || !actor || !layout || Math.abs(shown.squash.sx) < 0.05) return null;
  const image = actor.frames[shown.state]?.[shown.frame];
  if (!image && !shown.painted) return null;
  const p = Affine.apply(shown.inverse, x, y);
  const r = shown.painted?.rect ?? frameRect(image);
  const u = (p.x - r.x) / r.w, v = (p.y - r.y) / r.h;
  return u >= 0 && u < 1 && v >= 0 && v < 1 ? { u, v } : null;
}

/** On the pet's head: an opaque pixel no further below the top of the picture than HEAD_DEPTH. */
function overHead(x, y) {
  const at = framePoint(x, y), mask = shown && (shown.painted?.mask ?? actor?.masks[shown.state]?.[shown.frame]);
  return Boolean(at && mask && hitTest(x, y) && at.v <= mask.head.v + HEAD_DEPTH);
}

/** A click on the pet: a squash and a short action, never the one played last. */
function clickReaction(now) {
  if (!actor?.body || grab || flight || (windowPerch && !onWindow())) return;
  const tree = actor.pack.behaviorTreeEnabled;
  const asleep = tree ? life?.asleep() : life?.interrupt(now);
  actor.body.poke(now);
  let action;
  const pokeId = tree ? ++pokeSerial : undefined;
  if (tree) treeGesture("desktopPoke", undefined, pokeId);
  else {
    action = Behavior.pickClick(Behavior.catalogFromPack(actor.pack), lastClickAction);
    lastClickAction = action;
    if (actor.place) actor.place.travel = null;
  }
  if (asleep) expressionView?.show({ id: "curious" });
  else expressionView?.chance(["curious", "alert", "love", "melody"], 0.25);
  reportInteraction("poke", {}, asleep, action, undefined, pokeId);
}

/** Petting starts, goes on and ends with the rubbing over the head. */
function feelPetting(now) {
  // Recognition expires even when this pack has no petted/happy clip to track.
  if (!petting.rubbing(now) && treePetting) {
    treePetting = false;
    treeGesture("desktopPetEnd");
  }
  if (pointerMoved) {
    if (!cursorCovered && pointer && hover && !press && !grab && !flight && !playStage?.mode && !playStage?.find(pointer.x, pointer.y) &&
        !window.petFoodDock?.hit(pointer.x, pointer.y) &&
        !foodHit(pointer.x, pointer.y) && overHead(pointer.x, pointer.y)) {
      if (petting.over(pointer.x, now) === "start" && actor?.body) {
        const tree = actor.pack.behaviorTreeEnabled;
        const asleep = tree ? life?.asleep() : life?.interrupt(now);
        if (tree) {
          treePetting = true;
          treeGesture("desktopPetStart");
        } else {
          const has = name => window.PetCapabilityCatalog.availableActions(actor.pack).includes(name);
          const action = has("petted") ? "petted" : has("happy") ? "happy" : null;
          pettingReaction = action ? { action, failed: false } : null;
          if (pettingReaction) actor.place.travel = null;
        }
        expressionView?.show({ id: "love" });
        const reaction = pettingReaction;
        reportInteraction("pet_head", { hearts: true }, asleep, reaction?.action,
          reaction && (() => { reaction.failed = true; }));
      }
    } else {
      petting.away();
    }
  }
  const reaction = pettingReaction;
  if (reaction && !petting.rubbing(now)) {
    if (actor?.body?.state === reaction.action) play("idle");
    pettingReaction = null;
  } else if (reaction && !reaction.failed && actor?.body && actor.body.state !== reaction.action && !actor.pending && !actor.body.inUse(now).has(reaction.action)) {
    // A one-shot petted (or happy) clip that ended while the rubbing goes on plays again.
    void play(reaction.action).then(ok => { if (!ok) reaction.failed = true; });
  }
}

/** True when (x, y) in CSS pixels falls on an opaque pixel of the frame on screen. */
function hitTest(x, y, keepHover = true) {
  if (!shown || !actor || !layout) return false;
  if (actor.place.inNest && nestArtRect) {
    const rect = nestArtRect;
    ctx.save();
    ctx.resetTransform();
    const inside = ctx.isPointInPath(nestDoor, (x - rect.x) / rect.width, (y - rect.y) / rect.height);
    ctx.restore();
    if (!inside) return false;
  }
  // Mid-turn the pet is edge-on: keep what the pointer had, so a resting
  // pointer does not drop and take back the mouse during a turn.
  if (keepHover && Math.abs(shown.squash.sx) < 0.05) return hover && !nestHover;
  // Use the painted pose and layout together. The seated canvas can move between paints.
  const dx = seatSurface ? seatSurface.x - shown.surfaceX : 0;
  const dy = seatSurface ? seatSurface.y - shown.surfaceY : 0;
  const { x: px, y: py } = Affine.apply(shown.inverse, x - dx, y - dy);
  return shown.layers.some(layer => {
    if (layer.alpha < HIT_ALPHA) return false;
    const image = actor.frames[layer.state]?.[layer.frame];
    const mask = layer.painted?.mask ?? actor.masks[layer.state]?.[layer.frame];
    if (!mask || (!image && !layer.painted)) return false;
    const r = layer.painted?.rect ?? frameRect(image, shown.layout);
    const u = (px - r.x) / r.w, v = (py - r.y) / r.h;
    if (!(u >= 0 && u < 1 && v >= 0 && v < 1)) return false;
    return mask.bits[Math.floor(v * mask.h) * mask.w + Math.floor(u * mask.w)] === 1;
  });
}

function setHover(on, overNest = false) {
  if (overNest === nestHover && on === hover) return;
  if (overNest !== nestHover) {
    nestHover = overNest;
    document.documentElement.style.cursor = overNest ? "grab" : "";
  }
  if (on !== hover) {
    hover = on;
    clearInterval(renewTimer);
    renewTimer = null;
    window.petApi.stageHold(on);
    // The lease expires unless renewed, so a hung page gives the mouse back.
    if (on) renewTimer = setInterval(() => window.petApi.stageHold(true), RENEW_MS);
  }
  syncComposeHover();
}

/**
 * The quick input pill opens while the cursor rests on the pet, as with the
 * old pet window. A pet in the hand or in flight does not count: the pill
 * would chase it. A pick-up also skips the leave delay, since the launcher is
 * its own window and trails the bag button drawn here. Main hears of changes only.
 */
function syncComposeHover(dismissAt = null) {
  if (dismissAt) launcherDismissedAt = dismissAt;
  const over = !launcherDismissedAt && visible && present && hover && !nestHover && !spaceJourney && !grab && !flight && !foodDrag &&
    playStage?.mode !== "cursor" && !playStage?.dragging &&
    !(pointer && (playStage?.find(pointer.x, pointer.y) || foodHit(pointer.x, pointer.y)));
  const lifted = Boolean(grab), justLifted = lifted && !composeLifted;
  composeLifted = lifted;
  if (over === composeHover && !justLifted && !dismissAt) return;
  composeHover = over;
  window.petApi.setPetComposeHover?.(over, lifted || Boolean(dismissAt));
}

window.addEventListener("mousemove", event => { pointer = { x: event.clientX, y: event.clientY }; pointerMoved = true; syncPropsHover(); });
window.petApi.onStageCursor(point => {
  if (!visible || behaviorClosed || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  fishingLevel = point.fishing ?? null;
  if (!fishingLevel) fishing?.cancel(performance.now());
  cursorCovered = point.covered === true;
  pointer = sampledPointer = { x: point.x, y: point.y };
  if (grab?.id === "wallpaper") grab.hand = sampledPointer;
  pointerMoved = true;
  syncPropsHover();
});
window.addEventListener("mouseout", event => {
  if (!event.relatedTarget && !grab && !foodDrag && !window.petFoodDock?.dragging) {
    // A synthetic DOM exit can arrive while native sampling is already deduplicating.
    pointer = sampledPointer;
    pointerMoved = true;
    // Changing the native mouse owner can synthesize an exit without moving
    // the pointer. Keep the hand until the sampler actually leaves the nest.
    if (nestHover && pointer && nestHit(pointer.x, pointer.y)) return;
    if (!press && !nestGesture?.capturing) setHover(false);
  }
});
// The native chat launcher owns the anchor; never create another chat button.
let composeDockBox = null, nestReturnHint = null;
function composeFoodDockAnchor() {
  return composeDockBox?.width <= 80 ? window.BagReturn.besideCompose(composeDockBox) : null;
}
function foodReturnAnchor(preferRight, playing = false) {
  if (!layout) return null;
  // Like nest return, keep the target beside the stable body envelope at pickup.
  const radius = (actor.outline?.radius ?? 0.5) * layout.width;
  const top = layout.top + (actor.outline?.top ?? 0) * layout.height;
  const bottom = layout.top + (actor.outline?.bottom ?? 1) * layout.height;
  // A running pose can stretch past the idle outline before the controls follow.
  const size = 48, gap = playing ? Math.max(20, layout.width * 0.18) : 2;
  const left = layout.footX - radius - gap - size, right = layout.footX + radius + gap;
  const useRight = (preferRight ?? (layout.footX < window.innerWidth / 2)) ? right + size <= window.innerWidth : left < 0;
  return { right: useRight, x: Math.round(Math.max(0, Math.min(window.innerWidth - size, useRight ? right : left))),
    y: Math.round(Math.max(0, Math.min(window.innerHeight - size, (top + bottom) / 2 - 46))) };
}
let pickupAnchor = null, playAnchor = null, passivePointer = null, seedAnchor = null, seedArrived = false;
// Hovering the seed destination can asynchronously open or move the
// native launcher. Adopt its current location once, never chase it.
function launcherAnchor() {
  return playAnchor || seedAnchor || composeFoodDockAnchor();
}
function seedTarget(show, arrived = false) {
  // A click may straddle the end of the seed flight. Keep the actual
  // destination under the pointer until it leaves or the bag takes over.
  seedArrived = Boolean(arrived && seedAnchor && pointer && window.petFoodDock?.hit(pointer.x, pointer.y));
  if (seedArrived) return seedAnchor;
  if (show !== Boolean(seedAnchor)) {
    seedAnchor = show ? launcherAnchor() || foodReturnAnchor(undefined, true) : null;
    syncFoodDock();
  }
  return nestReturnHint || pickupAnchor || bagAnchor || launcherAnchor();
}
function syncPlayControls(active, cursor = sampledPointer || pointer) {
  if (!active || !layout || !visible || !present || spaceJourney) {
    passivePointer = null;
    if (playAnchor) { playAnchor = null; syncFoodDock(); }
    return false;
  }
  // Keep the same side as long as it fits. Freeze *before* the pointer
  // reaches either control, including during a pounce already in flight.
  const anchor = pickupAnchor || nestReturnHint || bagAnchor || playAnchor;
  if (pickupAnchor || nestReturnHint || bagAnchor) return true;
  const stationary = passivePointer && cursor?.x === passivePointer.x && cursor?.y === passivePointer.y;
  if (anchor && !stationary && window.PlayMotion.nearControls(anchor, cursor)) return true;
  const compose = composeFoodDockAnchor();
  let next = compose || foodReturnAnchor(playAnchor?.right, true);
  // The pointer did not enter the current controls. If their next position
  // would run into a stationary pointer, pass behind the pet instead.
  if (!compose && next && window.PlayMotion.nearControls(next, cursor)) {
    next = foodReturnAnchor(!next.right, true);
  }
  // At a screen edge the other side may not fit either. The controls
  // moving under the pointer must not count as the user approaching them.
  passivePointer = next && window.PlayMotion.nearControls(next, cursor) ? { x: cursor.x, y: cursor.y } : null;
  if (next && (next.x !== playAnchor?.x || next.y !== playAnchor?.y)) {
    playAnchor = next;
    syncFoodDock();
    pointerMoved = true;
  }
  return false;
}
function beginBagReturn(fromBag, point) {
  const dock = window.petFoodDock;
  pickupAnchor = bagAnchor || launcherAnchor() || foodReturnAnchor();
  if (!fromBag) dock?.close();
  syncFoodDock();
  const returning = dock?.beginReturn(fromBag) ?? window.BagReturn.begin({ read: () => [], hint() {}, fromBag });
  returning.move(point);
  return {
    move: returning.move,
    finish(final) {
      const result = returning.finish(final);
      pickupAnchor = null;
      syncFoodDock();
      return result;
    },
  };
}
let bagAnchor = null;
window.addEventListener("backpack-request", () => {
  bagAnchor = launcherAnchor() || foodReturnAnchor();
  syncFoodDock();
});
window.addEventListener("backpack-toggle", () => {
  bagAnchor = window.petFoodDock.expanded ? bagAnchor || launcherAnchor() || foodReturnAnchor() : null;
  syncFoodDock();
});
function syncFoodDock() {
  const root = document.getElementById("food-dock");
  const primary = nestReturnHint || pickupAnchor || bagAnchor;
  if (seedArrived && (primary || playAnchor || !visible || !present || spaceJourney)) {
    seedArrived = false;
    seedAnchor = null;
  }
  const anchor = primary || launcherAnchor();
  const on = visible && present && !spaceJourney && anchor;
  if (on) {
    if (playStage && layout) root.dataset.rightOfPet = anchor.x > layout.footX ? "yes" : "";
    root.style.setProperty("--dock-x", `${anchor.x}px`);
    root.style.setProperty("--dock-y", `${anchor.y}px`);
  }
  window.petFoodDock?.setNestReturnHint(on && nestReturnHint);
  window.petFoodDock?.setVisible(Boolean(on));
  window.petFoodDock?.refreshGeometry(on ? { x: anchor.x, y: anchor.y, width: 48, height: 48 } : null);
}
window.petApi.onStageComposeBox?.(rect => {
  composeDockBox = rect;
  syncFoodDock();
});
window.petApi.onNestReturnHint?.(hint => {
  nestReturnHint = hint;
  syncFoodDock();
});
window.addEventListener("food-dock-changed", () => { pointerMoved = true; });

function clearPress() {
  const current = press;
  if (!current) return;
  press = null;
  scheduleTrim(actor);
  window.petApi.endStagePetPress?.(current.serial);
  pointerMoved = true;
  if (current.target?.hasPointerCapture?.(current.id)) {
    try { current.target.releasePointerCapture(current.id); } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
}

// Clicks, double clicks and the menu. A press that turns into a drag is no click.
window.addEventListener("pointerdown", event => {
  if (event.isPrimary === false || press || grab || foodDrag || window.petFoodDock?.dragging) return;
  if (event.button !== 0 || (present && !spaceJourney && playStage?.down(event))) return;
  cancelNestGesture();
  const { clientX: x, clientY: y, pointerId: id } = event;
  if (spaceJourney || !visible || event.target?.closest?.("#food-dock, #stage-echo, #stage-dialogue") ||
      window.petFoodDock?.hit(x, y)) return;
  if (foodHit(x, y)) { startFoodDrag(event); return; }
  if (!present || !hitTest(x, y, false)) {
    if (nestHit(x, y)) nestGesture?.start(event);
    return;
  }
  if (!actor?.body || !layout) return;
  if (playStage?.mode) playStage.interrupt();
  const target = event.target?.setPointerCapture ? event.target : canvas;
  const type = event.pointerType;
  press = { x, y, id, serial: ++pressSerial, target, type };
  // Capture before the slop is crossed. The pet and the cursor can leave
  // their original hit area while the user is still deciding where to drag.
  try { target.setPointerCapture?.(id); } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
  if (type) window.petApi.beginStagePetPress?.(press.serial, type);
  continueGrab(actor);
});
const stillPressed = (event, type) => type === "mouse" ? (event.buttons & 1) !== 0 : event.buttons !== 0;
window.addEventListener("pointermove", event => {
  if (event.buttons === 0 && cancelNestGesture(event)) return;
  if (nestGesture?.move(event)) return;
  if (foodDrag?.pointer === event.pointerId) {
    if (event.buttons === 0) endFoodDrag();
    else trackFoodDrag(event);
    return;
  }
  if (grab && event.pointerId === grab.id) {
    // The button went up somewhere this page did not hear about: let go without a throw.
    if (!stillPressed(event, press?.type)) {
      letGo(performance.now(), { thrown: false, probe: event.buttons === 0 });
      return;
    }
    grab.hand.x = event.clientX;
    grab.hand.y = event.clientY;
    return;
  }
  if (press && event.pointerId === press.id) {
    if (!stillPressed(event, press.type)) { clearPress(); return; }
    const { clientX: x, clientY: y } = event;
    if (Math.abs(x - press.x) > Pointer.PET_PICKUP_SLOP || Math.abs(y - press.y) > Pointer.PET_PICKUP_SLOP) {
      pickUp(x, y, press.id, performance.now(), press);
    }
  }
});
window.addEventListener("pointerup", event => {
  if (nestGesture?.end(event)) {
    if (event.pointerType === "mouse") pointer = { x: event.clientX, y: event.clientY };
    pointerMoved = true;
    syncPropsHover();
    return;
  }
  if (foodDrag?.pointer === event.pointerId) { endFoodDrag(event); return; }
  if (grab && event.pointerId === grab.id) {
    grab.hand.x = event.clientX;
    grab.hand.y = event.clientY;
    letGo(performance.now(), { thrown: event.button === 0 });
    return;
  }
  if (event.button !== 0 || !press || event.pointerId !== press.id) return;
  clearPress();
  const click = { t: Date.now(), x: event.clientX, y: event.clientY };
  if (Pointer.isDoubleClick(lastClick, click)) {
    lastClick = null;
    clearTimeout(clickTimer);
    clickTimer = 0;
    life?.interrupt(performance.now());
    syncComposeHover(click);
    window.petApi.openChat?.();
    return;
  }
  lastClick = click;
  clearTimeout(clickTimer);
  // A first click waits to see whether a second one makes it a double click.
  clickTimer = setTimeout(() => { clickTimer = 0; clickReaction(performance.now()); }, Pointer.DOUBLECLICK_MS);
});
// Whatever ends a drag but the button coming up lets go without a throw.
function cancelPetPress() {
  if (grab) letGo(performance.now(), { thrown: false });
  else clearPress();
}
function cancelNestGesture(event) {
  if (!nestGesture?.cancel(event)) return false;
  pointerMoved = true;
  syncPropsHover();
  return true;
}
function cancelPointer(event) {
  if (cancelNestGesture(event)) return;
  if (foodDrag && event.pointerId === foodDrag.pointer) endFoodDrag();
  if ((grab && event.pointerId === grab.id) || (press && event.pointerId === press.id)) cancelPetPress();
}
window.addEventListener("pointercancel", cancelPointer);
window.addEventListener("lostpointercapture", cancelPointer);
window.addEventListener("blur", () => {
  cancelNestGesture();
  if (foodDrag) endFoodDrag();
  cancelPetPress();
});
window.petApi.onStagePetPressLost?.(serial => {
  if (press?.serial === serial) cancelPetPress();
});
window.addEventListener("contextmenu", event => {
  if (event.target?.closest?.("#stage-echo, #stage-dialogue")) {
    const selection = window.getSelection();
    if (selection?.rangeCount && !selection.isCollapsed &&
        Array.from(selection.getRangeAt(0).getClientRects()).some(rect =>
          event.clientX >= rect.left && event.clientX <= rect.right &&
          event.clientY >= rect.top && event.clientY <= rect.bottom)) return;
  }
  event.preventDefault();
  if (!present || !hover || event.target?.closest?.("#food-dock")) return;
  if ((nestHover || nestHit(event.clientX, event.clientY)) && !hitTest(event.clientX, event.clientY)) return;
  window.petApi.openPetMenu?.({ x: event.screenX, y: event.screenY });
});
// A hidden stage drops its mouse wish. A leased journey still needs its frame clock.
window.petApi.onStageVisibility(on => {
  if (!on) clearClipHint(actor);
  visible = on;
  if (!on) fishing?.cancel(performance.now());
  if (on) playStage?.request(); else playStage?.interrupt();
  syncFoodDock();
  if (!on) {
    if (!spaceJourney && actor?.body) standStill(actor, performance.now(), "hidden");
    clearSeatSurface();
    nestGesture?.cancel();
    cancelAnimationFrame(propsHoverFrame);
    propsHoverFrame = 0;
  }
  if (!on) {
    finishFoodPickup(); stopPositionWalk(); expressionView?.clear(); updateDialogueReadiness(false); reportNoPet(); actor?.particles?.clear(); life?.suspend();
    if (!spaceJourney) { cancelAnimationFrame(frameRequest); frameRequest = 0; }
    cursorCovered = false;
    pointer = sampledPointer = null;
    launcherDismissedAt = null;
    if (foodDrag) endFoodDrag();
    putDown(performance.now()); petting.away(); setHover(false); scheduleTrim(actor); return;
  }
  stableLayoutDirty = true; dirty = true;
  if ((present || spaceJourney) && !frameRequest) frameRequest = requestAnimationFrame(draw);
});
document.addEventListener?.("visibilitychange", () => {
  if (!document.hidden) return;
  fishing?.cancel(performance.now());
  finishFoodPickup();
  cancelPetPress();
});
window.petApi.onPetSpaceChanged?.(next => {
  if (!Number.isSafeInteger(next?.epoch) || next.epoch < 0 || typeof next.presence !== "boolean" || next.epoch < spaceEpoch) return;
  if (!next.presence) fishing?.cancel(performance.now());
  if (spaceEpoch !== next.epoch || !next.presence) clearClipHint(actor);
  if (spaceJourney && next.travelId === spaceJourney.id) {
    spaceEpoch = next.epoch;
    present = next.presence;
    if (!present) playStage?.interrupt({ keepPlant: true });
    syncFoodDock();
    if (!present) {
      life?.suspend();
      reportNoPet();
      try { Promise.resolve(window.petApi.confirmPetSpaceHidden({ epoch: next.epoch, clearId: next.clearId })).catch(() => {}); } catch (_) {}
    }
    if (!frameRequest) frameRequest = requestAnimationFrame(draw);
    return;
  }
  if (spaceEpoch !== next.epoch || !next.presence) {
    launcherDismissedAt = null;
    finishFoodPickup(); stopPositionWalk(); finishFacing(false); expressionView?.clear();
  }
  if (spaceEpoch !== next.epoch && next.presence) putDownPerch();
  reportNoPet(); stableLayoutSent = ""; stableLayoutDirty = true;
  clearSpaceJourney();
  if (!next.presence && actor?.body) standStill(actor, performance.now(), "hidden");
  spaceEpoch = next.epoch; present = next.presence; canvas.hidden = !present;
  if (present) playStage?.request(); else playStage?.interrupt({ keepPlant: true });
  syncFoodDock();
  updateDialogueReadiness(false);
  if (present) {
    const fact = life?.identity();
    if (fact?.relocating) { actor?.body?.interrupt(performance.now()); play("idle"); }
    dirty = true; if (visible && !frameRequest) frameRequest = requestAnimationFrame(draw); return;
  }
  actor?.particles?.clear(); life?.suspend(); cancelInteractionReports();
  if (actor) { actor.pending = null; actor.body?.cancelPending(performance.now()); if (actor.place) actor.place.travel = null; }
  cancelAnimationFrame(frameRequest); frameRequest = 0;
  putDown(performance.now()); petting.away(); setHover(false); syncPropsHover(); shown = null;
  scheduleTrim(actor);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  clearSeatSurface();
  // The role canvases are cleared and their frame revoked before the ACK.
  // Food can keep its own clock. A placed plant remains as a passive sprite.
  try { Promise.resolve(window.petApi.confirmPetSpaceHidden({ epoch: next.epoch, clearId: next.clearId })).catch(() => {}); } catch (_) {}
});
window.addEventListener("resize", fitCanvas);

async function reloadFromMain() {
  playStage?.interrupt();
  if (spaceJourney) { reportSpaceJourney(spaceJourney, "failed"); clearSpaceJourney(); }
  // The generation is taken before asking main, so any older reply is dropped.
  if (actor) reportNoPet();
  finishFoodPickup();
  const token = ++loadToken;
  closeActor(incoming);
  incoming = null;
  // Bootstrap also broadcasts the new life before the old actor leaves the canvas.
  reloadLife = actor ? { snapshot: undefined } : null;
  dialogueLoading = true; updateDialogueReadiness(false);
  try {
    const data = await window.petApi.getBootstrap();
    if (token !== loadToken) return;
    if (data?.playEnabled) attachPlayStage();
    scale = Geometry.scaleOrDefault(data?.settings?.petScale);
    const pack = data?.pack && data.behaviorTreeEnabled ? { ...data.pack, behaviorTreeEnabled: true } : data?.pack;
    await loadActor(pack, token, { identity: data?.petLife });
    if (token !== loadToken) return;
    const snapshot = reloadLife?.snapshot;
    reloadLife = null;
    life?.sync(snapshot === undefined ? data?.petLife : snapshot);
    playStage?.request();
  } catch (error) {
    if (token !== loadToken) return;
    // Never keep drawing (or hit-testing) the previous role after a failed switch.
    clearStageActor();
    reloadLife = null;
    life?.reset();
    console.warn("舞台未能载入当前角色", error); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
  } finally { if (token === loadToken) dialogueLoading = false; }
}

window.petApi.onPackChanged(() => { stopPositionWalk(); finishFacing(false); reportNoPet(); stableLayoutSent = ""; life?.cancel(false); putDown(performance.now()); setHover(false); reloadFromMain(); });
// Tray, menu and autonomy actions reach the stage the same way they reach the old pet window.
window.petApi.onPlayAction(payload => {
  if (!present || ((payload?.positionMove || payload?.source === "tree" || payload?.modelNest) && !visible) || spaceJourney || (spaceEpoch !== null && payload?.epoch !== spaceEpoch)) {
    reportPositionEnd(payload, false);
    if (!payload?.positionMove && (payload?.source === "tree" || payload?.modelNest)) life?.reject(payload);
    return;
  }
  if (payload?.positionMove?.jump) { startJump(payload); return; }
  const action = typeof payload === "string" ? payload : payload?.action;
  // Trot travels too, though the shared locomotion rules only know walk and run.
  // Held or flying, the pet does not act; the request is not kept for later.
  const groundOnly = payload?.nestAnchor || payload?.modelNest || payload?.positionMove?.followFood ||
    (payload?.positionMove?.place && payload.positionMove.place !== "perch");
  if (grab || flight || (windowPerch && (!onWindow() || groundOnly))) {
    reportPositionEnd(payload, false, Boolean(grab)); life?.reject(payload || {}); return;
  }
  if (action) finishFacing(false);
  const bodyRequest = life?.begin(payload || {});
  if (payload?.roleId !== undefined && !bodyRequest) { reportPositionEnd(payload, false); return; }
  finishPositionWalk(false);
  if (payload?.nestAnchor) {
    const { x, y } = payload.nestAnchor;
    const seat = actor?.place?.inNest;
    const modelSeatUnavailable = payload.modelNest && (nestTarget?.moving || Math.abs(actor?.place?.x - x) > 2);
    if (!actor?.place || !nestTarget || modelSeatUnavailable || (!seat || !nestTarget.moving) &&
        (nestTarget.anchorX !== x || nestTarget.anchorY !== y)) { life?.progress("failed", bodyRequest); return; }
    standStill(actor, performance.now(), "nest-entered");
    actor.place.inNest = seat || { x, y };
    locate();
    dirty = true;
  } else if (action) {
    if (actor?.place?.inNest) standStill(actor, performance.now(), "nest-left");
    leaveNest();
  }
  if (action) reportPlacement(payload?.modelNest ? bodyRequest : undefined);
  if (payload?.positionMove) { travelToPosition(payload, bodyRequest); return; }
  const request = Locomotion.travelRequest({ action, move: payload?.move, line: payload?.line })
    || (Motion.isMoving(action) ? { action, direction: "current", distance: 220 } : null);
  if (request) { travel(request, performance.now(), bodyRequest); return; }
  // Any other action ends a walk in progress.
  play(action, bodyRequest);
});
window.petApi.onSettingsChanged?.(settings => {
  const next = Geometry.scaleOrDefault(settings?.petScale);
  if (next === scale || !actor) return;
  if (playStage?.mode || playStage?.dragging) { playStage.interrupt(); playStage.request(); }
  stopScaleMotion(performance.now());
  scale = next;
  // Bitmaps are decoded at the drawn size, so a new scale reloads them; the
  // current picture is drawn at the new size until then, and the body (what
  // it is doing, what it was asked) carries over.
  relayout();
  if (dialogueLoading) return;
  finishFoodPickup();
  const token = ++loadToken;
  closeActor(incoming);
  incoming = null;
  loadActor(actor.pack, token, { keep: actor }).catch(error => console.warn("舞台未能按新大小载入角色", error)); // i18n-keep: 舞台加载内部错误或日志，未显示给用户
});

function attachPlayStage() {
  if (playStage) return;
  playStage = window.createStagePlay({
    change() { pointerMoved = true; },
    beginReturn: beginBagReturn,
    seedTarget,
    controls: syncPlayControls,
    matches: next => samePerchOwner(next, life?.identity()),
    begin() {
      if (grab || flight || press || windowPerch || foodPickup || spaceJourney || !actor?.body || !layout) return null;
      takeOverBody(performance.now());
      leaveNest();
      petting.away();
      return { actor, gait: ["run", "trot", "walk"].find(key => actor.pack.states[key]?.frames?.length) };
    },
    finish(owner) {
      const now = performance.now();
      if (owner.air) airborne.cancel(owner.air, now);
      playJump = null;
      if (owner.actor !== actor || grab || flight || spaceJourney || windowPerch) return;
      actor.pending = null;
      actor.place.lift = 0;
      actor.place.turn = null;
      actor.body.interrupt(now);
      locate();
      dirty = true;
      scheduleTrim(actor);
      reportPlacement();
    },
    move(owner, motion, look, now) {
      const place = actor.place;
      if (motion.facing) face(place, motion.facing < 0 ? "left" : "right", now);
      if (place.turn && now - place.turn.at >= Motion.TURN_MS) place.turn = null;
      if (motion.walk) {
        place.x = motion.x;
        locate(false, true);
        if (owner.gait && !owner.walking) void play(owner.gait);
        if (!owner.gait) look.squash = Motion.hop(now % 360 / 360, 219, 9 / 219, 0.45);
        owner.walking = true;
      } else if (owner.walking) {
        owner.walking = false;
        actor.pending = null;
        actor.body.interrupt(now);
      }
      if (motion.phase === "charge") look.squash = Airborne.shape({ phase: "crouch", progress: motion.progress });
      if (motion.takeoff) {
        place.turn = null;
        owner.air = beginAirborne(now);
        playJump = owner;
      }
      if (motion.point) {
        placeJumpFoot(motion.point, true);
        transformAirborne(owner, look, { ...motion.point, phase: motion.phase, age: 0 }, now);
        if (motion.phase === "land") playJump = null;
      }
      if (motion.phase === "rest") {
        if (motion.age < 220) look.squash = Airborne.shape({ phase: "land", age: motion.age });
        else if (motion.proud && motion.age >= 260 && motion.age < 760)
          look.squash = Motion.hop((motion.age - 260) / 500, 219, 15 / 219, 0.8);
      }
    },
  });
  window.addEventListener("resize", () => {
    if (playStage.mode || playStage.dragging) { playStage.interrupt(); playStage.request(); }
  });
}

fitCanvas();
frameRequest = requestAnimationFrame(draw);
reloadFromMain();
