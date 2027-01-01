function overlapArea(x, y, width, height, box) {
  return Math.max(0, Math.min(x + width, box.x + box.width) - Math.max(x, box.x)) *
    Math.max(0, Math.min(y + height, box.y + box.height) - Math.max(y, box.y));
}

// All coordinates are screen DIPs; callers provide the visible character,
// never its transparent window (which also reserves room for speech).
// config.vertical tries above, then below, before either side; config.gap
// is the distance kept from the character.
function composePlacement(pet, work, size, preferredSide, obstacles = [], config = {}) {
  const margin = 6, gap = Number.isFinite(config.gap) ? config.gap : 10;
  const width = Math.min(size.width, work.width - margin * 2);
  const height = Math.min(size.height, work.height - margin * 2);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const left = work.x + margin, top = work.y + margin;
  const right = work.x + work.width - margin, bottom = work.y + work.height - margin;
  const midX = pet.x + pet.width / 2, midY = pet.y + pet.height / 2;
  const side = preferredSide || (midX < work.x + work.width / 2 ? "right" : "left");
  const options = {
    right: { x: pet.x + pet.width + gap, y: midY - height / 2 },
    left: { x: pet.x - gap - width, y: midY - height / 2 },
    above: { x: midX - width / 2, y: pet.y - gap - height },
    below: { x: midX - width / 2, y: pet.y + pet.height + gap },
  };
  const sides = [side, side === "right" ? "left" : "right"];
  const order = config.vertical ? ["above", "below", ...sides] : [...sides, "above", "below"];
  const candidates = order.map((placement) => {
    const p = options[placement];
    const x = Math.round(clamp(p.x, left, right - width));
    const y = Math.round(clamp(p.y, top, bottom - height));
    const overlap = [pet, ...obstacles].reduce((sum, box) => sum + overlapArea(x, y, width, height, box), 0);
    return { x, y, width, height, placement, overlap };
  });
  // Oversized characters can occupy every edge. Keep the controls reachable
  // in that case, choosing the least overlap rather than placing them offscreen.
  return candidates.find((c) => !c.overlap) || candidates.sort((a, b) => a.overlap - b.overlap)[0];
}

/**
 * A panel beside the pet that keeps clear of a reserved place (where the
 * input box opens) without ever moving onto the pet's head, where speech
 * shows: the side away from the reserved place, else the same side beyond
 * it; only when neither fits, the usual order (which may go above).
 */
function placementKeepingClear(pet, work, size, reserved, obstacles = []) {
  const margin = 6, gap = 10;
  const width = Math.min(size.width, work.width - margin * 2);
  const height = Math.min(size.height, work.height - margin * 2);
  const left = work.x + margin, right = work.x + work.width - margin;
  const top = work.y + margin, bottom = work.y + work.height - margin;
  const y = Math.round(Math.min(bottom - height, Math.max(top, pet.y + pet.height / 2 - height / 2)));
  const clear = box => [pet, reserved, ...obstacles].every(o => box.x + box.width <= o.x || o.x + o.width <= box.x ||
    box.y + box.height <= o.y || o.y + o.height <= box.y);
  if (reserved && (reserved.placement === "left" || reserved.placement === "right")) {
    const toRight = reserved.placement === "left";
    const away = { x: Math.round(toRight ? pet.x + pet.width + gap : pet.x - gap - width), y, width, height, placement: toRight ? "right" : "left" };
    const beyond = { x: Math.round(toRight ? reserved.x - gap - width : reserved.x + reserved.width + gap), y, width, height, placement: reserved.placement };
    for (const box of [away, beyond]) if (box.x >= left && box.x + width <= right && clear(box)) return { ...box, overlap: 0 };
  }
  return composePlacement(pet, work, size, undefined, [reserved, ...obstacles].filter(Boolean));
}

// The input box on the stage: it rides over the pet's head with a tail pointing
// down at it, and gives way (below, then beside) only when there is no room.
// The window is the box plus a frame: room for the tail and for the close
// button that sits outside the field (compose.css has the matching insets).
const BREATH_INSET = 8;
const OVER_PET_FRAME = Object.freeze({ width: 28, height: 34 });
const OVER_PET_GAP = 4;
const TAIL_FROM = 28;   // the tail keeps this far from the left edge of the window
const TAIL_TO = 48;     // ... and this far from the right (the close button is there)

function placeOverPet(pet, work, size, obstacles = []) {
  const framed = { width: size.width + OVER_PET_FRAME.width, height: size.height + OVER_PET_FRAME.height };
  const over = composePlacement(pet, work, framed, undefined, obstacles, { vertical: true, gap: OVER_PET_GAP });
  if (over.placement === "left" || over.placement === "right") {
    return { ...composePlacement(pet, work, { width: size.width + 2 * BREATH_INSET, height: size.height + 2 * BREATH_INSET }, undefined, obstacles), tail: null, breathInset: BREATH_INSET };
  }
  const x = Math.round(Math.min(over.width - TAIL_TO - BREATH_INSET, Math.max(TAIL_FROM + BREATH_INSET, pet.x + pet.width / 2 - over.x)));
  return { ...over, breathInset: BREATH_INSET, tail: { side: over.placement === "above" ? "down" : "up", x } };
}

// `place` 与 `obstacles` 二选一：传了 `place` 就完全由它选位，`obstacles` 会被忽略。
/** The display a pet box belongs to, as every pet-attached window chooses it. */
function petDisplay(pet, screen) {
  return screen.getDisplayMatching?.(pet) || screen.getDisplayNearestPoint?.({
    x: Math.round(pet.x + pet.width / 2), y: Math.round(pet.y + pet.height / 2),
  }) || screen.getPrimaryDisplay();
}

function besidePetBounds(pet, screen, size, obstacles = [], place = null) {
  if (!pet) return null;
  const display = petDisplay(pet, screen);
  const dimensions = typeof size === "function" ? size(display.workArea) : size;
  if (place) return { ...place(pet, display.workArea, dimensions), display };
  const blocks = typeof obstacles === "function" ? obstacles(display.workArea) : obstacles;
  return { ...composePlacement(pet, display.workArea, dimensions, undefined, blocks), display };
}

// Preserve the opening placement during real movement; only screen edges clamp it.
function translateComposePlacement(previous, from, to, work) {
  const clamp = (value, min, max) => Math.min(Math.max(min, value), Math.max(min, max));
  const box = { ...previous,
    x: Math.round(clamp(previous.x + to.x - from.x, work.x + 6, work.x + work.width - 6 - previous.width)),
    y: Math.round(clamp(previous.y + to.y - from.y, work.y + 6, work.y + work.height - 6 - previous.height)),
  };
  box.overlap = overlapArea(box.x, box.y, box.width, box.height, to);
  if (box.tail) box.tail = { ...box.tail,
    x: Math.round(clamp(to.x + to.width / 2 - box.x, TAIL_FROM + BREATH_INSET, box.width - TAIL_TO - BREATH_INSET)) };
  return box;
}
module.exports = { composePlacement, placementKeepingClear, placeOverPet, besidePetBounds, petDisplay, translateComposePlacement, OVER_PET_FRAME };
