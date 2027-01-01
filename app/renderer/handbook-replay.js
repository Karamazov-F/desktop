// Read-only miniature stage. It consumes receipts, never scripts, a live
// player, the pet body or a source of randomness.
(function () {
  "use strict";
  const t = key => PetI18n.t(key);
  const moving = step => step.op === "walk" || step.op === "roam";
  function state(pack, step) {
    if (!moving(step)) return step.performance || step.posture;
    if (step.dir === "still") return null;
    const surface = step.space === "wallpaper" ? pack?.wallpaper : pack;
    return PetLocomotion.gaitFor(step.run ? "run" : "walk", name => surface?.states?.[name]?.frames?.length);
  }

  // Reserve room for every leg of a run, even across dialogue and pauses.
  // Horizontal and vertical movement share a stage but not their bounds.
  function runs(steps) {
    const lengths = new Map();
    let horizontal, vertical;
    for (const step of steps.toReversed()) {
      if (step.toPerch || step.toSpace) horizontal = vertical = undefined;
      if (!moving(step) || step.dir === "still") continue;
      const dir = step.dir || step.to;
      const alongY = dir === "up" || dir === "down";
      const next = alongY ? vertical : horizontal;
      lengths.set(step, next && (next.dir || next.to) === dir ? 1 + lengths.get(next) : 1);
      if (alongY) vertical = step;
      else horizontal = step;
    }
    return lengths;
  }

  function destination(step, x, y, remaining) {
    if (step.toPerch === "window") return [0, -14];
    if (step.toPerch || step.toSpace) return [0, 0];
    if (!moving(step) || step.dir === "still") return [x, y];
    const target = step.dir || step.to;
    if (target === "up" || target === "down") {
      const edge = target === "up" ? -14 : 14;
      return [x, y + (edge - y) / remaining];
    }
    // The miniature stage starts at its centre. A destination at 65% can
    // still mean a left turn if the real pet started farther to the right.
    const ratio = Number.isFinite(step.toRatio) ? Math.min(1, Math.max(0, step.toRatio)) : null;
    const end = ratio === null ? null : (ratio - 0.5) * 88;
    if (target === "left" || target === "right") {
      const sign = target === "left" ? -1 : 1;
      const room = (44 - sign * x) / remaining;
      const distance = end === null ? 0 : sign * (end - x);
      return [x + sign * (distance > 0 ? Math.min(distance, room) : room), y];
    }
    return [end ?? (target === "center" ? 0 : x), y];
  }

  // A wait can contain a line borrowed during a pickup. Its receipt ends
  // on release, with no separate pickup timestamp. Show the outcome only
  // after the recorded wait, without repeating that wait or asking for input.
  function* scenes(steps) {
    for (const batch of Object.values(Object.groupBy(steps, step => step.batch))) {
      yield { batch };
      const pickup = batch.find(step => step.interaction === "grab");
      if (pickup) yield { batch: [{ ...pickup, durationMs: 0, onWindow: false, space: "desktop" }], pickup: true };
    }
  }

  // Only the list needs a label for a silent entry.
  function caption(pack, step) {
    if (step.text) return step.text;
    if (step.interaction === "grab") return PetI18n.t("menu.action.grab");
    if (step.interaction === "chat") return PetI18n.t("workspace.chat");
    if (step.interaction === "poke") return t("independent.book.poke");
    if (step.interaction === "pet") return t("independent.book.pet");
    if (step.interaction === "timeout") return t("independent.book.timeout");
    if (step.toPerch === "window") return t("independent.book.window");
    if (step.toPerch === "ground") return t("independent.book.ground");
    if (step.direction === "left") return t("independent.book.left");
    if (step.direction === "right") return t("independent.book.right");
    if (step.direction === "cursor") return t("independent.book.cursor");
    if (step.posture === "lie") return t("independent.book.lie");
    if (step.posture === "stand") return t("independent.book.stand");
    const clip = state(pack, step);
    if (clip === "walk") {
      if (step.dir === "left") return PetI18n.t("capability.move.left");
      if (step.dir === "right") return PetI18n.t("capability.move.right");
      if (step.dir === "up") return PetI18n.t("capability.move.up");
      if (step.dir === "down") return PetI18n.t("capability.move.down");
    }
    if (clip) return PetCapabilityCatalog.actionLabel(pack, clip, { surface: step.space });
    const expression = window.PetExpressions.get(step.expression);
    return expression ? PetI18n.t(expression.nameKey) : "";
  }

  function open({ id, pack, loadFrameImage, first }) {
    const dialog = document.createElement("dialog");
    dialog.className = "journal-replay";
    dialog.setAttribute("aria-label", t("independent.book.daily"));
    const scene = document.createElement("div");
    scene.className = "journal-scene";
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 480;
    const bubble = document.createElement("div");
    bubble.className = "journal-speech";
    bubble.setAttribute("role", "status");
    scene.append(canvas, bubble);
    const log = document.createElement("div");
    log.className = "journal-log";
    log.setAttribute("role", "log");
    const close = document.createElement("button"), again = document.createElement("button");
    close.type = again.type = "button";
    close.textContent = PetI18n.t("common.close");
    again.textContent = t("independent.book.again");
    const header = document.createElement("header");
    header.append(first, close);
    dialog.append(header, scene, log, again);
    document.body.append(dialog);
    let session, expression, expiry;
    function clearExpression() {
      clearTimeout(expiry);
      expression?.activate(false);
      expression?.row.remove();
      expression = null;
    }
    function stop() {
      session?.abort();
      clearExpression();
      canvas.width = canvas.height = 0;
      if (dialog.open) dialog.close();
      dialog.remove();
    }
    close.addEventListener("click", stop);
    dialog.addEventListener("close", stop);
    dialog.addEventListener("keydown", event => {
      if (event.key === "Escape") event.stopPropagation();
    });
    dialog.showModal();

    async function play() {
      session?.abort();
      session = new AbortController();
      const { signal } = session;
      clearExpression();
      again.disabled = true;
      log.replaceChildren();
      bubble.textContent = "";
      // A long replay draws hundreds of one-use images. Raster just this
      // 480px surface locally so the compositor receives one changing layer.
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, 480, 480);
      canvas.style.transform = "";
      let x = 0, y = 0, flip = 1, resting = "idle";
      try {
        const replay = await window.petApi.getHandbookReplay(id);
        if (signal.aborted) return;
        if (replay?.id !== id || !replay.steps?.length || !pack) throw Error("Missing replay");
        const lengths = runs(replay.steps);
        if (replay.steps[0].onWindow) y = -14;
        let loaded, frames;
        for (const { batch, pickup } of scenes(replay.steps)) {
          const step = batch.find(s => state(pack, s) || s.op === "perch") || batch[0];
          const onWindow = step.onWindow && step.toPerch !== "ground";
          const surface = step.space === "wallpaper" ? pack.wallpaper : pack;
          const action = state(pack, step);
          const clip = (pickup || replay.event === "grabbed") && pack.grab ? pack.grab :
            step.toPerch === "window" ? pack.windowPerch?.jump :
            onWindow && !action && resting === "idle" ? pack.windowPerch?.perch : surface?.states[action || resting];
          if (!clip?.frames?.length) throw Error("Missing frames");
          const timing = PetAnimationTransitions.clipTiming(clip);
          const clock = { count: clip.frames.length, intervalMs: timing.frameIntervalMs, loop: clip.loop, pingpong: clip.pingpong };
          // Receipts include completed waits and parallel members' individual
          // lengths. Only the synthetic pickup outcome has no separate clock.
          const duration = pickup ? Math.max(500, timing.durationMs) : Math.max(...batch.map(s => s.durationMs));
          const motionMs = pickup ? duration : step.durationMs;
          // The clock cannot reach frames past this batch's end, even on a loop.
          const endMs = action ? motionMs : duration;
          const needed = Math.min(clock.count, 1 + Math.floor(endMs / clock.intervalMs));
          // Adjacent pauses, turns and expressions share one resting clip.
          if (clip !== loaded) {
            loaded = clip;
            frames = [];
          }
          while (frames.length < needed) {
            const chunk = clip.frames.slice(frames.length, Math.min(needed, frames.length + 4));
            frames.push(...await Promise.all(chunk.map(loadFrameImage)));
            if (signal.aborted) return;
          }
          scene.dataset.space = step.space;
          scene.dataset.perched = String(onWindow || step.toPerch === "window");
          const speech = batch.find(item => item.op === "say" || pickup);
          bubble.textContent = speech?.text || "";
          bubble.scrollTop = 0;
          const notes = batch.filter(item => item.text && item.op !== "say" && !item.interaction)
            .sort((a, b) => a.durationMs - b.durationMs);
          for (const item of batch) {
            if (item.expression) {
              clearExpression();
              expression = window.PetExpressionView.chatSprite(item.expression);
              if (expression) {
                scene.append(expression.row);
                expression.activate(true);
                expiry = setTimeout(clearExpression, 3000);
              }
            }
            if (item.direction === "left" || item.dir === "left") flip = -1;
            if (item.direction === "right" || item.dir === "right") flip = 1;
          }
          if (step.posture) resting = step.posture;
          else if (action || step.toPerch) resting = "idle";
          const [end, bottom] = destination(step, x, y, lengths.get(step));
          if (moving(step) && end !== x) flip = Math.sign(end - x);
          canvas.style.transform = "translate(" + x + "%," + y + "%)";
          await new Promise(resolve => {
            const started = performance.now();
            let next, last;
            function cancel() { cancelAnimationFrame(next); resolve(); }
            signal.addEventListener("abort", cancel, { once: true });
            function frame(now) {
              const elapsed = Math.max(0, now - started);
              const index = PetClipClock.frameIndex(clock, Math.min(elapsed, endMs));
              if (speech && !pickup && elapsed >= speech.durationMs && bubble.textContent) bubble.textContent = "";
              // The player emits narration on successful completion, even
              // when a sibling in the same batch keeps playing.
              while (notes.length && elapsed >= notes[0].durationMs) {
                const line = document.createElement("p");
                line.className = "note";
                line.textContent = notes.shift().text;
                log.replaceChildren(line);
                log.scrollTop = 0;
              }
              if (last !== index) {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.clearRect(0, 0, 480, 480);
                ctx.setTransform(flip, 0, 0, 1, flip < 0 ? 480 : 0, 0);
                ctx.drawImage(frames[index], 0, 0, 480, 480);
                last = index;
              }
              if (end !== x || bottom !== y) {
                const ratio = motionMs ? Math.min(1, elapsed / motionMs) : 1;
                canvas.style.transform = "translate(" + (x + (end - x) * ratio) + "%," + (y + (bottom - y) * ratio) + "%)";
              }
              if (elapsed < duration) next = requestAnimationFrame(frame);
              else { signal.removeEventListener("abort", cancel); resolve(); }
            }
            next = requestAnimationFrame(frame);
          });
          if (signal.aborted) return;
          x = end;
          y = bottom;
        }
      } catch {
        if (!signal.aborted) log.textContent = t("independent.book.failed");
      } finally {
        if (!signal.aborted) again.disabled = false;
      }
    }
    again.addEventListener("click", play);
    play();
    return stop;
  }
  window.PetJournalReplay = { open, caption };
})();
