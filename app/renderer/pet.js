const localizedText = (key, fallback, params) => window.PetI18n?.tOr(key, params, fallback) ?? fallback;
const sprite = document.getElementById("sprite");
const spriteB = document.getElementById("sprite-b");
const puppet = document.getElementById("puppet");
const stage = document.getElementById("stage");
const hit = document.getElementById("hit");

// The Mini composer is revealed by hovering the character itself. Main keeps
// it alive long enough for the pointer to travel from the pet into the dock.
const bubble = document.getElementById("bubble");
const bubbleText = document.getElementById("bubble-text");
const Behavior = window.PetBehavior;
const Pointer = window.PetPointer;

let currentPack = null;
let petScale = 1;
let petScaleGeometry = null;
let scaleRevision = 0;
let currentStateName = "idle";
let playReason = "idle";
let frameIndex = 0;
let frameDir = 1;
let animTimer = null;
let idleTimer = null;
let blinkTimer = null;
let bubbleTimer = null;
let clickTimer = null;
let busy = false;
let lifeEnabled = false;
let facing = "right";
let dragging = false;
let groundRevision = 0;
let packLoadRevision = 0;
let facingScale = 1;
let turnRaf = 0;
let lifeToken = 0;
let lastKind = "idle";
let lastAction = "idle";
let frontIsA = true;
let roamRaf = 0;
let locomotionTimer = null;
let locomotionGen = 0;
let locomotionActive = false;
let locomotionBoundary = null;
let reduceMotion = false;
let composeOpen = false;
let visualEnvelope = null;
let bubbleViewport = null;
function updateBubbleViewport(point) {
  const changed = !bubbleViewport || bubbleViewport.top !== point.top || bubbleViewport.bottom !== point.bottom;
  bubbleViewport = point;
  if (changed) positionBubble();
}
function positionBubble() {
  if (!bubble?.classList.contains("show") || !stage?.getBoundingClientRect) return;
  const box = stage.getBoundingClientRect(), art = visualEnvelope || { left: 0, right: 1, top: 0, bottom: 1 };
  const viewportWidth = document.documentElement?.clientWidth || window.innerWidth;
  const viewportBottom = bubbleViewport?.bottom ?? window.innerHeight;
  const viewportTop = bubbleViewport?.top || 0;
  const width = bubble.offsetWidth, height = bubble.offsetHeight;
  const center = box.left + box.width * (facing === "left" ? 1 - (art.left + art.right) / 2 : (art.left + art.right) / 2);
  const left = Math.max(8, Math.min(viewportWidth - width - 8, center - width / 2));
  const above = box.top + box.height * art.top - height - 12;
  const below = box.top + box.height * art.bottom + 12;
  const top = above >= viewportTop + 8 ? above : below + height <= viewportBottom - 8 ? below : viewportTop + 8;
  bubble.style.left = `${Math.round(left)}px`;
  bubble.style.top = `${Math.round(top)}px`;
}
if (typeof ResizeObserver === "function") new ResizeObserver(positionBubble).observe(bubble);
/** Invalidates in-flight decode callbacks when the state machine advances. */
let framePaintToken = 0, clipPaintToken = 0;
let spaceEpoch = null, present = true;
let lifeFact = null;
window.petApi.onPetLifeSnapshot?.(next => { lifeFact = next; });
const animationFlow = window.PetAnimationTransitions.create((name, options) => playClip(name, options));
window.petApi.onPetSpaceChanged?.(next => {
  if (!Number.isSafeInteger(next?.epoch) || next.epoch < 0 || typeof next.presence !== "boolean" || next.epoch < spaceEpoch) return;
  spaceEpoch = next.epoch; present = next.presence; stage.hidden = !present;
  stage.style.visibility = present ? "" : "hidden";
  if (present) {
    const sleeping = lifeFact?.roleId === currentPack?.id && ["asleep", "falling_asleep"].includes(lifeFact?.phase);
    playState(sleeping ? "sleep" : "idle", { force: true, reason: sleeping ? "life" : "idle" });
    if (!sleeping && lifeEnabled) scheduleLegacyIdle();
    return;
  }
  bumpLife(); clearAnimTimer(); framePaintToken++; animationFlow.reset(currentPack);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (present || spaceEpoch !== next.epoch) return;
    try { Promise.resolve(window.petApi.confirmPetSpaceHidden({ epoch: next.epoch, clearId: next.clearId })).catch(() => {}); } catch (_) {}
  }));
});

function safePetScale(value) {
  return window.PetGeometry?.scaleOrDefault(value) ?? 1;
}

try {
  const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  reduceMotion = Boolean(preference?.matches);
  preference?.addEventListener?.("change", event => { reduceMotion = Boolean(event.matches); });
} catch (_) {}

function clearAnimTimer() {
  if (animTimer) {
    clearInterval(animTimer);
    animTimer = null;
  }
}

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (blinkTimer) {
    clearTimeout(blinkTimer);
    blinkTimer = null;
  }
}

function clearLocomotionTimer() {
  locomotionBoundary = null;
  locomotionGen += 1;
  if (locomotionTimer) {
    clearTimeout(locomotionTimer);
    locomotionTimer = null;
  }
  locomotionActive = false;
}

function bumpLife() {
  const stopWalk = locomotionActive && currentPack;
  lifeToken += 1;
  stopRoam();
  clearIdleTimer();
  clearLocomotionTimer();
  if (stopWalk) playState(catalog().idle || "idle", { force: true, reason: "idle" });
}

function bubbleDuration(text) {
  return Math.min(16000, Math.max(2800, 1800 + String(text || "").length * 70));
}

const bubbleWriter = bubbleText && window.PetNoteTypewriter
  ? window.PetNoteTypewriter.create({ element: bubbleText }) : null;
let bubbleHoldMs = 0;
let bubbleReading = false;
let bubbleRevision = 0;
let bubbleMessage;
function repaintBubbleMessage() {
  if (!bubbleMessage || !bubble.classList.contains("show") || bubbleWriter?.typing) return;
  const node = bubbleText || bubble;
  const text = localizedText(bubbleMessage.key, bubbleMessage.fallback, bubbleMessage.params);
  if (node.textContent === text) return;
  node.textContent = text;
  positionBubble();
}
function showLocalizedBubble(key, fallback, params) {
  return showBubble(localizedText(key, fallback, params), undefined, { message: { key, fallback, params } });
}
window.PetI18n?.bindDom(repaintBubbleMessage);
let pendingChoiceBubble;
const replyExtras = window.PetReplyExtras?.create({
  showCard: false,
  container: document.getElementById("reply-extras"),
  answerLocalChoice: window.petApi.answerChoice,
  onLocalNotice: key => showLocalizedBubble(key),
  onNeedsModel: () => window.petApi.setComposeOpen?.({ compose: true }),
  onAnswer: async (option, choices) => {
    const roleId = currentPack?.id;
    let revision = bubbleRevision;
    const waiting = pendingChoiceBubble = id => {
      if (choices.id !== id || revision !== bubbleRevision || roleId !== currentPack?.id) return;
      pendingChoiceBubble = null;
      showLocalizedBubble("chat.reply.thinking", "Thinking…");
      revision = bubbleRevision;
    };
    if (!replyExtras.active) waiting(choices.id);
    try {
      const result = await window.petApi.answerChoice({ groupId: choices.id, optionId: option.id });
      if (roleId !== currentPack?.id || revision !== bubbleRevision) return;
      if (result?.reason === "stale-choices") { showLocalizedBubble("chat.reply.expired", "Those replies expired. You can still type what you’d like to say."); return; }
      if (result?.stale) return;
      if (result?.needsModel) { window.petApi.setComposeOpen?.({ compose: true }); return result; }
      if (result?.dailyCardHandled) {
        bubble.classList.remove("show", "has-extras"); replyExtras?.clear();
        clearTimeout(bubbleTimer); setReplyDisplayBusy(false); return;
      }
      if (result?.text && !(result.error && result.fallbackTipShown) && showBubble(result.text, undefined, { reply: result })) window.PetChatPresentation?.ack(result.presentation);
    } catch (_) { if (roleId === currentPack?.id && revision === bubbleRevision) showLocalizedBubble("chat.reply.choice_failed", "Couldn’t get a reply. Check your model connection and try again."); }
    finally { if (pendingChoiceBubble === waiting) pendingChoiceBubble = null; }
  },
  onDismiss: () => {
    replyExtras.clear(); bubble.classList.remove("show", "has-extras"); clearTimeout(bubbleTimer); setReplyDisplayBusy(false);
  },
  onChange: positionBubble,
});
window.petApi.onReplyChoicesInvalidated?.(value => { replyExtras?.invalidate(value); pendingChoiceBubble?.(value?.id); scheduleBubbleHide(); });
window.petApi.onLlmFailure?.(value => { if (value?.text) showBubble(value.text); });
let replyDisplayBusy = false;
function setReplyDisplayBusy(on) {
  if (replyDisplayBusy === on) return;
  replyDisplayBusy = on;
  window.petApi.autonomySetBusy?.("pet-reply-display", on);
  if (!on) window.petApi.autonomyActivity?.("presentation-end");
}
function scheduleBubbleHide() {
  clearTimeout(bubbleTimer);
  if (bubbleReading || bubbleWriter?.typing || replyExtras?.active) return;
  bubbleTimer = setTimeout(() => {
    bubble.classList.remove("show");
    setReplyDisplayBusy(false);
  }, bubbleHoldMs);
}
// Reading holds expiry, not generation. Hover must never strand an unfinished reply.
bubble?.addEventListener("mouseenter", () => {
  if (!bubble.classList.contains("long-reply") && !bubble.classList.contains("has-extras")) return;
  bubbleReading = true;
  clearTimeout(bubbleTimer);
});
bubble?.addEventListener("mouseleave", () => {
  bubbleReading = false;
  scheduleBubbleHide();
});
bubbleText?.addEventListener("wheel", (event) => {
  if (event.deltaY < 0) bubbleWriter?.setFollow(false);
}, { passive: true });
bubbleText?.addEventListener("scroll", () => {
  bubbleWriter?.setFollow(bubbleText.scrollHeight - bubbleText.clientHeight - bubbleText.scrollTop < 3);
});

function showBubble(text, ms, { autonomous = false, reply, message } = {}) {
  if (!bubble || !currentPack) return false;
  const raw = String(text || "");
  const cleaned = window.PetControlTags ? window.PetControlTags.visibleDialogue(raw) : raw;
  const t = cleaned.trim();
  if (!t) return false;
  bubbleRevision++;
  bubbleMessage = message;
  replyExtras?.show(reply || {});
  bubble.classList.toggle("has-extras", Boolean(reply?.choices || reply?.tarotCard));
  bubble.removeAttribute("data-autonomy-token");
  if (!autonomous) setReplyDisplayBusy(true);
  bubble.classList.add("show");
  if (bubbleTimer) clearTimeout(bubbleTimer);
  bubbleHoldMs = ms != null ? ms : bubbleDuration(t);
  bubbleReading = false;
  bubble.classList.remove("long-reply");
  if (bubbleWriter) {
    const long = bubbleWriter.show(t, { reducedMotion: reduceMotion, onComplete() {
      repaintBubbleMessage();
      scheduleBubbleHide();
    } });
    bubble.classList.toggle("long-reply", long);
    bubbleReading = long && bubble.matches(":hover");
    if (bubbleReading) clearTimeout(bubbleTimer);
  } else {
    (bubbleText || bubble).textContent = t;
    scheduleBubbleHide();
  }
  positionBubble();
  return true;
}

function frontLayer() {
  return frontIsA ? sprite : spriteB;
}

function backLayer() {
  return frontIsA ? spriteB : sprite;
}

function layerUrl(el) {
  if (!el) return "";
  return el.currentSrc || el.src || el.getAttribute("src") || "";
}

function sameUrl(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    return decodeURIComponent(a) === decodeURIComponent(b);
  } catch (_) {
    return false;
  }
}

function applyPackGeometry(pack = currentPack, effective = petScaleGeometry) {
  if (!pack?.size) return;
  const usable = effective?.packId === pack.id && effective.requestedScale === petScale &&
    Number.isFinite(effective.stageWidth) && Number.isFinite(effective.stageHeight);
  const size = usable
    ? { width: effective.stageWidth, height: effective.stageHeight }
    : window.PetGeometry
      ? window.PetGeometry.rendererSize(pack.size, petScale)
      : { width: Math.round(Number(pack.size.width) * petScale) || 128, height: Math.round(Number(pack.size.height) * petScale) || 128 };
  const { width: w, height: h } = size;
  if (stage) { stage.style.width = `${w}px`; stage.style.height = `${h}px`; }
  const layout = document.getElementById("layout");
  if (layout) {
    layout.style.setProperty("--stage-h", `${h}px`);
    layout.style.setProperty("--bubble-max", `${Math.max(160, w + 8)}px`);
  }
  if (puppet) { puppet.style.width = `${w}px`; puppet.style.height = `${h}px`; }
  for (const layer of [sprite, spriteB]) {
    if (layer) { layer.style.width = `${w}px`; layer.style.height = `${h}px`; }
  }
  positionBubble();
}

async function reportGround(pack) {
  const revision = ++groundRevision;
  const frameUrl = pack?.states?.idle?.frames?.[0];
  if (!frameUrl || !window.petApi.reportPetGround) return;
  try {
    const image = new Image(); image.src = frameUrl;
    await image.decode();
    if (currentPack !== pack || revision !== groundRevision) return;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const foot = window.PetGeometry.alphaFoot(data, canvas.width, canvas.height);
    const opaque = window.PetGeometry.alphaBounds(data, canvas.width, canvas.height);
    // object-fit:contain may letterbox art whose aspect differs from pack.size.
    const ratio = Math.min(pack.size.width / image.naturalWidth, pack.size.height / image.naturalHeight);
    const mapX = x => ((pack.size.width - image.naturalWidth * ratio) / 2 + x * image.naturalWidth * ratio) / pack.size.width;
    const mapY = y => (pack.size.height - image.naturalHeight * ratio + y * image.naturalHeight * ratio) / pack.size.height;
    const footX = pack.footAnchor?.x ?? mapX(foot.x);
    const footY = pack.footAnchor?.y ?? mapY(foot.y);
    const visual = { left: mapX(opaque.left), right: mapX(opaque.right), top: mapY(opaque.top), bottom: mapY(opaque.bottom) };
    if (currentPack !== pack || revision !== groundRevision) return;
    puppet?.style.setProperty("--foot-y", `${footY * 100}%`);
    visualEnvelope = visual;
    hit?.style.setProperty("--hit-top", `${visual.top * 100}%`);
    hit?.style.setProperty("--hit-left", `${visual.left * 100}%`);
    hit?.style.setProperty("--hit-right", `${(1 - visual.right) * 100}%`);
    positionBubble();
    await window.petApi.reportPetGround({ packId: pack.id, frameUrl, footX, footY, visual });
  } catch (error) {
    if (pack.footAnchor && currentPack === pack && revision === groundRevision) {
      const {x: footX, y: footY} = pack.footAnchor;
      puppet?.style.setProperty("--foot-y", `${footY * 100}%`);
      await window.petApi.reportPetGround({ packId: pack.id, frameUrl, footX, footY });
    }
    console.warn("角色透明边界推导未完成，沿用角色画布边界与作者脚底", error); // i18n-keep: 调试日志
  }
}

function geometryMatches(pack, layout, requested = petScale) {
  return Boolean(pack && layout?.packId === pack.id && layout.requestedScale === requested &&
    Number.isFinite(layout.stageWidth) && Number.isFinite(layout.stageHeight));
}

/**
 * Paint next frame on the back buffer; only hide the front after decode.
 * Never assign src on the visible layer (that blanks the transparent window).
 * Never opacity-crossfade (partial opacity flashes the desktop).
 */
let committedBodyPaint = null, pendingBodyPaint = null;
function confirmBodyPaint() {
  const fact = lifeFact, name = currentStateName, clipToken = clipPaintToken;
  const type = name === "sleep" && fact?.phase === "falling_asleep" ? "painted_sleep"
    : name !== "sleep" && (fact?.phase === "waking" || fact?.relocating) ? "painted_awake" : null;
  if (!type || !present || fact.roleId !== currentPack?.id || fact.surface !== "pet" ||
      fact.epoch !== spaceEpoch || !Number.isSafeInteger(fact.generation) || currentPack.transitionClips?.includes(name)) return;
  const key = `${fact.generation}:${fact.intentId}:${type}`;
  if (key === committedBodyPaint || pendingBodyPaint?.key === key) return;
  const request = { key }; pendingBodyPaint = request;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (pendingBodyPaint !== request) return;
    pendingBodyPaint = null;
    const image = frontLayer();
    if (!present || ["roleId", "surface", "epoch", "generation", "intentId"].some(key => lifeFact?.[key] !== fact[key]) ||
        fact.epoch !== spaceEpoch || clipToken !== clipPaintToken ||
        !image.complete || image.naturalWidth <= 0 ||
        !currentPack.states[name]?.frames.some(url => sameUrl(layerUrl(image), url))) return;
    committedBodyPaint = key;
    try { Promise.resolve(window.petApi.reportBodyProgress?.({ ...fact, type })).catch(() => {}); } catch (_) {}
  }));
}

function showFrame(url) {
  if (!present || !url) return;
  const token = ++framePaintToken;

  if (!spriteB) {
    sprite.src = url;
    sprite.classList.add("show");
    confirmBodyPaint();
    return;
  }

  const front = frontLayer();
  const back = backLayer();

  if (sameUrl(layerUrl(front), url) && front.classList.contains("show")) {
    confirmBodyPaint();
    return;
  }

  const applySwap = () => {
    if (token !== framePaintToken) return;
    back.classList.add("snap");
    front.classList.add("snap");
    // Back fully opaque first while front still covers — then drop front.
    back.classList.add("show");
    front.classList.remove("show");
    frontIsA = !frontIsA;
    confirmBodyPaint();
  };

  const arm = () => {
    if (token !== framePaintToken) return;
    if (back.complete && back.naturalWidth > 0) {
      applySwap();
      return;
    }
    const onDone = () => {
      back.removeEventListener("load", onDone);
      back.removeEventListener("error", onDone);
      applySwap();
    };
    back.addEventListener("load", onDone);
    back.addEventListener("error", onDone);
  };

  if (sameUrl(layerUrl(back), url)) {
    arm();
    return;
  }
  back.src = url;
  arm();
}

function applyPuppetTransform() {
  if (!puppet) return;
  const flip = `scaleX(${facingScale})`;
  // Scaling/rotating a held sprite moves the actual grab point away from the
  // cursor; keep that point stable while dragged.
  const lift = "";
  puppet.style.transform = flip + lift;
  puppet.classList.toggle("lifted", dragging);
}

function setFacing(dir) {
  const next = dir === "left" ? "left" : "right";
  if (facing === next) return;
  facing = next;
  positionBubble();
  window.petApi.reportPetFacing?.(next);
  if (turnRaf) cancelAnimationFrame(turnRaf);
  const target = facing === "left" ? -1 : 1;
  if (reduceMotion) { facingScale = target; applyPuppetTransform(); return; }
  const from = facingScale, started = performance.now();
  const tick = now => {
    const t = Math.min(1, (now - started) / 180);
    facingScale = window.PetGeometry.turnScale(from, target, t);
    applyPuppetTransform();
    turnRaf = t < 1 ? requestAnimationFrame(tick) : 0;
  };
  turnRaf = requestAnimationFrame(tick);
}

function catalog() {
  return Behavior.catalogFromPack(currentPack);
}

function playState(name, { force = false, line = null, reason = "event", atBoundary = false } = {}) {
  if (!present) return Promise.resolve(false);
  if (!currentPack?.states) return Promise.resolve(false);
  if (!currentPack.states[name]) name = "idle";
  if (!force && busy && name !== "idle") return Promise.resolve(false);
  const options = { force, line, reason, atBoundary };
  if (currentPack.anchors) {
    // Speech remains immediate even when motion waits for a loop/transition boundary.
    if (line) { showBubble(line); options.line = false; }
    return animationFlow.request(name, options);
  }
  playClip(name, options);
  return Promise.resolve(true);
}

function playClip(name, { force = false, line = null, reason = "event" } = {}) {
  if (!present) return;
  if (!currentPack?.states) return;
  const def = currentPack.states[name] || currentPack.states.idle;
  if (!def?.frames?.length) return;
  if (!force && busy && name !== "idle") return;

  clearAnimTimer();
  // Drop any pending back-buffer decode from the previous clip.
  framePaintToken += 1; clipPaintToken++; pendingBodyPaint = null;
  if (name !== "blink") clearIdleTimer();
  currentStateName = name;
  playReason = reason;
  frameIndex = 0;
  frameDir = 1;
  busy = name !== "idle" && name !== "blink" && !def.loop;

  if (line) showBubble(line);
  else if (line !== false && name !== "idle" && name !== "blink" && reason !== "life") {
    const lines = currentPack.dialogue?.onAction?.[name];
    if (Array.isArray(lines) && lines.length) {
      showBubble(lines[Math.floor(Math.random() * lines.length)]);
    }
  }

  const n = def.frames.length;
  const usePingpong = Boolean(def.loop && def.pingpong && n > 2);
  showFrame(def.frames[0]);

  if (n === 1 && def.loop) {
    busy = false;
    if (name === "idle" && reason === "idle" && lifeEnabled) scheduleLegacyIdle();
    return;
  }

  const ms = window.PetAnimationTransitions.clipTiming(def).frameIntervalMs;
  animTimer = setInterval(() => {
    if (usePingpong) {
      frameIndex += frameDir;
      if (frameIndex >= n - 1) {
        frameIndex = n - 1;
        frameDir = -1;
      } else if (frameIndex <= 0) {
        frameIndex = 0;
        frameDir = 1;
        locomotionBoundary?.(name);
        if (animationFlow.boundary(name)) return;
      }
      showFrame(def.frames[Math.max(0, Math.min(n - 1, frameIndex))]);
      return;
    }

    frameIndex += 1;
    if (frameIndex >= n) {
      if (def.loop) {
        locomotionBoundary?.(name);
        if (animationFlow.boundary(name)) return;
        frameIndex = 0;
        showFrame(def.frames[0]);
        return;
      }
      clearAnimTimer();
      busy = false;
      onClipEnded(name, reason);
      return;
    }
    showFrame(def.frames[frameIndex]);
  }, ms);
}

function onClipEnded(name, reason) {
  if (animationFlow.finish(name)) return;
  if (name === "blink") {
    if (currentStateName === "blink") playState("idle", { force: true, reason: playReason || "idle" });
    return;
  }
  if (dragging) return;
  if (reason === "roam") {
    if (locomotionActive || roamRaf) {
      playState(name, { force: true, reason: "roam" });
      return;
    }
    playState(catalog().idle || "idle", { force: true, reason: "idle" });
    return;
  }
  // A4b2a: animation end must NOT restart old random chain. Idle/blink only.
  playState("idle", { force: true, reason: "idle" });
}

function scheduleLegacyIdle() {
  clearIdleTimer();
  // A4b2a: basic blink continues locally. sleep/stretch/roam are NOT basic blink —
  // they require main-process autonomy permission.
  if (!currentPack?.states?.blink) return;
  idleTimer = setTimeout(() => {
    if (!currentPack || currentStateName !== "idle" || busy || dragging) {
      scheduleLegacyIdle();
      return;
    }
    if (currentPack.states.blink && Math.random() < 0.45) {
      const pack = currentPack;
      const token = lifeToken;
      playState("blink", { force: true, reason: "idle" }).then((started) => {
        if (!started || token !== lifeToken || currentPack !== pack || currentStateName !== "blink") return;
        // A one-shot returns through onClipEnded. Legacy looping blinks play
        // one actual cycle, never a fixed 220ms slice or a pre-entry timeout.
        if (!pack.states.blink.loop) return;
        if (pack.anchors) playState("idle", { force: true, reason: "idle" });
        else idleTimer = setTimeout(() => {
          if (token === lifeToken && currentStateName === "blink") playState("idle", { force: true, reason: "idle" });
        }, window.PetAnimationTransitions.clipTiming(pack.states.blink).durationMs);
      });
      return;
    }
    scheduleLegacyIdle();
  }, 2500 + Math.random() * 2500);
}

function scheduleLifeAfter(ms, token) {
  // A4b2a: retained for blink pacing only. Must NOT pick the next random activity.
  clearIdleTimer();
  if (!currentPack) return;
  idleTimer = setTimeout(() => {
    if (token !== lifeToken) return;
    // Stay idle; main scheduler initiates autonomous action/move.
    if (currentStateName === "idle") scheduleLegacyIdle();
  }, ms);
  if (currentStateName === "idle" && catalog().blink) {
    blinkTimer = setTimeout(() => {
      if (token !== lifeToken || currentStateName !== "idle" || dragging) return;
      playState("blink", { force: true, reason: "idle" });
    }, Math.min(ms - 200, 900 + Math.random() * 1200));
  }
}

async function continueLife() {
  // A4b2a: renderer must NOT pick the next random activity/move.
  // Production: ONLY main scheduler may initiate autonomous action/move.
  if (!dragging) {
    clearLocomotionTimer();
    stopRoam();
    playState("idle", { force: true, reason: "idle" });
  }
}

function stopRoam() {
  if (roamRaf) {
    cancelAnimationFrame(roamRaf);
    roamRaf = 0;
  }
}

async function startDirectedWalk({
  token,
  direction,
  distance,
  actionName,
  then = "idle",
} = {}) {
  if (token !== lifeToken) return;
  const dist0 = Math.max(40, Math.min(900, Number(distance) || 220));
  let dir = direction;
  if (dir === "current" || !dir) dir = facing;
  if (dir === "left" || dir === "right") setFacing(dir);

  let dx = 0;
  let dy = 0;
  try {
    const space = await window.petApi.getWorkArea?.();
    if (token !== lifeToken) return;
    if (space?.win && space?.work && Behavior.directedPlan) {
      const plan = Behavior.directedPlan({
        direction: dir,
        win: space.win,
        work: space.work,
        distance: dist0,
        minRoom: 8,
      });
      dx = plan.dx || 0;
      dy = plan.dy || 0;
      if (plan.facing) setFacing(plan.facing);
    } else {
      if (dir === "left") dx = -dist0;
      else if (dir === "right") dx = dist0;
      else if (dir === "up") dy = -dist0;
      else if (dir === "down") dy = dist0;
    }
  } catch (_) {
    if (dir === "left") dx = -dist0;
    else if (dir === "right") dx = dist0;
    else if (dir === "up") dy = -dist0;
    else if (dir === "down") dy = dist0;
  }

  const walkName = currentPack?.states?.[actionName]
    ? actionName
    : currentPack?.states?.walk
      ? "walk"
      : currentPack?.states?.run
        ? "run"
        : catalog().idle || "idle";
  lastKind = "event";
  lastAction = walkName;
  const gen = locomotionGen;
  locomotionActive = true;
  const started = await playState(walkName, { force: true, line: false, reason: "roam", atBoundary: true });
  if (!started || token !== lifeToken || gen !== locomotionGen || dragging) return;

  const finish = () => {
    locomotionBoundary = null;
    if (locomotionTimer) clearTimeout(locomotionTimer);
    locomotionTimer = null;
    locomotionActive = false;
    if (token !== lifeToken || gen !== locomotionGen) return;
    // A4b2a: never chain into renderer-picked life after a directed walk.
    playState(catalog().idle || "idle", { force: true, reason: "idle" });
  };

  const def = currentPack.states[walkName];
  const cycleMs = def.frames.length > 1 && !reduceMotion && (dx || dy)
    ? window.PetAnimationTransitions.clipTiming(def).durationMs : 0;
  const boundaryDriven = Boolean(currentPack.anchors && def.loop && cycleMs);
  const session = window.PetLocomotion.createSession({
    dx,
    dy,
    reduceMotion,
    startedAt: performance.now(),
    cycleMs,
  });
  if (boundaryDriven) {
    let cyclesLeft = Math.round(session.durationMs / cycleMs);
    // The animation clock owns the final anchor. Finish the exact remaining
    // distance there, then queue the exit before animationFlow.boundary runs.
    locomotionBoundary = (name) => {
      if (name !== walkName || token !== lifeToken || gen !== locomotionGen || --cyclesLeft > 0) return;
      const final = session.step(session.startedAt + session.durationMs);
      if (final.nudge.dx || final.nudge.dy) window.petApi.nudgeBy?.(final.nudge);
      finish();
    };
  }
  const tick = () => {
    locomotionTimer = null;
    if (token !== lifeToken || gen !== locomotionGen) return;
    const sample = session.step(performance.now());
    if (!dragging && (sample.nudge.dx || sample.nudge.dy)) {
      window.petApi.nudgeBy?.(sample.nudge);
    }
    if (!sample.done) {
      locomotionTimer = setTimeout(tick, 32);
      return;
    }
    if (!boundaryDriven) finish();
  };
  locomotionTimer = setTimeout(tick, 32);
}

async function startRoam(token, actionName) {
  const space = await window.petApi.getWorkArea?.();
  if (token !== lifeToken) return;
  if (!space?.win || !space?.work) {
    playState(actionName || "idle", { force: true, reason: "life" });
    scheduleLifeAfter(Behavior.idleDwellMs(), token);
    return;
  }
  let plan = Behavior.roamPlan({
    facing,
    win: space.win,
    work: space.work,
    distance: Behavior.roamDistancePx(),
  });
  if (!plan.ok) {
    setFacing(plan.facing);
    playState(catalog().idle || "idle", { force: true, reason: "life" });
    scheduleLifeAfter(Behavior.turnDwellMs(), token);
    return;
  }
  setFacing(plan.facing);
  const walk = currentPack?.states?.[actionName] ? actionName : catalog().idle || "idle";
  const started = await playState(walk, { force: true, reason: "roam" });
  if (!started || token !== lifeToken || dragging) return;
  if (reduceMotion) {
    window.petApi.nudgeBy?.({ dx: plan.dx, dy: 0 });
    scheduleLifeAfter(400, token);
    return;
  }
  const duration = window.PetAnimationTransitions.clipTiming(currentPack.states[walk]).durationMs;
  const start = performance.now();
  let lastT = start;
  const step = (now) => {
    if (token !== lifeToken || dragging) return;
    const t = Math.min(1, (now - start) / duration);
    const dt = now - lastT;
    lastT = now;
    const eased = t < 0.08 || t > 0.92 ? 0 : 1;
    if (eased && dt > 0) {
      const slice = plan.dx / (duration * 0.84);
      window.petApi.nudgeBy?.({ dx: slice * dt, dy: 0 });
    }
    if (t < 1) roamRaf = requestAnimationFrame(step);
    else {
      roamRaf = 0;
      if (token === lifeToken) playState(catalog().idle || "idle", { force: true, reason: "idle" });
    }
  };
  roamRaf = requestAnimationFrame(step);
}

// Like stage-life: remember the old sleep fact, revoke its intent, then confirm
// the awake frame under the new identity. Gesture playback never waits on IPC.
function interruptBody() {
  const fact = lifeFact, token = lifeToken;
  if (!fact || fact.roleId !== currentPack?.id || fact.surface !== "pet" || fact.epoch !== spaceEpoch) return undefined;
  const asleep = ["asleep", "waking"].includes(fact.phase);
  if (!asleep && !["falling_asleep", "resting"].includes(fact.phase)) return asleep;
  pendingBodyPaint = null;
  animationFlow.reset(currentPack);
  playState("idle", { force: true, reason: "interaction" });
  try {
    Promise.resolve(window.petApi.reportBodyProgress?.({ ...fact, type: "interrupted", reason: "interaction" })).then(result => {
      const next = result?.snapshot;
      if (!result?.ok || !next || token !== lifeToken || !present || next.roleId !== currentPack?.id || next.epoch !== spaceEpoch ||
          next.generation !== fact.generation || (lifeFact && (lifeFact.generation !== next.generation || lifeFact.intentId > next.intentId))) return;
      lifeFact = next;
      confirmBodyPaint();
    }).catch(() => {});
  } catch (_) {}
  return asleep;
}
function playClickReaction() {
  const fact = lifeFact;
  bumpLife();
  const asleep = interruptBody();
  if (asleep !== undefined) {
    try { Promise.resolve(window.petApi.reportBehavior?.({ ...fact, kind: "poke", asleep })).catch(() => {}); } catch (_) {}
  }
  try { window.petApi.autonomyActivity?.("click"); } catch (_) {}
  const action = Behavior.pickClick(catalog(), lastAction);
  lastKind = "click";
  lastAction = action;
  playState(action, { force: true, reason: "click" });
}

function playDoubleClick() {
  bumpLife(); interruptBody();
  window.petApi.setPetComposeHover?.(false, true);
  window.petApi.openChat?.();
}

async function loadPack(pack) {
  visualEnvelope = null;
  for (const property of ["--hit-top", "--hit-left", "--hit-right"]) hit?.style.removeProperty?.(property);
  const loadRevision = ++packLoadRevision;
  groundRevision += 1;
  if (turnRaf) cancelAnimationFrame(turnRaf);
  turnRaf = 0;
  facingScale = facing === "left" ? -1 : 1;
  bumpLife();
  animationFlow.reset(null);
  const token = lifeToken;
  clearAnimTimer();
  framePaintToken += 1; clipPaintToken++; pendingBodyPaint = null;
  clearTimeout(bubbleTimer);
  bubbleWriter?.clear();
  setReplyDisplayBusy(false);
  bubbleReading = false;
  clearTimeout(clickTimer);
  bubbleTimer = clickTimer = null;
  bubbleRevision++; replyExtras?.clear(); bubble?.classList.remove("has-extras");
  bubble?.classList.remove("show");
  if (bubbleText) bubbleText.textContent = "";
  if (!pack?.states || !Object.values(pack.states).some((st) => st.frames?.length)) {
    currentPack = null;
    currentStateName = "idle";
    busy = dragging = false;
    for (const layer of [sprite, spriteB]) {
      layer?.classList.remove("show");
      layer?.removeAttribute("src");
    }
    applyPuppetTransform();
    return;
  }
  currentPack = pack;
  puppet?.style.setProperty("--foot-y", "100%");
  void reportGround(pack);
  animationFlow.reset(pack);
  for (const st of Object.values(pack.states || {})) {
    for (const url of st.frames || []) {
      const im = new Image();
      im.src = url;
    }
  }
  applyPackGeometry(pack);
  const pixelish = /pixel|blob/i.test(pack.id || "") || /pixel/i.test(pack.name || "");
  const rendering = pixelish ? "pixelated" : "auto";
  sprite.style.imageRendering = rendering;
  if (spriteB) spriteB.style.imageRendering = rendering;
  busy = false;
  dragging = false;
  applyPuppetTransform();
  // Start the base frame clock independently of asynchronous window sizing.
  // Hover/activity may cancel a greeting, but cannot cancel role initialization.
  playState("idle", { force: true, reason: "idle" });
  let resizeResult = null;
  if (window.petApi.resizeToPack) {
    resizeResult = await window.petApi.resizeToPack({
      hasDialogue: Boolean(pack.persona || pack.dialogue),
      bubbleH: 0,
    });
  }
  if (loadRevision !== packLoadRevision) return;
  if (geometryMatches(pack, resizeResult?.petScaleGeometry)) {
    petScaleGeometry = resizeResult.petScaleGeometry;
    applyPackGeometry(pack, petScaleGeometry);
  }
  // Startup greetings are model-driven fixed events owned by main.
  // A4b2a: role load must NOT start old random chain. Blink-only idle loop is fine.
  if (lifeEnabled) {
    scheduleLegacyIdle();
  }
}

async function bootstrap() {
  window.petApi.onPetScaleGeometryChanged?.((layout) => {
    if (geometryMatches(currentPack, layout)) {
      petScaleGeometry = layout;
      applyPackGeometry(currentPack, layout);
    }
  });
  const floaterHost = document.getElementById("layout") || stage;
  window.petApi.onFloatText?.((text) => showBubble(text));

  // A4b3b display ack: wait for paint opportunity across >=2 frames; bounded TTL tombstones.
  // Cancel only revokes/hides the matching autonomy token — never user-driven lines.
  // Ownership helpers live in autonomy-display-lifecycle.js (shared with tests).
  const ADL = globalThis.AutonomyDisplayLifecycle;
  if (!ADL) {
    throw new Error("AutonomyDisplayLifecycle missing — load autonomy-display-lifecycle.js before pet.js");
  }
  const AUTONOMY_TOMB_TTL_MS = ADL.DEFAULT_TOMB_TTL_MS;
  let autonomyDisplayToken = null;
  const autonomyTombs = ADL.createAutonomyTombStore(AUTONOMY_TOMB_TTL_MS);
  const tombAutonomyToken = (tok) => autonomyTombs.tomb(tok);
  const isAutonomyTomb = (tok) => autonomyTombs.isTomb(tok);
  const hideAutonomyFloaterForToken = (tok) => {
    autonomyTombs.hideFloaterForToken(floaterHost, tok);
    if (bubble?.getAttribute("data-autonomy-token") === String(tok)) {
      bubble.classList.remove("show");
      bubble.removeAttribute("data-autonomy-token");
      bubbleWriter?.clear();
      clearTimeout(bubbleTimer);
    }
  };
  const waitTwoAnimationFrames = () => ADL.waitTwoAnimationFrames();

  window.petApi.onAutonomyDisplayCancel?.((payload) => {
    const tok = payload && payload.token;
    if (!tok) return;
    tombAutonomyToken(tok);
    if (autonomyDisplayToken && String(autonomyDisplayToken) === String(tok)) {
      autonomyDisplayToken = null;
    }
    // Hide only same-token autonomy floater content — do not wipe newer explicit user lines.
    hideAutonomyFloaterForToken(tok);
  });

  window.petApi.onAutonomyDisplay?.((payload) => {
    const token = payload && payload.token;
    const text = payload && payload.text ? String(payload.text) : "";
    const ack = (status) => {
      try {
        window.petApi.autonomyDisplayAck?.({
          token,
          status,
          topicId: payload && payload.topicId ? payload.topicId : null,
          kind: payload && payload.kind ? payload.kind : null,
        });
      } catch (_) {}
    };
    void (async () => {
      if (!token) {
        ack("NOT_SHOWN");
        return;
      }
      // Cancelled/consumed tombstones reject re-display (do not delete on first intercept).
      if (isAutonomyTomb(token)) {
        ack("NOT_SHOWN");
        return;
      }
      // Hidden documents may pause rAF — reject immediately so stale lines cannot resume later.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        tombAutonomyToken(token);
        ack("NOT_SHOWN");
        return;
      }
      autonomyDisplayToken = token;
      const requireBody = Boolean(text);
      try {
        if (text) {
          if (showBubble(text, undefined, { autonomous: true, reply: payload })) bubble.setAttribute("data-autonomy-token", String(token));
        }
        const painted = await waitTwoAnimationFrames();
        const bodyOwned = requireBody
          ? ADL.bodyStillOwnedByToken(floaterHost, token)
          : true;
        if (
          !ADL.shouldAckDisplayed({
            painted,
            visibilityState: typeof document !== "undefined" ? document.visibilityState : "visible",
            isTomb: isAutonomyTomb(token),
            currentToken: autonomyDisplayToken,
            expectedToken: token,
            requireBody,
            bodyOwned,
          })
        ) {
          hideAutonomyFloaterForToken(token);
          if (autonomyDisplayToken === token) autonomyDisplayToken = null;
          tombAutonomyToken(token);
          ack("NOT_SHOWN");
          return;
        }
        // Consumed: keep tombstone so the same token cannot re-show.
        tombAutonomyToken(token);
        ack("DISPLAYED");
      } catch (_) {
        tombAutonomyToken(token);
        ack("NOT_SHOWN");
      } finally {
        if (autonomyDisplayToken === token) autonomyDisplayToken = null;
      }
    })();
  });

  const data = await window.petApi.getBootstrap();
  lifeFact = data.petLife || null;
  lifeEnabled = data?.settings?.lifeStream === true;
  petScale = safePetScale(data?.settings?.petScale);
  petScaleGeometry = data?.petScaleGeometry || petScaleGeometry;
  await loadPack(data.pack);

  let packRequest = 0;
  window.petApi.onPackChanged(async () => {
    const request = ++packRequest;
    const requestedScaleRevision = scaleRevision;
    const next = await window.petApi.getBootstrap();
    lifeFact = next.petLife || null;
    if (request === packRequest) {
      if (scaleRevision === requestedScaleRevision) {
        petScale = safePetScale(next?.settings?.petScale);
      }
      // The bootstrap response can lag behind a scale event. Only accept its
      // geometry if it still describes the selected pack and current scale.
      if (geometryMatches(next?.pack, next?.petScaleGeometry, petScale)) petScaleGeometry = next.petScaleGeometry;
      await loadPack(next.pack);
    }
  });

  window.petApi.onSettingsChanged?.((s) => {
    const scale = safePetScale(s?.petScale);
    const scaleChanged = scale !== petScale;
    if (scaleChanged) {
      scaleRevision += 1;
      petScale = scale;
      applyPackGeometry(currentPack, petScaleGeometry);
    }
    const next = s?.lifeStream === true;
    const lifeChanged = next !== lifeEnabled;
    if (!scaleChanged && !lifeChanged) return;
    lifeEnabled = next;
    bumpLife();
    // A4b2a: life toggle must NOT restart old random chain.
    playState("idle", { force: true, reason: "idle" });
    if (lifeEnabled) scheduleLegacyIdle();
  });

  window.petApi.onPlayAction?.((payload) => {
    if (!present || (spaceEpoch !== null && payload?.epoch !== spaceEpoch)) return;
    const asked = typeof payload === "string" ? payload : payload?.action;
    const rawLine = typeof payload === "object" && payload ? payload.line : null;
    const source =
      typeof payload === "object" && payload && payload.source
        ? String(payload.source)
        : "user";
    const permission =
      typeof payload === "object" && payload && payload.permission
        ? String(payload.permission)
        : source;
    const autonomous =
      source === "autonomy" ||
      source === "model" ||
      permission === "life" ||
      permission === "autonomy" ||
      permission === "model";
    // Autonomous local action without an explicit line must NOT trigger onAction lines.
    const lineOpt = autonomous
      ? rawLine
        ? rawLine
        : false
      : null;
    const cue = window.PetControlTags
      ? window.PetControlTags.parseControlDialogue(rawLine || "")
      : { display: String(rawLine || "").trim(), action: null, emotion: null };
    const spoken = cue.display || "";
    if (dragging) { if (spoken) showBubble(spoken); return; }
    const tagged = window.PetControlTags ? window.PetControlTags.playableCue(currentPack, cue) : null;
    const name = asked || (!asked && tagged ? tagged : null);
    const line = spoken || (cue.action || cue.emotion ? "" : rawLine);
    const move = typeof payload === "object" && payload ? payload.move : null;
    const travel = window.PetLocomotion.travelRequest({
      action: name,
      move,
      line: autonomous ? line || null : line,
    });
    if (travel) {
      bumpLife();
      if (line) showBubble(line);
      else if (!autonomous && lineOpt !== false) {
        /* user paths keep original lines via playState below if needed */
      }
      startDirectedWalk({
        token: lifeToken,
        direction: travel.direction,
        distance: travel.distance,
        actionName: travel.action,
        then: "idle",
      });
      return;
    }
    if (name && currentPack?.states?.[name]) {
      bumpLife();
      lastKind = autonomous ? "life" : "event";
      lastAction = name;
      playState(name, {
        force: true,
        line: autonomous ? (line ? line : false) : line || null,
        reason: autonomous ? "life" : "event",
      });
    } else if (line) {
      showBubble(line);
      // A4b2a: do not restart random chain after speech-only play.
    }
  });

  window.petApi.onShowBubble?.((text) => showBubble(text));

  window.petApi.onFacing?.((dir) => {
    setFacing(dir);
  });

  const listenDot = document.getElementById("listen-dot");
  const mic = window.PetMicSession.create();

  function recordOf(payload) {
    if (payload && typeof payload === "object") {
      return { cmd: payload.cmd, sessionId: payload.sessionId };
    }
    return { cmd: payload, sessionId: undefined };
  }

  async function discardMic(sessionId) {
    const rec = mic.markCancel(sessionId);
    if (rec === undefined) return;
    if (listenDot) listenDot.classList.remove("on");
    if (rec) {
      try {
        await rec.stop(false);
      } catch (_) {}
    }
  }

  async function startMic(sessionId) {
    const mine = mic.begin(sessionId);
    const rec = window.PetPcm.create(() => {
      if (!mic.isCurrent(mine)) return;
      window.petApi.voiceStop(sessionId, true).catch(async error => {
        await discardMic(sessionId);
        await showMicProblem(error, sessionId);
      });
    });
    try {
      await rec.start();
    } catch (err) {
      try {
        await rec.stop(false);
      } catch (_) {}
      throw err;
    }
    if (!mic.accept(mine, rec)) {
      try {
        await rec.stop(false);
      } catch (_) {}
      try {
        await window.petApi.voiceCancel?.(sessionId);
      } catch (_) {}
      return;
    }
    let ready;
    try { ready = await window.petApi.voiceReady?.(sessionId); }
    catch (error) { await discardMic(sessionId); throw error; }
    if (!mic.isCurrent(mine)) return;
    if (ready?.ok === false) { await discardMic(sessionId); return; }
    if (listenDot) listenDot.classList.add("on");
  }

  const showVoiceProcessFailure = () => showLocalizedBubble("errors.voice.process_failed", "Couldn't process audio. Try again.");

  async function stopMicAndSend(sessionId) {
    const rec = mic.markStop(sessionId);
    if (rec === undefined) return;
    if (listenDot) listenDot.classList.remove("on");
    if (!rec) {
      try {
        await window.petApi.voiceCancel?.(sessionId);
      } catch (_) {}
      showLocalizedBubble("errors.mic.slow", "The microphone took too long to start. Nothing was recorded. Try again.");
      return;
    }
    let buf;
    try {
      buf = await rec.stop(true);
    } catch (err) {
      console.error(err);
      try {
        await window.petApi.voiceCancel?.(sessionId);
      } catch (_) {}
      showVoiceProcessFailure();
      return;
    }
    let result;
    try {
      result = await window.petApi.transcribeAudio(buf, "audio/wav", false, sessionId);
    } catch (err) {
      console.error(err);
      try {
        await window.petApi.voiceCancel?.(sessionId);
      } catch (_) {}
      showVoiceProcessFailure();
      return;
    }
    if (result && result.ok === false && result.error === "too-short") showLocalizedBubble("errors.voice.too_early", "Hold the button longer as you speak.");
  }

  async function showMicProblem(err, sessionId) {
    console.error(err);
    Promise.resolve(window.petApi.reportVoiceError?.(`${err?.name || "Error"}: ${err?.message || err}`)).catch(console.error);
    let ignored = false;
    try {
      const res = await window.petApi.voiceCancel?.(sessionId);
      ignored = Boolean(res && res.ignored);
    } catch (cancelErr) {
      console.error(cancelErr);
    }
    if (ignored) return;
    const known = window.PetUserErrors?.micFailureDescriptor?.(err);
    if (known) showLocalizedBubble(known.key, undefined, known.params);
    else showLocalizedBubble("errors.mic.open", "Couldn't open the microphone. Check your system microphone settings.");
  }

  window.petApi.onVoiceRecord?.(async (payload) => {
    const { cmd, sessionId } = recordOf(payload);
    try {
      if (cmd === "start") await startMic(sessionId);
      if (cmd === "stop") await stopMicAndSend(sessionId);
      if (cmd === "cancel") await discardMic(sessionId);
    } catch (err) {
      await discardMic(sessionId);
      await showMicProblem(err, sessionId);
    }
  });

  window.petApi.onVoiceState?.((s) => {
    window.PetVoicePresent.presentVoiceState(s, {
      setListenDot(on) {
        if (!listenDot) return;
        listenDot.classList.toggle("on", on);
      },
      floatText(text) {
        window.petApi.floatText(text);
      },
    });
  });

  window.petApi.onComposeFlag?.((on) => {
    composeOpen = Boolean(on);
    if (!composeOpen) pointerHover = null;
    bumpLife();
    // A4b2a: compose close must NOT restart old random chain.
    if (!composeOpen && !dragging) {
      playState("idle", { force: true, reason: "idle" });
      if (lifeEnabled) scheduleLegacyIdle();
    }
  });

  window.petApi.onOpenCompose?.((extra) => {
    if (extra?.history) window.petApi.openChat?.();
    else window.petApi.setComposeOpen?.({ compose: true });
  });

  function setDragging(on) {
    dragging = Boolean(on);
    applyPuppetTransform();
    if (dragging) {
      bumpLife(); interruptBody();
      animationFlow.reset(currentPack);
      playState("idle", { force: true, reason: "held" });
      try { window.petApi.autonomyActivity?.("drag"); } catch (_) {}
      puppet?.classList.add("lifted");
    } else {
      puppet?.classList.remove("lifted");
      applyPuppetTransform();
      // A4b2a: end drag returns to idle, not immediate random roam.
      playState("idle", { force: true, reason: "idle" });
      if (lifeEnabled) scheduleLegacyIdle();
    }
  }

  let pointerHover = null, pointerPass = null, launcherDismissed = false;
  function syncPointer(x, y) {
    const target = document.elementFromPoint?.(x, y);
    const over = !ptr?.dragging && Boolean(target && (target === hit || hit?.contains?.(target)));
    const reading = bubble?.classList.contains("show") && bubble.contains(target);
    const pass = !(over || reading || ptr);
    if (!over) launcherDismissed = false;
    const showLauncher = over && !launcherDismissed;
    if (pointerHover !== showLauncher) { pointerHover = showLauncher; window.petApi.setPetComposeHover?.(showLauncher); }
    if (pointerPass !== pass) { pointerPass = pass; window.petApi.setMousePassthrough?.(pass); }
  }
  // Hit testing runs once per frame at the latest cursor position; press,
  // release, leave and blur apply a pending move first so they see it.
  let pointerRaf = 0, pointerLatest = null;
  function dropPointerMove() {
    if (pointerRaf) cancelAnimationFrame(pointerRaf);
    pointerRaf = 0;
    pointerLatest = null;
  }
  function flushPointer() {
    const point = pointerLatest;
    dropPointerMove();
    if (point) syncPointer(point.x, point.y);
  }
  window.addEventListener("mousemove", e => {
    pointerLatest = { x: e.clientX, y: e.clientY };
    if (!pointerRaf) pointerRaf = requestAnimationFrame(flushPointer);
  });
  window.addEventListener("mouseout", e => { if (!e.relatedTarget) flushPointer(); });
  window.petApi.onPetPointer?.(point => {
    // Main's sample is newer than any move still waiting for a frame.
    dropPointerMove();
    if (point.reset) { pointerHover = null; pointerPass = null; }
    syncPointer(point.x, point.y);
    updateBubbleViewport(point);
  });

  const pointerTarget = hit || sprite;
  let ptr = null;
  let lastClickAt = null;

  pointerTarget.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    flushPointer();
    try {
      pointerTarget.setPointerCapture(e.pointerId);
    } catch (_) {}
    const rect = stage.getBoundingClientRect();
    ptr = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      grab: { x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) },
      dragging: false,
      closedCompose: false,
    };
    window.petApi.setMousePassthrough?.(false);
  });

  window.addEventListener("pointermove", (e) => {
    if (!ptr || e.pointerId !== ptr.id) return;
    if (!ptr.dragging && Pointer.shouldStartDrag({ x: ptr.x, y: ptr.y }, { x: e.clientX, y: e.clientY })) {
      ptr.dragging = true;
      ptr.packId = currentPack?.id;
      const gesture = ptr;
      Promise.resolve(window.petApi.beginPetDrag?.({ packId: ptr.packId, grab: ptr.grab })).then(result => {
        if (result?.ok === false && ptr === gesture) { ptr.dragging = false; setDragging(false); }
      }).catch(error => { if (ptr === gesture) { ptr.dragging = false; setDragging(false); } console.error(error); });
      setDragging(true);
    }
    if (!ptr.dragging) return;
    // Main samples the absolute native DIP cursor independently of renderer
    // scheduling, including while the pointer leaves this small window.
  });

  function endPointer(e, { click }) {
    if (!ptr || (e && e.pointerId !== ptr.id)) return;
    flushPointer();
    const wasDrag = ptr.dragging;
    const packId = ptr.packId;
    const closedCompose = ptr.closedCompose;
    const x = e?.clientX ?? ptr.x;
    const y = e?.clientY ?? ptr.y;
    const pointerId = ptr.id;
    ptr = null;
    try {
      pointerTarget.releasePointerCapture(pointerId);
    } catch (_) {}
    if (wasDrag) {
      Promise.resolve(window.petApi.endPetDrag?.({ packId, cancelled: !click })).catch(console.error);
      setDragging(false);
      return;
    }
    // Press that only dismissed the dialog is not a click / double-click.
    if (!click || closedCompose) return;
    const now = { t: Date.now(), x, y };
    if (Pointer.isDoubleClick(lastClickAt, now)) {
      lastClickAt = null;
      if (clickTimer) {
        clearTimeout(clickTimer);
        clickTimer = null;
      }
      launcherDismissed = true;
      pointerHover = false;
      playDoubleClick();
      return;
    }
    lastClickAt = now;
    if (clickTimer) clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      clickTimer = null;
      playClickReaction();
    }, Pointer.DOUBLECLICK_MS);
  }

  window.addEventListener("pointerup", (e) => {
    if (e.button !== 0) return;
    endPointer(e, { click: true });
  });
  window.addEventListener("pointercancel", (e) => {
    endPointer(e, { click: false });
  });
  window.addEventListener("blur", () => { flushPointer(); if (ptr) endPointer(null, { click: false }); });
  pointerTarget.addEventListener("lostpointercapture", event => endPointer(event, { click: false }));
  window.addEventListener("beforeunload", () => {
    if (turnRaf) cancelAnimationFrame(turnRaf);
    dropPointerMove();
    if (ptr?.dragging) window.petApi.endPetDrag?.({ packId: ptr.packId, cancelled: true });
  });

  pointerTarget.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (ptr?.dragging || dragging) return;
    window.petApi.openPetMenu?.({ x: e.screenX, y: e.screenY });
  });
}

bootstrap().catch(console.error);

window.petApi.onChatReplyDisplay?.(payload => {
  if ((payload?.proof && payload.proof.roleId !== currentPack?.id) ||
      (payload?.packId !== undefined && payload.packId !== currentPack?.id) || !payload?.text) return;
  if (showBubble(payload.text, undefined, { reply: payload })) window.PetChatPresentation?.ack(payload.proof);
});
