/* Independently implemented from the observed behaviour of Coopanion v0.2.7.
   Display only: source text, records and model history are never shortened. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./attached-anchor"));
  else root.PetSpeechBubble = factory(root.PetAttachedAnchor);
})(globalThis, function (attached) {
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(Math.max(lo, hi), n));
  const holdMs = (text, last = true, speed = 1) => ((last ? 1600 : 900) + String(text).length * (last ? 70 : 30)) / speed;
  const pause = ch => /[,.!?;:…，。！？；：、]/u.test(ch) ? 250 : 50;
  function tailAt(width, anchor) {
    const mix = clamp((width - 70) / 60, 0, 1);
    return width / 2 + (clamp(anchor, 22, width - 22) - width / 2) * mix;
  }
  function contour(box, art, foot = { x: .5, y: 1 }, facing = 1) {
    if (!art) return box;
    return { left: (box.footX ?? box.left + box.width * foot.x) - art.radius * box.width,
      top: (box.footY ?? box.top + box.height * foot.y) + (art.top - foot.y) * box.height,
      width: art.radius * 2 * box.width, height: (art.bottom - art.top) * box.height, facing };
  }
  function scenePet(bounds, config, view) {
    const v = config.viewport || { ...view, x: 0, y: 0 };
    const scale = Math.min(v.width / config.size.width, v.height / config.size.height);
    const x = v.x + (v.width - config.size.width * scale) / 2, y = v.y + (v.height - config.size.height * scale) / 2;
    return { left: x + bounds[0] * scale, top: y + bounds[1] * scale,
      width: (bounds[2] - bounds[0]) * scale, height: (bounds[3] - bounds[1]) * scale };
  }
  /** Attached-UI rule: the finished line's width is reserved before typing,
   * so characters arriving one by one never re-centre the bubble. */
  function reserveWidth(element, text) {
    element.style.minWidth = "";
    const typed = element.textContent;
    element.textContent = text;
    const width = element.offsetWidth;
    element.textContent = typed;
    if (width > 0) element.style.minWidth = `${width}px`;
  }
  /** Layout box, unaffected by the entry animation's transform. */
  const layoutBox = node => ({ x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight });
  /** The widths reserved at the start of a display calibrate the corner to
   * the old scale-1 position. The measured box then grows from that corner. */
  function layout({ pet, view, width, height, anchorWidth = width, avoid = null, slot = null }) {
    const margin = { x: Math.min(10, view.width / 4), y: Math.min(8, view.height / 4) };
    const ceiling = margin.y, floor = view.height - margin.y;
    const viewWidth = Math.max(0, view.width - margin.x * 2);
    width = Math.min(width, viewWidth);
    const reference = pet.reference || { width: pet.width || 200, height: pet.height || 250 };
    const gap = 18 / reference.height;
    const clearance = (6 / reference.height) * pet.height;
    const x = 0.5 + (26 - anchorWidth / 2) / reference.width;
    const facing = pet.facing === -1 ? -1 : 1;
    const reserved = attached.solid(slot) ? [slot] : [];
    const obstacles = [].concat(avoid || [], reserved).filter(attached.solid);
    const input = { body: pet, view, width, height, margin };
    const headX = pet.left + pet.width / 2;
    const spans = (rect, box) => rect.left < box.x + box.width && rect.left + rect.width > box.x;
    const candidates = below => {
      const anchors = [facing, -facing].map(side => ({ x, y: below ? 1 + gap : -gap, facing: side, below }));
      // A slot at the head already has a proportional near edge. Use that
      // edge for the alternate corner so the bubble and slot keep their gap.
      if (!below && reserved.length && slot.y < pet.top && spans(attached.at({ ...input, ...anchors[0] }), slot)) {
        const side = slot.x + slot.width / 2 >= headX ? -1 : 1;
        const edge = side === -1 ? slot.x : slot.x + slot.width;
        const separation = Math.max(clearance, 6 / reference.width * pet.width);
        const ratio = (edge + side * separation - pet.left) / pet.width;
        const alternate = { x: side === -1 ? 1 - ratio : ratio, y: -gap, facing: side };
        const rect = attached.at({ ...input, ...alternate });
        const tailX = rect.left + tailAt(width, headX - rect.left);
        if (Math.abs(tailX - headX) <= 30) anchors.unshift(alternate);
      }
      const preferred = attached.place({ ...input, anchors, avoid: reserved, gap: clearance });
      const bounded = anchors.slice(-2).map(anchor => attached.constrain(attached.at({ ...input, ...anchor }), view, { x: margin.x }));
      return preferred ? [preferred, ...bounded.filter(rect => rect.left !== preferred.left)] : bounded;
    };
    function bands(rect, top, bottom) {
      const blockers = obstacles.filter(box => spans(rect, box));
      return blockers.reduce((regions, box) => regions.flatMap(([a, b]) => [
        [a, Math.min(b, box.y - clearance)], [Math.max(a, box.y + box.height + clearance), b],
      ]).filter(([a, b]) => b > a), bottom > top ? [[top, bottom]] : []);
    }
    const above = candidates(false);
    const regions = (below, candidates) => {
      const edge = below ? pet.top + pet.height * (1 + gap) : pet.top - pet.height * gap;
      return candidates.flatMap(rect =>
        bands(rect, below ? Math.max(ceiling, edge) : ceiling, below ? floor : Math.min(floor, edge))
          .map(([top, bottom]) => ({ rect, top, bottom, below }))
          .sort((a, b) => below ? a.top - b.top : b.bottom - a.bottom));
    };
    const room = ({ top, bottom }) => bottom - top;
    const aboveRegions = regions(false, above);
    const full = option => room(option) >= height;
    let region = aboveRegions.find(full);
    if (!region) {
      const belowRegions = regions(true, candidates(true));
      region = belowRegions.find(full) || [...aboveRegions, ...belowRegions].sort((a, b) => room(b) - room(a))[0];
    }
    let placement;
    if (region) placement = region.below ? "below" : "above";
    else {
      placement = "top";
      const free = above.flatMap(rect => bands(rect, ceiling, floor)
        .map(([top, bottom]) => ({ rect, top, bottom, below: top > pet.top })));
      region = free.sort((a, b) => room(b) - room(a) || b.top - a.top)[0] ||
        { rect: above[0], top: ceiling, bottom: ceiling, below: false };
    }
    const maxHeight = room(region), h = Math.min(height, maxHeight);
    const { left } = region.rect;
    const corner = `${region.below ? "top" : "bottom"}-${region.rect.corner.endsWith("left") ? "left" : "right"}`;
    const top = placement === "above" ? region.bottom - h : region.top;
    const direction = region.below ? "up" : "down";
    const rect = { left, top, width, height: h, corner };
    const tail = tailAt(width, headX - left);
    // Conservative envelope for the whole tail, not just its anchor or the body.
    const tailRect = { left: left + tail - 11, top: direction === "down" ? top + h : top - 9, width: 22, height: 9 };
    return { ...rect, maxHeight, direction, tail, placement,
      tailVisible: h > 0 && width >= 22 && !obstacles.some(box => attached.overlaps(rect, box) || attached.overlaps(tailRect, box)) &&
        (direction === "down" ? top + h + 9 <= view.height : top >= 9) };
  }
  /** Display-only queue. Input: {text:string, key?, interactive?, confirmation?,
   * waiting?, system?, reducedMotion?, replace?}. Layout inputs are CSS pixels.
   * push returns true only for an immediate start, false for queued/ignored items;
   * neither is a display ACK. onStart is the host's opportunity to check liveness.
   * clear cancels all work; the host still owns hiding and releasing its busy state.
   * current/onStart values are identity snapshots; consumers must not mutate them.
   * The clock must schedule asynchronously, like setTimeout. No IO or host ownership.
   */
  function create({ element, onStart, onEnd, onChange, ready = true, now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout }) {
    let current = null, pending = [], timer = null, epoch = 0, timerEpoch = 0, notifying = null, typing = false, follow = true, held = false, planFinalVisible = false;
    let paused = false, timerFn = null, timerStartedAt = 0, timerDelay = 0, pausedTimer = null;
    const clearTimer = () => { timerEpoch++; if (timer !== null) cancel(timer); timer = null; timerFn = null; timerDelay = 0; };
    // Cancellation also rejects callbacks already dispatched by the host clock.
    function later(fn, ms) {
      if (current && paused) {
        clearTimer();
        pausedTimer = { fn, remaining: Math.max(0, ms) };
        return;
      }
      const token = ++timerEpoch;
      timerFn = fn; timerStartedAt = now(); timerDelay = Math.max(0, ms);
      timer = schedule(() => { if (token !== timerEpoch) return; timer = null; timerFn = null; timerDelay = 0; fn(); }, ms);
    }
    function stop() { epoch++; pausedTimer = null; clearTimer(); typing = false; planFinalVisible = false; element.setAttribute?.("aria-busy", "false"); }
    // Reserve FIFO positions before notifying hosts; clear/replace starts a new epoch.
    function endCurrent() {
      stop(); current = null;
      const mine = epoch, previous = notifying; notifying = mine;
      try { onEnd?.(); } finally { notifying = previous; }
      return mine === epoch;
    }
    function drain() {
      if (current || notifying === epoch) return;
      clearTimer();
      if (!ready || !pending.length) return;
      const wait = pending[0].startAfter - now();
      if (wait > 0) later(drain, wait);
      else start(pending.shift());
    }
    function finish(notify = true) {
      if (notify) current?.onFinish?.();
      if (current && endCurrent()) drain();
      onChange?.();
    }
    function expiry() {
      if (!current || typing) return; // Preserve the lead or typing timer.
      clearTimer();
      pausedTimer = null;
      if (held || current.interactive || current.waiting) return;
      later(finish, current.system ? Math.max(4000, current.text.length * 90) : holdMs(current.displayPlan?.beats?.at(-1)?.text ?? current.text));
    }
    function start(value) {
      stop(); current = value; follow = true; held = false;
      element.textContent = ""; element.scrollTop = 0;
      const mine = epoch;
      onStart?.(value);
      if (mine !== epoch || current !== value) return;
      if (value.displayPlan?.beats?.length) {
        playPlan(value, mine);
        return;
      }
      // Without Segmenter the fallback is code-point safe only, not combining/ZWJ grapheme safe.
      const parts = typeof Intl.Segmenter === "function" ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value.text), p => p.segment) : Array.from(value.text);
      let i = 0;
      function step() {
        if (mine !== epoch) return;
        timer = null; element.textContent += parts[i++] || "";
        if (follow) element.scrollTop = element.scrollHeight;
        if (i < parts.length) later(step, pause(parts[i - 1]) + (parts[i].length - 1) * 50);
        else { typing = false; element.setAttribute?.("aria-busy", "false"); expiry(); }
      }
      typing = Boolean(parts.length && !value.reducedMotion && !value.system);
      element.setAttribute?.("aria-busy", String(typing));
      if (typing) later(step, parts[0].length * 50); else { element.textContent = value.text; expiry(); }
    }
    function playPlan(value, mine) {
      const beats = value.displayPlan.beats;
      typing = true;
      element.setAttribute?.("aria-busy", "true");
      const alive = () => mine === epoch && current === value;
      async function cue(ref) {
        if (!alive()) return;
        try { return await value.onCue?.(ref); } catch (_) { return null; }
      }
      function playBeat(index) {
        if (!alive()) return;
        const beat = beats[index], last = index === beats.length - 1;
        const parts = typeof Intl.Segmenter === "function" ?
          Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(beat.text), entry => entry.segment) : Array.from(beat.text);
        let offset = 0, i = 0, nextAnchor = 0;
        if (beat.text) { element.textContent = ""; element.scrollTop = 0; }
        onChange?.();

        function hold() {
          if (!last) { later(() => playBeat(index + 1), beat.text ? holdMs(beat.text, false) : 800); return; }
          const done = () => {
            if (!alive()) return;
            planFinalVisible = true; typing = false; element.setAttribute?.("aria-busy", "false"); expiry(); onChange?.();
          };
          if (beat.text) done(); else later(done, 800);
        }
        function crossed() {
          while (nextAnchor < beat.anchors.length && beat.anchors[nextAnchor].offset <= offset) {
            void cue(beat.anchors[nextAnchor++].actionRef);
          }
        }
        function step() {
          if (!alive()) return;
          const part = parts[i++];
          element.textContent += part; offset += part.length; crossed();
          if (follow) element.scrollTop = element.scrollHeight;
          if (i < parts.length) later(step, pause(part) + (parts[i].length - 1) * 50);
          else hold();
        }
        function reveal() {
          if (!alive()) return;
          if (parts.length && !value.reducedMotion && !value.system) later(step, parts[0].length * 50);
          else { element.textContent = beat.text; offset = beat.text.length; crossed(); hold(); }
        }
        if (!beat.actionRefs.length) { reveal(); return; }
        void (async () => {
          let lead = 0;
          for (const ref of beat.actionRefs) lead = Number(await cue(ref)) || 0;
          if (alive()) { if (lead > 0 || paused) later(reveal, lead); else reveal(); }
        })();
      }
      playBeat(0);
    }
    return {
      push(value) {
        if (!value || typeof value.text !== "string") return false;
        value = { ...value, startAfter: now() + clamp(Number(value.speechLeadMs) || 0, 0, 450) };
        if (!value.text && !value.interactive && !value.waiting) return false;
        if (value.key && (current?.key === value.key || pending.some(p => p.key === value.key))) return false;
        // Pickup speech has its own readiness check in the stage. It can use
        // an empty slot now, but must never interrupt or wait behind a reply.
        if (value.immediate) {
          if (current || pending.length || notifying === epoch || paused) return false;
          start(value); onChange?.(); return current === value;
        }
        // Ref: pet-app.js say/ask discard ordinary asks, never confirmations.
        const replacesAsk = !value.passive && !value.system && !value.waiting;
        const retireAsk = replacesAsk && current?.interactive && !current.confirmation;
        if (replacesAsk) pending = pending.filter(p => !p.interactive || p.confirmation);
        if (value.replace) {
          if (retireAsk) pending = []; else this.clear(); // Cancel older entries before onEnd can accept new ones.
        }
        pending.push(value);
        if (retireAsk && !endCurrent()) return false;
        drain(); onChange?.(); return current === value;
      },
      has(key) { return Boolean(key && (current?.key === key || pending.some(value => value.key === key))); },
      setReady(value, { pauseCurrent = false } = {}) {
        const nextPaused = pauseCurrent ? !value : false;
        if (ready === value && paused === nextPaused) return;
        ready = value;
        paused = nextPaused;
        if (paused && current) {
          if (timer !== null && timerFn) {
            pausedTimer = { fn: timerFn, remaining: Math.max(0, timerDelay - (now() - timerStartedAt)) };
            clearTimer();
          }
        } else if (!paused && current && pausedTimer) {
          const { fn, remaining } = pausedTimer;
          pausedTimer = null;
          later(fn, remaining);
        }
        drain();
        onChange?.();
      },
      clear() { stop(); pending = []; current = null; element.textContent = ""; onChange?.(); },
      remove(key) { pending = pending.filter(p => p.key !== key); if (current?.key === key) finish(false); else { drain(); onChange?.(); } },
      hold(on) { held = on; expiry(); },
      releaseOptions() { if (current) current.interactive = false; expiry(); },
      finish, setFollow(on) { follow = on; }, get pendingCount() { return pending.length; }, get typing() { return typing; }, get planFinalVisible() { return planFinalVisible; }, get current() { return current; },
    };
  }
  return { holdMs, pause, tailAt, contour, scenePet, layout, create, reserveWidth, layoutBox };
});
