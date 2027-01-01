/** Expression reserved slot (docs/specs/pet-attached-ui.md §4–§6; Haku decision
 * docs/decisions/2026-11-13-expression-reserved-slot.md).
 * The slot is placed first, beside the head of the stable body envelope, and
 * the reply, echo and tip are laid out in the space that is left. It is kept
 * even while no expression is up: think/model expressions come and go during
 * a reply, and a slot that only existed while one showed would push the text
 * around each time. Pure geometry, CSS pixels, no DOM and no IO. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./attached-anchor"));
  else root.PetExpressionSlot = factory(root.PetAttachedAnchor);
})(globalThis, function (attached) {
  const TAIL = 8, BOB = 4, GAP = 4, SIZE = 48;
  // Calibrated against the legacy tracker fixture (a 120 × 220 body).
  // The stage and wallpaper supply their own unscaled outline dimensions.
  const DEFAULT_REFERENCE = { width: 120, height: 220 };
  // A higher-ranked spot must clear by this much before the slot moves back,
  // so a body standing at a threshold cannot make it flip every frame.
  const RETURN_MARGIN = 24;
  const KINDS = ["above", "beside"];
  function forehead({ x, y, width, height }, facing, reference) {
    return { x: x + width * (facing === "left" ? 0.30 : 0.70), y, width, height, halfWidth: width * 0.14,
      bodyLeft: x, bodyRight: x + width, facing, reference };
  }
  /** Fixed 3× pixel art, including the glow and two dots below it. */
  function metrics() {
    return { size: SIZE, width: SIZE + 12, height: SIZE + 7, tail: TAIL, bob: BOB, gap: GAP };
  }
  const finite = rect => rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width > 0 && rect.height > 0;
  const rectOf = box => box && { x: box.x ?? box.left, y: box.y ?? box.top, width: box.width, height: box.height };
  const hits = (a, b, pad = 0) => a.x < b.x + b.width + pad && a.x + a.width > b.x - pad &&
    a.y < b.y + b.height + pad && a.y + a.height > b.y - pad;
  /** Everything the frame occupies: the four-pixel hover above, the tail below. */
  const envelope = (m, left, top) => ({ x: left, y: top - m.bob, width: m.width, height: m.height + m.bob + m.tail });
  function spot(m, head, kind, mirrored) {
    const reach = Math.max(0, head.halfWidth || 0);
    const referenceWidth = head.reference?.width || head.width || DEFAULT_REFERENCE.width;
    const referenceHeight = head.reference?.height || head.height || DEFAULT_REFERENCE.height;
    // A head-only anchor has no horizontal scale. Keep its gap at scale 1.
    const width = (head.width ?? reach * 2) || referenceWidth;
    const body = { left: head.x - width / 2, top: head.y, width, height: head.height };
    const horizontal = reach / width;
    const above = kind === "above", corner = kind === "corner";
    const x = 0.5 + (above ? Math.max(8 / referenceWidth, Math.min(48 / referenceWidth, horizontal * 0.6))
      : corner ? -horizontal : horizontal + GAP / referenceWidth);
    const below = corner || (!above && !head.facing);
    const y = (above ? -2 : below ? 4 : 15.4) / referenceHeight;
    return attached.at({ body, width: m.width, height: m.height, x, y,
      facing: mirrored !== corner ? -1 : 1, below });
  }
  function fits(rect, view, pad) {
    const edge = GAP + pad;
    return attached.fits({ ...rect, left: rect.x, top: rect.y }, view, { x: edge, y: edge });
  }
  /** With no room around the head, keep the expression in the head's upper corner. */
  function corner(m, head, view, mirrored) {
    const position = spot(m, head, "corner", mirrored);
    const rect = attached.constrain({ ...position, top: position.top - m.bob, height: m.height + m.bob + m.tail },
      view, { x: GAP, y: GAP });
    return { left: rect.left, top: rect.top + m.bob, mirrored, kind: "corner" };
  }
  /** The editor can adjust the height without changing which ear owns the slot. */
  function avoidEntry(m, chosen, view, keepOut) {
    const clear = top => !keepOut.some(box => hits(envelope(m, chosen.left, top), box, GAP));
    if (clear(chosen.top)) return chosen;
    const minTop = GAP + m.bob, maxTop = view.height - GAP - m.height - m.tail;
    const tops = keepOut.flatMap(box => [
      box.y - GAP - m.height - m.tail, box.y + box.height + GAP + m.bob,
    ]);
    tops.sort((a, b) => Math.abs(a - chosen.top) - Math.abs(b - chosen.top));
    const top = tops.find(y => y >= minTop && y <= maxTop && clear(y));
    return top === undefined ? chosen : { ...chosen, top };
  }
  /** One tracker per surface. update() is memoised on its inputs, so calling
   * it every frame while nothing moves costs one key comparison. */
  function tracker({ preferLeft = false } = {}) {
    let current = null, lastKey = "", last = null, selectedOffset = null, facing = null;
    function update({ head, view, keepOut = [] } = {}) {
      if (!head || ![head.x, head.y, head.height].every(Number.isFinite) || !view) { current = null; selectedOffset = null; lastKey = ""; return last = null; }
      const boxes = (keepOut || []).map(rectOf).filter(finite);
      if (head.facing !== facing) { facing = head.facing; current = null; selectedOffset = null; }
      const key = JSON.stringify([head.x, head.y, head.width, head.height, head.halfWidth, head.bodyLeft, head.bodyRight,
        head.reference?.width, head.reference?.height, facing, view.width, view.height, boxes, current]);
      if (key === lastKey) return last;
      lastKey = key;
      const m = metrics(), reach = Number.isFinite(head.halfWidth) && head.halfWidth > 0 ? head.halfWidth : 0;
      // The body has left the view: the expression goes with it, never pinned to the edge.
      if ((head.bodyRight ?? head.x + reach) < 0 || (head.bodyLeft ?? head.x - reach) > view.width) {
        current = null; selectedOffset = null; return last = null;
      }
      let chosen = null;
      const homeSide = facing ? facing === "left" : Boolean(preferLeft);
      const side = current?.mirrored ?? homeSide;
      const kinds = facing ? ["beside", "above"] : KINDS;
      if (head.x < 0 || head.x > view.width) {
        // The head already past the edge while the body shows: keep the offset, let the window clip it.
        chosen = { ...(selectedOffset ? { left: head.x + selectedOffset.x, top: head.y + selectedOffset.y }
          : spot(m, head, kinds[0], side)), mirrored: side, kind: "offset" };
      } else {
        const ranked = kinds.flatMap(kind => [side, !side].map(mirrored => ({ kind, mirrored })));
        if (current && current.kind !== "offset") {
          // Hysteresis: any spot ranked above the current one must clear by RETURN_MARGIN.
          const home = kinds.flatMap(kind => [homeSide, !homeSide].map(mirrored => ({ kind, mirrored })));
          const at = home.findIndex(c => c.kind === current.kind && c.mirrored === current.mirrored);
          const better = home.slice(0, at < 0 ? home.length : at).find(c => {
            const s = spot(m, head, c.kind, c.mirrored);
            return fits(envelope(m, s.left, s.top), view, RETURN_MARGIN);
          });
          if (better) chosen = { ...spot(m, head, better.kind, better.mirrored), ...better };
          else if (current.kind === "corner") chosen = corner(m, head, view, current.mirrored);
          else {
            const s = spot(m, head, current.kind, current.mirrored);
            if (fits(envelope(m, s.left, s.top), view, 0)) chosen = { ...s, kind: current.kind, mirrored: current.mirrored };
          }
        }
        if (!chosen) for (const c of ranked) {
          const s = spot(m, head, c.kind, c.mirrored);
          if (fits(envelope(m, s.left, s.top), view, 0)) { chosen = { ...s, ...c }; break; }
        }
        if (!chosen) chosen = corner(m, head, view, side);
        chosen = avoidEntry(m, chosen, view, boxes);
      }
      current = { kind: chosen.kind, mirrored: chosen.mirrored };
      const left = Math.round(chosen.left), top = Math.round(chosen.top);
      // Keep the placed geometry's offset, including a clamped corner, before
      // pixel rounding. Saving a rounded position would round twice on exit
      // and add up to half a pixel to the offset at a fractional head anchor.
      if (chosen.kind !== "offset") selectedOffset = { x: chosen.left - head.x, y: chosen.top - head.y };
      const result = { left, top, size: m.size, width: m.width, mirrored: chosen.mirrored, kind: chosen.kind, rect: envelope(m, left, top) };
      if (last && JSON.stringify(last) === JSON.stringify(result)) return last;
      return last = result;
    }
    return { update, reset() { current = null; selectedOffset = null; lastKey = ""; last = null; }, get current() { return last; } };
  }

  /** The stage head anchor: the top of the actor's stable outline above its
   * foot, never the current frame's mask, so animation frames cannot move it. */
  function stageHead(actor, layout, facing) {
    if (!actor || !layout) return null;
    const radius = actor.outline?.radius ?? 0.5, top = actor.outline?.top ?? 0, bottom = actor.outline?.bottom ?? 1;
    const footX = layout.footX ?? layout.left + layout.width / 2;
    const footY = layout.footY ?? layout.top + layout.height;
    const y = footY + (top - (actor.foot?.y ?? 1)) * layout.height;
    if (facing) {
      const reference = layout.reference && { width: 2 * radius * layout.reference.width, height: (bottom - top) * layout.reference.height };
      return forehead({ x: footX - radius * layout.width, y, width: 2 * radius * layout.width, height: (bottom - top) * layout.height },
        facing, reference);
    }
    return { x: layout.footX, y,
      height: layout.height, halfWidth: (actor.outline?.radius ?? 0.5) * (layout.width || 0) };
  }

  return { metrics, tracker, envelope, stageHead, forehead, RETURN_MARGIN };
});
