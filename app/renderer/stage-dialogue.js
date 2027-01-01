(function () {
  "use strict";
  const { t, tOr, bindDom } = window.PetI18n;
  const api = window.petApi, host = document.getElementById("stage-dialogue"), text = document.getElementById("stage-dialogue-text");
  const echo = document.getElementById("stage-echo"), content = document.getElementById("stage-dialogue-content");
  // User echo stays separate from the reply queue and thinking expressions.
  let turn = null, pendingChoice = null;      // the chat turn whose line is up
  // A queued reply can restore its echo even after the turn has ended.
  let turnEcho = null;
  // Initial stage layout can be cleared before the first-run notice is dismissed
  // and before the autonomy handler exists. Only release a flag we actually set.
  let replyBusy = false;
  function setReplyBusy(on) {
    if (replyBusy === on) return;
    replyBusy = on;
    api.autonomySetBusy?.("stage-reply-display", on);
  }
  let inputBox = null, editorBox = null;
  const speech = window.PetSpeechBubble;
  let replyBounds = null, echoBounds = null, sizes = null, facingLock = null;
  let replyAnchorWidth = null, echoAnchorWidth = null;
  // Text surfaces the expression must not cover (docs/specs/pet-attached-ui.md):
  // the input bar, then the reply and echo. Rectangles come from this module's
  // own layout, never from measuring the DOM, so the entry animation's scale
  // cannot shrink them and the expression's frame path forces no layout.
  window.getStageDialogueBounds = () => {
    if (!dirty && !(host.hidden && echo.hidden)) sync();
    const bounds = [];
    if (!host.hidden && replyBounds) bounds.push(replyBounds);
    if (!echo.hidden && echoBounds) bounds.push(echoBounds);
    if (inputBox) bounds.push(inputBox);
    return bounds;
  };
  let revision = 0, follow = 0, lastLayout = "", renew = null, dirty = true, followText = true, lastText = "", changedRole;
  const queuedChoices = new Map(), pendingAutonomy = new Map();
  let hoverReading = false, focusReading = false;
  let visible = document.visibilityState !== "hidden", rolePresent = true, spaceEpoch = -1;
  let allowed = visible;
  const writer = speech.create({ element: text, ready: false, onStart: present, onEnd: conceal });
  window.setStageDialogueReady = ready => writer.setReady(ready);
  let grabId = null;
  window.setStageDialogueGrab = id => {
    grabId = id;
    // Pointer-up precedes the tree's landing event. Never leave this
    // particular speech visible or queued until the body becomes ready.
    if (writer.current?.reply?.grabId != null) writer.finish(!pendingAutonomy.has(writer.current.key));
  };
  const role = () => changedRole === undefined ? currentActor()?.packId : changedRole;
  let turnIdentity = null;
  const retiredTurns = new Set();
  const turnKey = message => JSON.stringify([message.roleId || role(), message.version, message.turn]);
  function retireTurn() {
    if (turnIdentity !== null) retiredTurns.add(turnIdentity);
    if (retiredTurns.size > 64) retiredTurns.delete(retiredTurns.values().next().value);
    turnIdentity = null;
  }
  const extras = window.PetReplyExtras.create({ container: document.getElementById("stage-dialogue-extras"), onChange: invalidateLayout,
    answerLocalChoice: api.answerChoice,
    onLocalNotice: key => { writer.finish(); show({ text: t(key) }, { system: true, standalone: true }); },
    onDismiss: () => writer.finish(),
    onNeedsModel: () => api.setComposeOpen?.({ compose: true }),
    onAnswer: async (option, group) => {
      if (!extras.active) writer.finish();
      const mine = ++revision;
      const request = pendingChoice = { groupId: group.id, revision: mine, turn: null };
      try {
        const result = await api.answerChoice({ groupId: group.id, optionId: option.id });
        if (mine === revision && result?.needsModel) { api.setComposeOpen?.({ compose: true }); return result; }
        if (mine === revision && writer.current?.reply?.choices?.id === group.id) writer.finish();
        if (mine === revision && result?.reason === "stale-choices") {
          show({ text: tOr("chat.reply.expired", undefined, "Those replies expired. You can still type what you’d like to say.") }, { system: true }); return;
        }
        if (mine === revision && !result?.stale && !result?.dailyCardHandled && !(result?.error && result.fallbackTipShown)) show(result, { system: Boolean(result?.error || result?.source === "timeout") });
      } catch (_) {
        if (mine !== revision) return;
        if (writer.current?.reply?.choices?.id === group.id) writer.finish();
        show({ text: tOr("chat.reply.choice_failed", undefined, "Couldn’t get a reply. Check your model connection and try again.") }, { system: true });
      }
      finally { if (pendingChoice === request) pendingChoice = null; }
    },
  });
  const currentActor = () => typeof actor !== "undefined" ? actor : null;
  const toolConfirmation = window.PetReplyExtras.createToolConfirmation?.({ container: document.getElementById("stage-tool-confirmation"),
    onAnswer: (id, approved) => { writer.remove(id); return api.answerChatToolConfirmation(id, approved); } });
  const currentLayout = () => typeof layout !== "undefined" ? layout : null;
  // The expression's reserved slot (docs/specs/pet-attached-ui.md §4) is
  // placed first, from the stable head anchor and clear of the input bar; the
  // reply and echo are then laid out around it. It exists whether or not an
  // expression is up, so an expression coming or going never moves the text.
  const slotTracker = window.PetExpressionSlot.tracker();
  function expressionSlot() {
    const head = window.getStageExpressionHead?.() ?? window.PetExpressionSlot.stageHead(currentActor(), currentLayout());
    return slotTracker.update({ head, view: { width: innerWidth, height: innerHeight }, keepOut: editorBox ? [editorBox] : [] });
  }
  window.getStageExpressionSlot = expressionSlot;
  function hold(on) {
    clearInterval(renew); renew = null; api.stageDialogueHold?.(on);
    if (on) renew = setInterval(() => api.stageDialogueHold?.(true), 400);
  }
  function hide() {
    grabId = null;
    toolConfirmation?.dismiss();
    retireTurn(); turn = pendingChoice = null; revision++; hoverReading = focusReading = false;
    for (const payload of pendingAutonomy.values()) { tombs.tomb(payload.token); if (writer.has(payload.token) && writer.current?.key !== payload.token) sendAutonomyAck(payload, "NOT_SHOWN"); }
    pendingAutonomy.clear(); queuedChoices.clear(); writer.clear(); window.PetChatPresentation?.cancelQueued?.(); conceal();
  }
  function conceal() {
    if (follow) cancelAnimationFrame(follow); follow = 0;
    host.hidden = true; extras.clear(); hold(false); text.style.minWidth = "";
    delete host.dataset.phase;
    if (turn === null && !writer.pendingCount) {
      turnEcho = null;
      paintEcho(false);
      setReplyBusy(false);
    } else if (turn !== null) paintEcho(true);
    if (echo.hidden) facingLock = null;
    dirty = true;
    if (!echo.hidden && !follow) track();
  }
  // The stable envelope, never the current frame's mask box: animation frames
  // must not move the bubbles. Facing is fixed for as long as a bubble is up.
  function petRect() {
    const box = currentLayout(), body = currentActor();
    if (!box) return null;
    const facing = body?.place?.facing === "left" ? -1 : 1;
    if (facingLock === null && !(host.hidden && echo.hidden)) facingLock = facing;
    const pet = speech.contour(box, body?.outline, body?.foot, facingLock ?? facing);
    if (box.reference) {
      return { ...pet, reference: { width: pet.width * box.reference.width / box.width, height: pet.height * box.reference.height / box.height } };
    }
    return pet;
  }
  function invalidateLayout() { dirty = true; if (!follow && !host.hidden) follow = requestAnimationFrame(track); }
  /** Measure all scrollable content; border/padding chrome is measured, not assumed. */
  function position(pet = petRect()) {
    if (!pet || (host.hidden && echo.hidden)) { dirty = false; return; }
    // Sizes are measured only when content changed; following the pet reuses them.
    if (dirty || !sizes || sizes.replyShown !== !host.hidden || sizes.echoShown !== !echo.hidden) {
      const chrome = Math.max(0, host.offsetHeight - content.clientHeight);
      sizes = { chrome, replyShown: !host.hidden, echoShown: !echo.hidden,
        reply: host.hidden ? null : { width: host.offsetWidth, anchorWidth: replyAnchorWidth ??= host.offsetWidth, height: content.scrollHeight + chrome },
        echo: echo.hidden ? null : { width: echo.offsetWidth, anchorWidth: echoAnchorWidth ??= echo.offsetWidth,
          height: Math.max(echo.offsetHeight, echo.scrollHeight + Math.max(0, echo.offsetHeight - echo.clientHeight)) } };
    }
    dirty = false;
    const { chrome } = sizes;
    const spots = window.StageBubbleStack.stack({ pet, view: { width: innerWidth, height: innerHeight },
      reply: sizes.reply, echo: sizes.echo, avoid: inputBox, slot: expressionSlot()?.rect || null });
    for (const [node, spot] of [[host, spots.reply], [echo, spots.echo]]) if (spot) {
      node.style.left = `${spot.left}px`; node.style.top = `${spot.top}px`;
    }
    if (spots.reply) {
      host.style.setProperty("--tail", `${spots.reply.tail}px`);
      host.style.setProperty("--content-height", `${Math.max(1, spots.reply.maxHeight - chrome)}px`);
      host.dataset.direction = spots.reply.direction; host.dataset.tail = String(spots.reply.tailVisible);
    }
    if (spots.echo) echo.style.maxHeight = `${spots.echo.height}px`;
    const r = spots.reply, e = spots.echo, tail = r?.tailVisible ? 9 : 0;
    replyBounds = r && { left: r.left, top: r.top - (r.direction === "up" ? tail : 0), width: r.width, height: r.height + tail };
    echoBounds = e && { left: e.left, top: e.top, width: e.width, height: e.height };
  }
  function sync() {
    const pet = petRect(), key = JSON.stringify([pet, expressionSlot()?.rect]);
    if (dirty || key !== lastLayout) { lastLayout = key; position(pet); }
  }
  function track() {
    follow = 0; if (host.hidden && echo.hidden) return;
    if (lastText !== text.textContent) { lastText = text.textContent; dirty = true; if (followText) content.scrollTop = content.scrollHeight; }
    sync();
    follow = requestAnimationFrame(track);
  }
  function scheduleHide() {
    if (writer.current?.reply?.choices && !writer.current.confirmation && !extras.active) writer.releaseOptions();
  }
  /** Shows a line; true when it is on screen. An autonomous line does not hold autonomy busy: it is autonomy's own. */
  function show(reply, { autonomous = false, system = false, standalone = false } = {}) {
    const scripted = autonomous && reply?.kind === "script";
    const raw = String(reply?.text || ""), line = (scripted ? raw : window.PetControlTags.visibleDialogue(raw)).trim();
    const proof = reply?.proof || reply?.presentation;
    const role = changedRole === undefined ? currentActor()?.packId : changedRole;
    if (!reply || reply.stale || !allowed || document.visibilityState === "hidden" ||
        [proof?.roleId, reply.choices?.roleId, reply.packId].some(id => id && id !== role)) return false;
    const card = !reply.error && Boolean(reply.tarotCard || typeof reply.dailyReading?.text === "string");
    const key = proof?.id || reply.token || reply.choices?.id;
    const inHand = scripted && reply.grabId !== undefined;
    if (inHand && (!grabId || grabId !== reply.grabId || turn !== null || pendingChoice)) return false;
    const started = writer.push({ text: line, speechLeadMs: reply.speechLeadMs, reply, autonomous,
      immediate: inHand,
      displayPlan: proof ? reply.displayPlan : null, onCue: ref => api.playChatPresentationCue?.(proof, ref), system, standalone, waiting: reply.waiting,
      turnEcho: !standalone && !autonomous && turn !== null ? turnEcho : null,
      interactive: Boolean(card || (!reply.error && reply.choices?.options?.length)), confirmation: card,
      reducedMotion: scripted || window.matchMedia("(prefers-reduced-motion: reduce)").matches, key, passive: scripted,
      onFinish: scripted ? () => sendAutonomyAck(reply, "FINISHED") : undefined,
      replace: !scripted && (writer.current?.waiting || host.dataset.phase === "waiting" || (!autonomous && !system && writer.current?.autonomous)) });
    for (const [group, item] of queuedChoices) if (!writer.has(item.key)) queuedChoices.delete(group);
    if (key && reply.choices?.id && writer.has(key)) queuedChoices.set(reply.choices.id, { key, card, invalid: false });
    if (key && writer.has(key)) window.PetChatPresentation?.queue?.(proof, () => allowed && writer.has(key));
    return started;
  }

  function present(value) {
    const { reply, autonomous, system, standalone } = value;
    if (autonomous || standalone || (system && !value.turnEcho && turn === null)) paintEcho(false);
    else if (turn !== null || (turnEcho && value.turnEcho === turnEcho)) paintEcho(true);
    replyAnchorWidth = null;
    host.hidden = false; followText = true; lastText = ""; if (hoverReading || focusReading) writer.hold(true);
    delete host.dataset.autonomyToken;
    host.dataset.phase = "reply";
    host.dataset.system = String(system);
    document.getElementById("stage-dialogue-close").hidden = !value.interactive;
    if (!autonomous) setReplyBusy(true);
    speech.reserveWidth(text, value.text); dirty = true;
    extras.show(queuedChoices.get(reply.choices?.id)?.invalid ? { ...reply, choices: null } : reply);
    position(); if (!follow) track();
    window.PetChatPresentation?.ack(reply.proof || reply.presentation, null, null, () => !host.hidden && writer.current === value,
      () => (!value.displayPlan || writer.planFinalVisible) && window.PetChatPresentation.contentVisible(content, text, document.getElementById("stage-dialogue-extras")));
    if (autonomous) acknowledgeAutonomy(value);
  }

  function paintEcho(show) {
    echo.textContent = show ? turnEcho?.text || "" : "";
    echo.hidden = !echo.textContent;
  }

  function startTurn(message) {
    if (!allowed || document.hidden || !message || typeof message.text !== "string" || !message.text.trim() || message.turn == null) return;
    const identity = turnKey(message);
    if (message.roleId && message.roleId !== role() || retiredTurns.has(identity)) return;
    window.setStageDialogueGrab(null);
    if (turnIdentity !== identity) {
      retireTurn();
      turnIdentity = identity;
      turnEcho = { text: message.text };
    } else {
      turnEcho.text = message.text;
    }
    if (pendingChoice && writer.current?.reply?.choices?.id === pendingChoice.groupId) writer.finish();
    setReplyBusy(true);
    const own = pendingChoice?.revision === revision && message.choiceId === pendingChoice.groupId &&
      (pendingChoice.turn === null || pendingChoice.turn === message.turn);
    if (own) pendingChoice.turn = message.turn;
    else revision++; // Only an independently owned turn revokes the current choice Promise.
    turn = message.turn;
    paintEcho(true);
    echoAnchorWidth = null;
    dirty = true; position(); if (!follow) track();
  }
  function endTurn(message) {
    if (!message || message.turn !== turn || turnKey(message) !== turnIdentity) return;
    retireTurn();
    turn = null;
    if (!writer.current && !writer.pendingCount) {
      turnEcho = null; paintEcho(false); setReplyBusy(false);
    }
    if (host.hidden && echo.hidden) facingLock = null;
  }
  api.onStageChatTurn?.(message => {
    if (message?.phase === "start") startTurn(message);
    else if (message?.phase === "end") endTurn(message);
  });
  api.onChatToolConfirmation?.(message => {
    if (typeof message?.id !== "string") return;
    if (!message.tool) { toolConfirmation?.update(message); writer.remove(message.id); return; }
    if (!allowed || document.hidden || !toolConfirmation?.update(message)) return;
    writer.push({ text: "", key: message.id, reply: {}, interactive: true, confirmation: true, toolConfirmation: true, replace: true });
  });
  api.onStageComposeBox?.(rect => {
    const ok = rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite);
    inputBox = ok ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
    editorBox = rect?.expanded ? inputBox : null;
    invalidateLayout();
  });

  // Autonomous lines (A4b3b display protocol, as the pet window does it): a
  // line is acknowledged DISPLAYED only after it painted over two frames and
  // is still the one on screen; a cancelled or consumed token never shows again.
  const lifecycle = window.AutonomyDisplayLifecycle;
  const tombs = lifecycle.createAutonomyTombStore(lifecycle.DEFAULT_TOMB_TTL_MS);
  let autonomyToken = null;
  const ownsBody = token => !host.hidden && host.dataset.autonomyToken === String(token);
  function hideForToken(token) { writer.remove(token); }
  function sendAutonomyAck(payload, status) {
    if (payload?.kind === "script") { api.acknowledgeScriptSpeech?.({ token: payload.token, status }); return; }
    try { api.autonomyDisplayAck?.({ token: payload?.token, status, topicId: payload?.topicId || null, kind: payload?.kind || null }); } catch (_) {}
  }
  function acknowledgeAutonomy(value) {
    const payload = value.reply, token = payload.token, body = Boolean(value.text);
    autonomyToken = token; if (body) host.dataset.autonomyToken = String(token);
    void (async () => {
      const ack = status => sendAutonomyAck(payload, status);
      try {
        let painted = await lifecycle.waitTwoAnimationFrames();
        while (painted && body && writer.current === value && !tombs.isTomb(token) && document.visibilityState !== "hidden" && !text.textContent)
          painted = await lifecycle.waitTwoAnimationFrames();
        if (!lifecycle.shouldAckDisplayed({ painted, visibilityState: document.visibilityState, isTomb: tombs.isTomb(token),
          currentToken: autonomyToken, expectedToken: token, requireBody: body, bodyOwned: ownsBody(token) && writer.current === value })) {
          hideForToken(token); tombs.tomb(token); ack("NOT_SHOWN"); return;
        }
        tombs.tomb(token); ack("DISPLAYED");
      } catch (_) { tombs.tomb(token); ack("NOT_SHOWN"); }
      finally { pendingAutonomy.delete(token); if (autonomyToken === token) autonomyToken = null; }
    })();
  }
  api.onAutonomyDisplayCancel?.(payload => {
    const token = payload?.token; if (!token) return;
    tombs.tomb(token); pendingAutonomy.delete(token); if (autonomyToken === token) autonomyToken = null; hideForToken(token);
  });
  api.onAutonomyDisplay?.(payload => {
    const token = payload?.token, line = String(payload?.text || "");
    if (token && writer.has(token) && !tombs.isTomb(token)) return; // Queued is not NOT_SHOWN. Main's 8s cancellation still applies.
    if (!token || tombs.isTomb(token) || !allowed || document.visibilityState === "hidden") {
      if (token) tombs.tomb(token);
      sendAutonomyAck(payload, "NOT_SHOWN"); return;
    }
    pendingAutonomy.set(token, payload);
    if (!line) { acknowledgeAutonomy({ reply: payload, text: "" }); return; }
    show(payload, { autonomous: true });
    if (!writer.has(token)) { tombs.tomb(token); pendingAutonomy.delete(token); sendAutonomyAck(payload, "NOT_SHOWN"); }
  });
  // Short notices from main (a settings problem, a voice hint): shown as a line, not a floating label.
  api.onFloatText?.(text => show({ text }, { system: true, standalone: true }));
  host.addEventListener("mouseenter", () => { hoverReading = host.dataset.system === "true" || content.scrollHeight > content.clientHeight; if (hoverReading) writer.hold(true); hold(true); });
  host.addEventListener("mouseleave", () => { hoverReading = false; writer.hold(focusReading); hold(false); });
  host.addEventListener("focusin", () => { focusReading = true; writer.hold(true); });
  host.addEventListener("focusout", event => { if (host.contains?.(event.relatedTarget)) return; focusReading = false; writer.hold(hoverReading); });
  host.addEventListener("pointerdown", event => event.stopPropagation());
  document.getElementById("stage-dialogue-close").addEventListener("click", () => {
    if (writer.current?.toolConfirmation) toolConfirmation.dismiss();
    else writer.finish();
  });
  content.addEventListener("wheel", event => { if (event.deltaY < 0) followText = false; }, { passive: true });
  content.addEventListener("scroll", () => { followText = content.scrollHeight - content.clientHeight - content.scrollTop < 3; });
  if (typeof ResizeObserver === "function") new ResizeObserver(invalidateLayout).observe(host);
  api.onChatReplyDisplay?.(show); api.onLlmFailure?.(value => show({ text: value.text }, { system: true }));
  api.onReplyChoicesInvalidated?.(value => {
    for (const [group, item] of queuedChoices) if (!value?.id || value.all || value.id === group) {
      if (item.card) item.invalid = true;
      else { if (writer.current?.key !== item.key) writer.remove(item.key); queuedChoices.delete(group); }
    }
    extras.invalidate(value); scheduleHide();
  });
  api.onPackChanged?.(id => { changedRole = typeof id === "string" ? id : null; hide(); }); api.onChatCleared?.(hide);
  function syncVisibility() {
    allowed = visible && rolePresent;
    if (!allowed) { writer.setReady(false); hide(); }
  }
  api.onStageVisibility?.(on => { visible = Boolean(on); syncVisibility(); });
  api.onPetSpaceChanged?.(next => {
    if (!Number.isSafeInteger(next?.epoch) || next.epoch < spaceEpoch || typeof next.presence !== "boolean") return;
    spaceEpoch = next.epoch; rolePresent = next.presence;
    syncVisibility();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) hide(); });
  window.addEventListener("beforeunload", () => { allowed = false; hide(); });
  bindDom(invalidateLayout);
})();
