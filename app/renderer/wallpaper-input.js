(function () {
"use strict";
const { t, tOr, label, bindDom } = window.PetI18n;
const api = window.petApi, $ = id => document.getElementById(id);
const modelEntry = window.PetModelEntry;
let modelReady = modelEntry ? null : true, focusOnReady = false, sending = false;
function setSending(pending) {
  sending = pending;
  $("send").disabled = pending || !modelReady;
}
const speech = window.PetSpeechBubble, attached = window.PetAttachedAnchor;
const writer = speech.create({ element: $("reply"), ready: false, onStart: present, onEnd: concealBubble });
let config = null, pose = null, roleId = null, visible = false, passthrough = true, spaceEpoch = null;
let anchorPet = null, hoverBody = null, quickPet = null, expressionSlot = null, dockBox = null, dockSide = null;
let dockHovered = false, dockLeaveTimer = null, nestReturnActive = false;
let currentDraftOwner = null, ownerRequest = 0;
let owner = null, lastDraft = null, generation = 0, displayToken = null;
let tipTimer = null, timedTipText = "", pendingTip = null, tipSize = null, replySize = null, replyFacing = null;
let cursorEpoch = null, cursorFrame = null, cursorPoint = null, cursorTarget = null, cursorGeneration = 0;
let pointerBlocked = false;
let layoutFrame = null, layoutGeneration = 0, speechFrame = null, followText = true, hoverReading = false, focusReading = false;
const queuedChoices = new Map(), pendingAutonomy = new Map();
const lifecycle = window.AutonomyDisplayLifecycle, tombs = lifecycle.createAutonomyTombStore(lifecycle.DEFAULT_TOMB_TTL_MS);
function showModelEntry() {
  modelEntry?.refresh();
  if (visible) expanded(false);
}
let pendingChoice;
const replyExtras = window.PetReplyExtras?.create({ container: $("reply-extras"), onChange: position,
  onNeedsModel: showModelEntry,
  answerLocalChoice: api.answerChoice,
  onLocalNotice: key => { writer.finish(); tip(null, key); },
  onDismiss: () => writer.finish(),
  onAnswer: async (option, choices) => {
    const mine = ++generation; setSending(true);
    const request = pendingChoice = { id: choices.id, generation: mine };
    if (!replyExtras.active) writer.finish();
    api.autonomyActivity?.("input");
    try {
      const result = await api.answerChoice({ groupId: choices.id, optionId: option.id });
      if (mine === generation && result?.needsModel && !result.stale) {
        showModelEntry();
        return result;
      }
      if (mine === generation && writer.current?.reply?.choices?.id === choices.id) writer.finish();
      if (mine === generation && result?.reason === "stale-choices") {
        failure(tOr("chat.reply.expired", undefined, "Those replies expired. You can still type what you’d like to say.")); return;
      }
      if (mine === generation && !result?.stale && (result?.text || result?.dailyReading) && !(result.error && result.fallbackTipShown)) {
        bubbleResult(result);
      }
      if (mine === generation && result?.error && !result.fallbackTipShown) failure(result.error);
    } catch (_) {
      if (mine !== generation) return;
      if (writer.current?.reply?.choices?.id === choices.id) writer.finish();
      failure(tOr("chat.reply.choice_failed", undefined, "Couldn’t get a reply. Check your model connection and try again."));
    }
    finally {
      if (pendingChoice === request) pendingChoice = null;
      if (mine === generation) setSending(false);
    }
  },
});
api.onReplyChoicesInvalidated?.(value => {
  for (const [group, item] of queuedChoices) if (!value?.id || value.all || value.id === group) { if (item.card) item.invalid = true; else { if (writer.current?.key !== item.key) writer.remove(item.key); queuedChoices.delete(group); } }
  replyExtras?.invalidate(value);
  if (pendingChoice?.generation === generation && pendingChoice.id === value?.id &&
      writer.current?.reply?.choices?.id === value.id) { writer.finish(); return; }
  if (writer.current?.reply?.choices && !writer.current.confirmation && !replyExtras?.active) writer.releaseOptions();
});
const toolConfirmation = window.PetReplyExtras?.createToolConfirmation?.({ container: $("wallpaper-tool-confirmation"),
  onAnswer: (id, approved) => { writer.remove(id); return api.answerChatToolConfirmation(id, approved); } });
api.onChatToolConfirmation?.(message => {
  if (typeof message?.id !== "string") return;
  if (!message.tool) { toolConfirmation?.update(message); writer.remove(message.id); return; }
  if (!visible || document.hidden || !toolConfirmation?.update(message)) return;
  writer.push({ text: "", key: message.id, reply: {}, interactive: true, confirmation: true, toolConfirmation: true, replace: true });
});
api.onLlmFailure?.(value => { if (value?.text) failure(value.text); });
window.addEventListener("backpack-request", () => {
  // The menu deliberately replaces the editor, preserving its draft.
  if (!$("composer").hidden) collapsed();
  dockHovered = true;
  stopDockLeave();
  updateDock();
});
function updateDock() {
  const dock = $("quick-actions"), food = window.petFoodDock;
  const eligible = Boolean(visible && quickPet && $("composer").hidden);
  if (!eligible || !dockHovered) dock.hidden = true;
  // Resolve the initial inventory ahead of the first hover so both buttons arrive together.
  food?.setVisible(eligible && (dockHovered || food.ready === false));
  if (eligible && dockHovered && food?.ready !== false) placeDock();
}
function stopDockLeave() {
  if (dockLeaveTimer == null) return;
  clearTimeout(dockLeaveTimer);
  dockLeaveTimer = null;
}
function resetDockHover() {
  stopDockLeave();
  dockHovered = false;
}
function collapsed() {
  focusOnReady = false;
  $("composer").hidden = true;
  api.autonomySetBusy?.("wallpaper-editor", false);
  api.setWallpaperEditor?.(false);
  updateDock();
  reportEntry();
  reportDialogueBounds();
  position();
  refreshCursor();
}
function expanded(focus = true) {
  if ($("composer").hidden) entryGeometryKey = "";
  $("composer").hidden = false;
  resetDockHover();
  updateDock();
  api.autonomySetBusy?.("wallpaper-editor", visible);
  api.setWallpaperEditor?.(true);
  focusOnReady = focus && modelReady === null;
  if (focus && modelReady) {
    api.autonomyActivity?.("input");
    $("input").focus();
  }
  reportEntry();
  position();
  refreshCursor();
}
let entryGeometry = null, entryGeometryKey = "", entryNode = null;
function entryBox() {
  const node = $("composer");
  if (node.hidden) return $("quick-actions").hidden ? null : dockBox;
  // Only entry state/configuration and viewport changes invalidate geometry.
  // Slot movement, typing and bubble ResizeObserver callbacks reuse this box.
  const key = JSON.stringify([visible, innerWidth, innerHeight, config?.bottomInset || 0]);
  if (key === entryGeometryKey) return entryGeometry;
  entryGeometryKey = key; entryNode = node;
  const box = visible ? node.getBoundingClientRect() : null;
  return entryGeometry = box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
}
let lastEntry = "";
function reportEntry() {
  if (!visible || !Number.isSafeInteger(spaceEpoch)) return;
  const box = entryBox();
  const rect = box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
  const key = JSON.stringify([spaceEpoch, rect]);
  if (key === lastEntry) return;
  lastEntry = key;
  api.reportWallpaperInputBounds?.({ epoch: spaceEpoch, rect });
}
let lastDialogue = "";
// The input bar outranks the expression (docs/specs/pet-attached-ui.md §4): its
// slot keeps clear of the entry. The reply and tip are not sent: they are laid
// out around the slot instead, so text never feeds back into it. Sent only when
// the entry appears, disappears or changes size or place.
function reportDialogueBounds() {
  if (!Number.isSafeInteger(spaceEpoch)) return;
  const entry = visible && !$("composer").hidden ? entryBox() : null;
  const rects = [entry && { x: entry.x, y: entry.y, width: entry.width, height: entry.height }].filter(Boolean);
  const key = JSON.stringify([spaceEpoch, rects]);
  if (key === lastDialogue) return;
  lastDialogue = key;
  api.reportWallpaperDialogueBounds?.({ epoch: spaceEpoch, rects });
}
if (typeof ResizeObserver === "function") {
  const observer = new ResizeObserver(entries => {
    const changed = entries.some(entry => {
      const size = entry.borderBoxSize?.[0];
      return entry.target === entryNode && size && entryGeometry &&
        (size.inlineSize !== entryGeometry.width || size.blockSize !== entryGeometry.height);
    });
    if (changed) { entryGeometryKey = ""; position(); }
  });
  observer.observe($("composer"), { box: "border-box" });
}
function position() {
  if (!visible || layoutFrame != null) return;
  const ticket = layoutGeneration;
  layoutFrame = requestAnimationFrame(() => { if (ticket !== layoutGeneration || !visible) return; layoutFrame = null; place(); });
}
// The expression's reserved slot in this page's coordinates, from the wallpaper via main.
api.onWallpaperExpressionSlot?.(value => {
  if (!visible || !Number.isSafeInteger(value?.epoch) || value.epoch !== spaceEpoch) return;
  expressionSlot = attached.solid(value.rect) ? value.rect : null;
  position();
});
api.onNestReturnHint?.(hint => {
  const active = visible && Boolean(hint);
  window.petFoodDock?.setNestReturnHint(active ? hint : null);
  if (active === nestReturnActive) return;
  nestReturnActive = active;
  refreshCursor();
});
const view = () => ({ width: innerWidth, height: innerHeight });
const rectOf = ({ left, top, width, height }) => ({ x: left, y: top, width, height });
function sceneBox(bounds) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !config?.size?.width || !config.size.height) return null;
  const box = speech.scenePet(bounds, config, view());
  return attached.solid(rectOf(box)) ? box : null;
}
function placeSurface(node, size, pet, other = null) {
  if (!size || !pet) { delete node.dataset.positioned; return; }
  const avoid = [$("composer").hidden ? null : entryBox(), other];
  const spot = speech.layout({ pet, view: view(), width: size.width, height: size.height, avoid, slot: expressionSlot });
  const up = spot.placement === "above";
  const room = spot.maxHeight - size.chrome;
  const bottom = innerHeight - spot.top - spot.height;
  const key = JSON.stringify([spot.left, spot.top, bottom, spot.width, spot.direction, spot.tail, spot.tailVisible, room]);
  if (node.dataset.surface !== key) {
    node.dataset.surface = key;
    node.style.setProperty("--anchor-left", `${spot.left}px`);
    node.style.setProperty("--anchor-top", up ? "auto" : `${spot.top}px`);
    node.style.setProperty("--anchor-bottom", up ? `${bottom}px` : "auto");
    node.style.setProperty("--anchor-width", `${spot.width}px`);
    node.style.setProperty("--reply-room", `${Math.max(0, room)}px`);
    if (node === $("bubble")) {
      node.style.setProperty("--tail", `${spot.tail}px`);
      node.dataset.direction = spot.direction;
      node.dataset.tail = String(spot.tailVisible);
    }
  }
  if (room > 0) {
    node.dataset.positioned = "";
    const box = rectOf(spot);
    if (node === $("bubble") && spot.tailVisible) {
      if (spot.direction === "up") box.y -= 9;
      box.height += 9;
    }
    return box;
  }
  delete node.dataset.positioned;
}
function measureSurface(node, text, content) {
  delete node.dataset.surface;
  node.style.setProperty("--anchor-width", "");
  node.style.setProperty("--reply-room", "");
  const typed = $("reply").textContent;
  if (content) $("reply").textContent = text;
  const chrome = content ? Math.max(0, node.offsetHeight - content.clientHeight) : 0;
  const size = { width: Math.min(300, node.offsetWidth), chrome,
    height: content ? Math.min(content.scrollHeight, innerHeight * .48) + chrome : node.offsetHeight };
  if (content) $("reply").textContent = typed;
  return size;
}
function placeSpeech() {
  const reply = placeSurface($("bubble"), replySize, anchorPet && { ...anchorPet, facing: replyFacing });
  placeSurface($("tip"), tipSize, anchorPet, reply);
}

function placeDock() {
  const dock = $("quick-actions"), food = window.petFoodDock;
  if (food?.dragging || ((food?.expanded || food?.returningFood || nestReturnActive) && dockBox && !dock.hidden)) return;
  const height = food?.visible ? 104 : 52;
  const margin = { x: Math.min(12, innerWidth / 4), y: Math.min(12, innerHeight / 4) };
  const x = 1 + attached.QUICK_ACTIONS_GAP / quickPet.width, y = .5 + height / (2 * quickPet.height);
  const input = { body: quickPet, view: view(), width: 48, height, margin };
  const preferred = dockSide ?? -1;
  const candidates = [preferred, -preferred].map(facing => attached.at({ ...input, x, y, facing }));
  // The whole vertical stack may be clamped near the taskbar. Side selection
  // depends on horizontal room, so adding a food button does not flip sides.
  const fit = candidates.find(rect => rect.left >= margin.x && rect.left + rect.width <= innerWidth - margin.x);
  const spot = attached.constrain(fit || candidates[0], input.view, margin);
  dockSide = spot.corner.endsWith("right") ? -1 : 1;
  const box = rectOf(spot);
  if (!dock.hidden && dockBox && box.x === dockBox.x && box.y === dockBox.y && box.height === dockBox.height) return;
  dockBox = box;
  dock.style.setProperty("--dock-x", `${box.x}px`);
  dock.style.setProperty("--dock-y", `${box.y}px`);
  dock.dataset.anchored = "";
  const bag = $("food-dock");
  if (bag?.dataset?.backpack !== undefined) bag.dataset.rightOfPet = box.x > quickPet.x ? "yes" : "";
  dock.hidden = false;
  if (food?.visible) food.refreshGeometry({ x: box.x, y: box.y, width: 48, height: 48 });
}
function place() {
  if (!visible) return;
  const body = expressionSlot && sceneBox(pose?.dockBounds);
  const inView = body && attached.overlaps(body, { x: 0, y: 0, ...view() });
  anchorPet = inView ? { ...body, facing: pose.facing === "left" ? -1 : 1, reference: pose.dockReference || { width: 200, height: 250 } } : null;
  const painted = expressionSlot && sceneBox(pose?.bounds);
  hoverBody = painted ? rectOf(painted) : null;
  const stable = expressionSlot && (sceneBox(pose?.quickBounds) || body);
  quickPet = stable && attached.overlaps(stable, { x: 0, y: 0, ...view() }) ? stable : null;
  if (!quickPet || !hoverBody) resetDockHover();
  updateDock();
  placeSpeech();
  writer.setReady(Boolean(anchorPet), { pauseCurrent: true });
  if (anchorPet && pendingTip) showTip(...pendingTip);
  reportEntry();
  refreshCursor();
  reportDialogueBounds();
}
function resetAnchor() {
  pose = anchorPet = hoverBody = quickPet = expressionSlot = dockBox = dockSide = null;
  nestReturnActive = false;
  resetDockHover();
  delete $("quick-actions").dataset.anchored;
  writer.setReady(false);
  updateDock();
  window.petFoodDock?.setNestReturnHint(null);
  window.petFoodDock?.reset();
  placeSpeech();
}
function clearBubble() {
  toolConfirmation?.dismiss();
  for (const value of pendingAutonomy.values()) { tombs.tomb(value.token); if (writer.has(value.token) && writer.current?.key !== value.token) autonomyAck(value, "NOT_SHOWN"); }
  pendingAutonomy.clear(); queuedChoices.clear(); hoverReading = focusReading = false;
  layoutGeneration++; cancelAnimationFrame(layoutFrame); layoutFrame = null; window.PetChatPresentation?.cancelQueued?.(); writer.clear(); concealBubble();
}
function concealBubble() {
  cancelAnimationFrame(speechFrame); speechFrame = null;
  replySize = replyFacing = null; replyExtras?.clear();
  $("bubble").hidden = true; $("reply").style.minWidth = "";
  displayToken = null; position(); refreshCursor();
}
function failure(text) {
  generation++; setSending(false); clearTip();
  bubble(text, {}, { system: true });
}
function bubbleResult(reply) {
  if (!reply.dailyCardHandled) return bubble(reply.text, reply, { system: Boolean(reply.error || reply.source === "timeout") });
  // The independently displayed card sends its narration through chat-reply-display only.
  return false;
}
function bubble(text, reply = {}, { system = false, waiting = false, replace = false } = {}) {
  const scripted = reply.kind === "script" && Boolean(reply.token);
  const raw = String(text || ""), shown = (scripted ? raw : window.PetControlTags.visibleDialogue(raw)).trim();
  const proof = reply.proof || reply.presentation;
  if (!visible || document.hidden || reply.stale || [proof?.roleId, reply.choices?.roleId, reply.packId].some(id => roleId && id && id !== roleId)) return false;
  const card = !reply.error && Boolean(reply.tarotCard || typeof reply.dailyReading?.text === "string"), key = proof?.id || reply.token || reply.choices?.id;
  const started = writer.push({ text: shown, speechLeadMs: reply.speechLeadMs, reply, system,
    displayPlan: proof ? reply.displayPlan : null, onCue: ref => api.playChatPresentationCue?.(proof, ref), waiting, interactive: Boolean(card || (!reply.error && reply.choices?.options?.length)), confirmation: card,
    reducedMotion: scripted || window.matchMedia("(prefers-reduced-motion: reduce)").matches, key, passive: scripted,
    onFinish: scripted ? () => autonomyAck(reply, "FINISHED") : undefined,
    replace: !scripted && (replace || writer.current?.waiting || (!reply.token && !system && writer.current?.reply?.token)) });
  for (const [group, item] of queuedChoices) if (!writer.has(item.key)) queuedChoices.delete(group);
  if (key && reply.choices?.id && writer.has(key)) queuedChoices.set(reply.choices.id, { key, card, invalid: false });
  if (key && writer.has(key)) window.PetChatPresentation?.queue?.(proof, () => visible && writer.has(key));
  return started;
}
function present(value) {
  const node = $("bubble");
  delete node.dataset.positioned;
  node.hidden = false; followText = true; replyFacing = anchorPet.facing;
  $("reply").style.minWidth = "";
  if (hoverReading || focusReading) writer.hold(true);
  node.dataset.system = String(value.system); $("dismiss").hidden = !value.interactive;
  replyExtras?.show(queuedChoices.get(value.reply.choices?.id)?.invalid ? { ...value.reply, choices: null } : value.reply);
  replySize = measureSurface(node, value.text, $("bubble-content"));
  placeSpeech(); refreshCursor();
  const proof = value.reply.proof || value.reply.presentation;
  if (proof) window.PetChatPresentation?.ack(proof, null, null,
    () => visible && writer.current === value, () => Boolean(node.dataset.positioned !== undefined && (!value.displayPlan || writer.planFinalVisible) && window.PetChatPresentation.contentVisible($("bubble-content"), $("reply"), $("reply-extras"))));
  if (value.reply.token) acknowledgeAutonomy(value);
  let previous = "";
  const track = () => {
    if (writer.current !== value || !visible) return; speechFrame = null;
    if (previous !== $("reply").textContent) { previous = $("reply").textContent; if (followText) $("bubble-content").scrollTop = $("bubble-content").scrollHeight; }
    if (writer.typing) speechFrame = requestAnimationFrame(track);
  };
  speechFrame = requestAnimationFrame(track);
}
function autonomyAck(value, status) {
  if (value.kind === "script") { api.acknowledgeScriptSpeech?.({ token: value.token, status }); return; }
  api.autonomyDisplayAck?.({ token: value.token, status, topicId: value.topicId || null, kind: value.kind || null });
}
async function acknowledgeAutonomy(value) {
  const payload = value.reply, token = payload.token; displayToken = token;
  try {
    let painted = await lifecycle.waitTwoAnimationFrames();
    while (painted && visible && writer.current === value && !tombs.isTomb(token) && ($("bubble").dataset.positioned === undefined || !$("reply").textContent && value.text))
      painted = await lifecycle.waitTwoAnimationFrames();
    const shown = painted && visible && !document.hidden && !tombs.isTomb(token) && displayToken === token && writer.current === value && $("bubble").dataset.positioned !== undefined;
    if (!shown) writer.remove(token); tombs.tomb(token); autonomyAck(payload, shown ? "DISPLAYED" : "NOT_SHOWN");
  } finally { pendingAutonomy.delete(token); }
}

function clearTip() {
  clearTimeout(tipTimer);
  $("tip").hidden = true;
  pendingTip = tipSize = null;
}
function timeTip(node) {
  clearTimeout(tipTimer);
  timedTipText = node.textContent;
  node.hidden = !timedTipText;
  tipSize = timedTipText ? measureSurface(node) : null;
  placeSpeech();
  if (timedTipText) tipTimer = setTimeout(clearTip, Math.max(2800, timedTipText.length * 90));
}
function tip(text, key, params) {
  if (!visible) return;
  if (!anchorPet) { pendingTip = [text, key, params]; return; }
  showTip(text, key, params);
}
function showTip(text, key, params) {
  pendingTip = null;
  const node = $("tip");
  if (key) label(node, key, params);
  else {
    node.removeAttribute("data-i18n");
    node.textContent = String(text || "");
  }
  timeTip(node);
}
async function refreshDraftOwner() {
  const request = ++ownerRequest;
  const data = await api.getBootstrap?.();
  if (request === ownerRequest && data?.draftOwner?.roleId === roleId) currentDraftOwner = data.draftOwner;
}
async function send(event) {
  event?.preventDefault(); const draft = $("input").value; const text = draft.trim();
  if (!text || !modelReady || sending) return;
  const draftOwner = owner || currentDraftOwner;
  if (!draftOwner) { tip(null, "chat.role_arriving"); return; }
  const mine = ++generation, epoch = spaceEpoch;
  setSending(true);
  try {
    if (modelEntry && (!await modelEntry.check() || !modelReady || mine !== generation ||
        epoch !== spaceEpoch || (owner || currentDraftOwner) !== draftOwner || $("input").value !== draft)) return;
    api.autonomyActivity?.("input");
    const result = await api.chat(text, draftOwner, epoch);
    if (mine !== generation || result?.stale) return;
    if (result?.needsModel || result?.retryDraft) {
      if (result.needsModel && modelEntry) await modelEntry.refresh();
      else tip(result.fallbackNote);
      return;
    }
    if ($("input").value === draft) { $("input").value = ""; owner = null; }
    if ((result?.text || result?.dailyReading) && !(result.error && result.fallbackTipShown)) bubbleResult(result);
  }
  catch (_) { if (mine === generation) tip(null, "common.sentence", () => ({ text: t("errors.reply.none") })); }
  finally { if (mine === generation) setSending(false); }
}
$("launcher").onclick = () => expanded(); $("collapse").onclick = collapsed;
$("composer").onsubmit = send;
$("open-chat").onclick = async () => {
  const text = $("input").value, voiceOwner = owner, draftOwner = voiceOwner || currentDraftOwner;
  try {
    if (!modelReady || !text.trim()) { await api.openChat(); collapsed(); return; }
    if (!draftOwner) { tip(null, "chat.draft.role_arriving"); return; }
    const result = await api.openChatWithDraft({ text, owner: draftOwner, epoch: spaceEpoch });
    if (!result?.ok) { tip(result?.error, result?.error ? null : "chat.draft.wallpaper_transfer_failed"); return; }
    const liveOwner = owner || currentDraftOwner;
    if ($("input").value === text && liveOwner?.roleId === draftOwner.roleId && liveOwner?.version === draftOwner.version) {
      $("input").value = ""; owner = null;
    }
    collapsed();
  } catch (_) { tip(null, "chat.draft.wallpaper_transfer_failed"); }
};
$("dismiss").onclick = () => {
  if (writer.current?.toolConfirmation) toolConfirmation.dismiss();
  else writer.finish();
  refreshCursor();
};
$("bubble").addEventListener("mouseenter", () => { const content = $("bubble-content"); hoverReading = writer.current?.system || content.scrollHeight > content.clientHeight; if (hoverReading) writer.hold(true); });
$("bubble").addEventListener("mouseleave", () => { hoverReading = false; writer.hold(focusReading); });
$("bubble").addEventListener("focusin", () => { focusReading = true; writer.hold(true); });
$("bubble").addEventListener("focusout", event => { if ($("bubble").contains?.(event.relatedTarget)) return; focusReading = false; writer.hold(hoverReading); });
function setPassthrough(pass) { if (pass !== passthrough) { passthrough = pass; api.setWallpaperPassthrough(pass); } }
function cancelCursor() {
  cursorGeneration++; cancelAnimationFrame(cursorFrame); cursorFrame = null; cursorPoint = null; cursorTarget = null;
}
function inside(box, x, y) {
  return box && x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
}
function applyCursor(leaveExpired = false) {
  const { x, y, outside } = cursorPoint;
  const dock = $("quick-actions"), food = window.petFoodDock;
  const onBody = !outside && inside(hoverBody, x, y);
  const onDock = !outside && !dock.hidden && inside(dockBox, x, y);
  const onFood = !outside && !dock.hidden && food?.hit(x, y);
  const keepOpen = quickPet && $("composer").hidden &&
    (onBody || onDock || onFood || food?.expanded || food?.returningFood || nestReturnActive || (!dock.hidden && food?.dragging));
  if (keepOpen) {
    stopDockLeave();
    // Record hover only when the dock can show at the current cursor position.
    if (!dockHovered && food?.ready !== false) {
      dockHovered = true;
      updateDock();
      reportEntry();
    }
  } else if (dockHovered) {
    if (dock.hidden || leaveExpired) {
      resetDockHover();
      updateDock();
      reportEntry();
    } else if (dockLeaveTimer == null) {
      dockLeaveTimer = setTimeout(() => applyCursor(true), attached.QUICK_ACTIONS_LEAVE_MS);
    }
  }

  if (food?.returningFood) food.moveReturn(outside ? null : cursorPoint);
  const hit = outside ? null : document.elementFromPoint(x, y) ||
    (cursorTarget?.closest('#composer,#quick-actions,#food-dock') ? null : cursorTarget);
  const onFoodControl = !outside && !dock.hidden && (onFood || food?.hit(x, y));
  setPassthrough(!onFoodControl && !food?.dragging && !hit?.closest("#composer,#bubble,#launcher"));
  if (!onFoodControl && onBody && anchorPet) food?.revealDrop();
}
// Controls may move/disappear while the cursor stays still (no new sample IPC).
function refreshCursor() { if (cursorPoint) queueCursor(cursorPoint); }
function queueCursor(point, target = null) {
  if (!visible || pointerBlocked) return;
  cursorPoint = point; cursorTarget = target;
  if (cursorFrame != null) return;
  const ticket = cursorGeneration;
  cursorFrame = requestAnimationFrame(() => {
    if (ticket !== cursorGeneration || !visible) return;
    cursorFrame = null;
    applyCursor();
  });
}
window.addEventListener("food-dock-changed", () => { entryGeometryKey = ""; position(); refreshCursor(); });
api.onWallpaperInputCursor?.(point => {
  if (!point || point.cursorEpoch !== cursorEpoch || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  pointerBlocked = point.blocked === true;
  if (pointerBlocked) {
    cancelCursor();
    resetDockHover();
    // An existing backpack drag finishes through its pointer capture.
    if (!window.petFoodDock?.dragging) {
      updateDock();
      reportEntry();
    }
    setPassthrough(true);
    return;
  }
  queueCursor(point);
});
document.addEventListener("mousemove", event => {
  if (!cursorPoint?.outside) queueCursor({ x: event.clientX, y: event.clientY }, event.target);
});
window.addEventListener("blur", () => {
  cancelCursor(); stopDockLeave(); setPassthrough(true);
});
document.addEventListener("visibilitychange", () => { if (document.hidden) { generation++; setSending(false); clearTip(); clearBubble(); } });
window.addEventListener("beforeunload", () => { visible = false; generation++; clearTip(); clearBubble(); cancelAnimationFrame(layoutFrame); layoutFrame = null; cancelCursor(); resetDockHover(); setPassthrough(true); });
$("bubble-content").addEventListener("wheel", event => { if (event.deltaY < 0) followText = false; }, { passive: true });
$("bubble-content").addEventListener("scroll", () => { followText = $("bubble-content").scrollHeight - $("bubble-content").clientHeight - $("bubble-content").scrollTop < 3; });
let voiceSession = null;
let recording = null;
const voiceHold = window.PetHoldTalk.bind($("mic"), {
  onListen() {
    if (!modelReady) return { ok: false };
    recording = api.voiceStart("hold");
    recording.then(result => {
      if (result?.needsModel) modelEntry?.refresh();
    }).catch(() => tip(null, "errors.voice.start_failed"));
    return recording;
  },
  onSend(start) { const pending = start ?? recording; if (pending === recording) recording = null; Promise.resolve(pending).then(value => value?.ok && api.voiceStop(value.sessionId)).catch(() => tip(null, "errors.voice.recognize_failed")); },
  onTooShort(start) { const pending = start ?? recording; if (pending === recording) recording = null; Promise.resolve(pending).then(value => value?.ok && api.voiceCancel(value.sessionId)).catch(() => {}); tip(null, "voice.hold.prompt"); },
  onCancel() { const pending = recording; recording = null; Promise.resolve(pending).then(value => value?.ok && api.voiceCancel(value.sessionId)).catch(() => {}); },
});
function renderVoiceControls(phase) {
  const listening = phase === "listening";
  $("mic").classList.toggle("listening", listening);
  $("mic").setAttribute("aria-pressed", String(listening));
  label($("mic"), listening ? "voice.hold.recording" : "voice.hold.speak", null, "aria-label");
  label($("input"), phase === "starting" ? "voice.input.opening" :
    listening ? "voice.input.listening" : phase === "transcribing" ? "voice.input.transcribing" : "chat.compose.placeholder", null, "placeholder");
}
function resetVoiceControls() {
  voiceHold?.cancelSession?.(voiceSession);
  voiceSession = null;
  recording = null;
  renderVoiceControls("idle");
}
api.onVoiceState?.(value => {
  if (value.surface !== "wallpaper") return;
  if (value.cancelled || value.limitReached) voiceHold?.cancelSession?.(value.sessionId);
  if (!visible || document.hidden) return;
  if (value.state === "idle" && voiceSession !== null && value.sessionId !== voiceSession) return;
  if (value.state !== "idle") {
    voiceSession = value.sessionId;
    if (modelReady && $("composer").hidden) expanded(false);
  }
  renderVoiceControls(value.state);
  if (value.note) tip(value.note);
});
api.onVoiceTranscript?.(value => {
  if (!visible || !currentDraftOwner || value.owner?.roleId !== currentDraftOwner.roleId || value.owner?.version !== currentDraftOwner.version || value.sessionId !== voiceSession || !value.draft || value.surface !== "wallpaper" || value.sessionId === lastDraft) return;
  lastDraft = value.sessionId; owner = value.owner; $("input").value += `${$("input").value ? " " : ""}${value.text}`;
  if (modelReady) expanded();
});
api.onWallpaperInputOpen?.(() => { if (visible) expanded(); });

api.onWallpaperInputConfig?.(value => {
  config = value; roleId = value.roleId || value.identity?.roleId || null;
  currentDraftOwner = null; refreshDraftOwner().catch(console.error);
  resetAnchor(); $("entry").style.bottom = `${value.bottomInset + 12}px`; position();
});
api.onWallpaperPose?.(value => {
  const identity = value?.identity;
  if (!visible || !value?.bodyReady || !Number.isSafeInteger(identity?.epoch) || identity.epoch !== spaceEpoch ||
      identity.epoch < (config?.identity?.epoch ?? 0) || (roleId && identity.roleId !== roleId)) return;
  pose = value;
  position();
});
api.onWallpaperTip?.(value => tip(value.text));
api.onWallpaperInputReset?.(value => {
  cancelAnimationFrame(layoutFrame); layoutFrame = null;
  entryGeometryKey = "";
  cancelCursor(); cursorEpoch = value.cursorEpoch ?? null; pointerBlocked = false;
  resetVoiceControls();
  lastEntry = ""; visible = value.visible === true; spaceEpoch = value.epoch ?? spaceEpoch; generation++; setSending(false);
  resetAnchor();
  if (visible && value.draftOwner) { currentDraftOwner = value.draftOwner; ownerRequest++; }
  collapsed(); clearTip(); clearBubble(); setPassthrough(true); reportEntry();
  position();
});
api.onAutonomyDisplay?.(value => {
  const token = value?.token;
  if (token && writer.has(token) && !tombs.isTomb(token)) return;
  if (!token || !visible || document.hidden || tombs.isTomb(token)) { if (token) tombs.tomb(token); autonomyAck(value || {}, "NOT_SHOWN"); return; }
  pendingAutonomy.set(token, value); bubble(value.text, value);
  if (!writer.has(token)) { tombs.tomb(token); pendingAutonomy.delete(token); autonomyAck(value, "NOT_SHOWN"); }
});
api.onChatReplyDisplay?.(value => { if (value) bubbleResult(value); });
api.onAutonomyDisplayCancel?.(value => { if (!value?.token) return; tombs.tomb(value.token); pendingAutonomy.delete(value.token); writer.remove(value.token); });
function clearRole(change, chatOnly = false) {
  if (!chatOnly) {
    roleId = typeof change === "string" ? change : change?.packId || null;
    resetAnchor();
  }
  clearTip(); resetVoiceControls(); generation++; owner = null;
  if (change?.preserveDraft !== true) $("input").value = "";
  setSending(false); collapsed(); clearBubble();
}
function refreshRole(change, chatOnly) {
  currentDraftOwner = null;
  clearRole(change, chatOnly);
  refreshDraftOwner().catch(console.error);
}
api.onPackChanged?.(change => refreshRole(change, false));
api.onChatCleared?.(() => refreshRole(undefined, true));
api.onChatSessionRenewed?.(draft => {
  if (draft?.roleId !== roleId) return;
  owner = null;
  currentDraftOwner = draft;
  ownerRequest++;
});
window.addEventListener("resize", () => {
  if (writer.current && replySize) replySize = measureSurface($("bubble"), writer.current.text, $("bubble-content"));
  if (tipSize) tipSize = measureSurface($("tip"));
  position();
});
collapsed();
bindDom(() => {
  modelEntry?.repaint?.();
  const node = $("tip");
  if (!node.hidden && node.textContent !== timedTipText) timeTip(node);
  position();
});
window.PetComposeControls?.watch($("launcher"), $("mic"), ready => {
  modelReady = ready;
  setSending(sending);
  if (ready && focusOnReady && visible && !$("composer").hidden) $("input").focus();
  focusOnReady = false;
  entryGeometryKey = "";
  position();
});

})();
