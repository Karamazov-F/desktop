(function () {
  "use strict";
  const { palette, get } = window.PetExpressions;
  const motionOff = window.matchMedia("(prefers-reduced-motion: reduce)");
  const frameCache = new Map();
  function images(item) {
    if (!frameCache.has(item.id)) {
      frameCache.set(item.id, item.frames.map(frame => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 16;
        const ctx = canvas.getContext("2d");
        for (let i = 0; i < frame.length; i++) {
          const color = palette[frame[i]];
          if (!color) continue;
          ctx.fillStyle = color;
          ctx.fillRect(i % 16, Math.floor(i / 16), 1, 1);
        }
        return canvas;
      }));
    }
    return frameCache.get(item.id);
  }

  function sprite() {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    canvas.setAttribute("role", "img");
    const ctx = canvas.getContext("2d");
    let timer, current, index = 0;
    function paint() {
      ctx.clearRect(0, 0, 16, 16);
      ctx.drawImage(images(current)[index], 0, 0);
    }
    function stop() {
      clearTimeout(timer);
      timer = null;
    }
    function tick() {
      if (!canvas.isConnected || motionOff.matches || !current) { stop(); return; }
      index = (index + 1) % current.frames.length;
      paint();
      timer = setTimeout(tick, 220);
    }
    return {
      canvas,
      show(item, animated) {
        stop();
        current = item;
        index = 0;
        if (window.PetI18n) window.PetI18n.label(canvas, item.nameKey, undefined, "aria-label");
        else canvas.setAttribute("aria-label", item.name);
        paint();
        if (animated && !motionOff.matches) timer = setTimeout(tick, 220);
      },
      stop() {
        stop();
        if (current) { index = 0; paint(); }
      },
    };
  }

  const stageAnchor = (actor, layout, facing) => window.PetExpressionSlot.stageHead(actor, layout, facing);

  // Prepare a stable silhouette across the frames and variants of a posture.
  function prepareScene(scene, name = "idle") {
    const state = scene?.states?.[name];
    if (!state) return null;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const clip of state.variants || [state]) {
      const [x, y, width, height] = clip.placement || [0, 0, scene.size.width, scene.size.height];
      const count = Math.max(clip.frames?.length || 0, clip.frameBounds?.length || 0, 1);
      for (let i = 0; i < count; i++) {
        const [l, t, r, b] = clip.frameBounds?.[i] || [0, 0, 1, 1];
        left = Math.min(left, x + l * width); top = Math.min(top, y + t * height);
        right = Math.max(right, x + r * width); bottom = Math.max(bottom, y + b * height);
      }
    }
    const x = (left + right) / 2;
    return { x, y: top, height: bottom - top, halfWidth: (right - left) / 2, home: scene.ground?.home ? [...scene.ground.home] : [x, bottom] };
  }

  function sceneAnchor(prepared, foot = prepared?.home, scale = 1) {
    if (!prepared) return null;
    return { x: foot[0] + (prepared.x - prepared.home[0]) * scale,
      y: foot[1] + (prepared.y - prepared.home[1]) * scale, height: prepared.height * scale,
      halfWidth: (prepared.halfWidth || 0) * scale };
  }

  function floating({ beforeShow } = {}) {
    const host = document.createElement("div");
    host.className = "pet-expression";
    host.hidden = true;
    const view = sprite();
    host.appendChild(view.canvas);
    document.body.appendChild(host);
    let current = null, fadeTimer, endTimer, placement, layoutKey;
    let randomAt = -Infinity;
    function clear() {
      clearTimeout(fadeTimer);
      clearTimeout(endTimer);
      current = null;
      view.stop();
      host.hidden = true;
      host.classList.remove("leaving");
    }
    // Display only. The page computes the reserved slot (PetExpressionSlot)
    // from its stable body anchor and lays the text out around it; this view
    // just draws the frame there. null means the body is out of view. Only
    // CSS adds the four-pixel hover, which the slot already includes.
    function position(slot) {
      placement = slot || null;
      if (!current) return;
      const wasHidden = host.hidden;
      host.hidden = !placement;
      if (!placement) { if (!wasHidden) view.stop(); return; }
      if (wasHidden) view.show(current.item, true);
      const next = `${placement.left},${placement.top},${placement.size},${placement.mirrored}`;
      if (layoutKey === next) return;
      layoutKey = next;
      host.style.left = `${placement.left}px`;
      host.style.top = `${placement.top}px`;
      host.style.setProperty("--expression-size", `${placement.size}px`);
      host.classList.toggle("mirrored", placement.mirrored);
    }
    function show({ id, kind = "reflex", owner, duration = 3000, receipt }) {
      if (kind === "end") { if (current?.owner === owner) clear(); return false; }
      const item = get(id);
      if (!item || (current?.kind === "think" && kind !== "think") ||
          (current?.kind === "model" && (kind === "reflex" || kind === "grab"))) return false;
      if (beforeShow?.({ kind, owner }) === false) return false;
      clear();
      current = { kind, owner, item };
      host.hidden = false;
      if (placement !== undefined) position(placement);
      view.show(item, !host.hidden);
      if (receipt) {
        const submitted = current;
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
          if (submitted !== current || host.hidden || document.hidden || !view.canvas.isConnected) return;
          const box = view.canvas.getBoundingClientRect();
          if (box.width && box.height && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight)
            window.petApi.confirmScriptExpression(receipt);
        }));
      }
      if (kind !== "think" && kind !== "grab") {
        fadeTimer = setTimeout(() => host.classList.add("leaving"), duration - 180);
        endTimer = setTimeout(clear, duration);
      }
      return true;
    }
    function chance(ids, probability) {
      const now = performance.now();
      if (now - randomAt < 30000 || Math.random() >= probability) return;
      if (show({ id: ids[Math.floor(Math.random() * ids.length)] })) randomAt = now;
    }
    return { show, position, clear, chance, get active() { return current !== null; }, get visible() { return !host.hidden; } };
  }

  function chatSprite(id) {
    const item = get(id);
    if (!item) return null;
    const row = document.createElement("div");
    row.className = "row bot expression-message";
    const view = sprite();
    row.appendChild(view.canvas);
    row.addEventListener("pointerenter", () => view.show(item, true));
    row.addEventListener("pointerleave", () => view.show(item, row.dataset.latest === "true"));
    return { row, activate(on) { row.dataset.latest = String(on); view.show(item, on); } };
  }

  window.PetExpressionView = { floating, chatSprite, stageAnchor, prepareScene, sceneAnchor };
})();
