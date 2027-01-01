const TAROT_MIN_SIZE = Object.freeze({ width: 760, height: 570 });
const DAILY_CARD_SIZE = Object.freeze({ width: 340, height: 360 });

function tarotMinimum(work) {
  return { width: Math.min(TAROT_MIN_SIZE.width, work.width), height: Math.min(TAROT_MIN_SIZE.height, work.height) };
}
function dailyCardSize(work, contentHeight = DAILY_CARD_SIZE.height) {
  return { width: DAILY_CARD_SIZE.width, height: Math.min(contentHeight, Math.floor(work.height * .6)) };
}

module.exports = { DAILY_CARD_SIZE, tarotMinimum, dailyCardSize };
