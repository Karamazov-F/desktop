const BUBBLE_SLOT = 240;
const WIDTH_PAD = 32;
const BUBBLE_SIDE = 24;
const FOOT = 16;
const WIDTH_EXTRA = WIDTH_PAD + BUBBLE_SIDE;
const HEIGHT_EXTRA = WIDTH_PAD + FOOT + BUBBLE_SLOT;

function packWindowSize(pack, opts = {}) {
  const w = Math.max(64, Number(pack?.size?.width) || 128);
  const h = Math.max(64, Number(pack?.size?.height) || 128);
  const bubbleH = Math.max(BUBBLE_SLOT, Math.round(Number(opts.bubbleH) || 0));
  return { width: w + WIDTH_PAD + BUBBLE_SIDE, height: h + WIDTH_PAD + FOOT + bubbleH };
}

module.exports = {
  BUBBLE_SLOT,
  WIDTH_EXTRA,
  HEIGHT_EXTRA,
  packWindowSize,
};
