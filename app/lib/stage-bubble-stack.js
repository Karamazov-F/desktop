/** Stage echo/reply adapter. Shared speech geometry owns viewport and avoid regions. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./speech-bubble"));
  else root.StageBubbleStack = factory(root.PetSpeechBubble);
})(globalThis, function (speech) {
  const BETWEEN = 6;
  /** avoid: the input bar (one rectangle or a list); slot: the expression's
   * reserved slot. Both are kept clear by the reply, the echo and the tail. */
  function stack({ pet, view, reply = null, echo = null, avoid = null, slot = null }) {
    if (!reply && !echo) return { echo: null, reply: null, placement: "none" };
    const total = (reply?.height || 0) + (echo?.height || 0) + (reply && echo ? BETWEEN : 0);
    const width = Math.max(reply?.width || 0, echo?.width || 0);
    const anchorWidth = Math.max(reply?.anchorWidth ?? reply?.width ?? 0, echo?.anchorWidth ?? echo?.width ?? 0);
    const box = speech.layout({ pet, view, width, height: total, anchorWidth, avoid, slot });
    // Keep a readable reply surface first; an oversized echo has its own scrolling surface.
    const eh = echo ? Math.min(echo.height, reply ? Math.max(0, box.height - Math.min(reply.height, Math.max(28, box.height * .75)) - BETWEEN) : box.height) : 0;
    const gap = echo && reply && eh ? BETWEEN : 0, rh = reply ? Math.min(reply.height, box.height - eh - gap) : 0;
    const place = (size, top, height) => {
      const width = Math.min(size.width, box.width);
      return { left: pet.facing === -1 ? box.left : box.left + box.width - width, top, width, height };
    };
    const r = reply ? place(reply, box.top + eh + gap, rh) : null;
    if (r) {
      r.maxHeight = box.maxHeight - eh - gap; r.direction = box.direction;
      r.tail = speech.tailAt(r.width, pet.left + pet.width / 2 - r.left);
      const x = r.left + r.tail - 11, y = r.direction === "up" ? r.top - 9 : r.top + r.height;
      const blocked = [].concat(avoid || [], slot || []).some(box => x < box.x + box.width && x + 22 > box.x && y < box.y + box.height && y + 9 > box.y);
      r.tailVisible = box.tailVisible && !blocked && !(eh && r.direction === "up");
    }
    return { reply: r, echo: echo ? place(echo, box.top, eh) : null,
      placement: box.placement, corner: box.corner };
  }
  return { stack, BETWEEN };
});
