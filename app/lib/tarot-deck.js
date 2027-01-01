// Stable identifiers and locale references come from configuration.
const promptConfig = require("./prompt-config");
const { t } = require("./i18n");
const { cardName, deckText } = require("./tarot-text");
const { major, ranks, suits } = promptConfig.loadJson("tarot-deck-text.json");
const rankIds = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "page", "knight", "queen", "king"];

// Existing prompt overrides can still supply literal names and meanings.
const entries = [
  ...major.map(([label, upright, reversed], n) => ({ id: `major-${String(n).padStart(2, "0")}`, label, upright, reversed })),
  ...suits.flatMap(([suit, label, meanings]) => meanings.map(([upright, reversed], n) =>
    ({ id: `${suit}-${rankIds[n]}`, label: Object.freeze({ suit: label, rank: ranks[n] }), upright, reversed }))),
];
const BY_ID = new Map(entries.map(card => [card.id, card]));
const DECK = Object.freeze(entries.map(({ id, label, upright, reversed }) => Object.freeze({
  id,
  get name() { return cardName(label, t); },
  get upright() { return deckText(upright, t); },
  get reversed() { return deckText(reversed, t); },
})));
const rawSpreads = promptConfig.loadJson("tarot-spreads.json");
const SPREADS = Object.freeze(Object.fromEntries(Object.entries(rawSpreads)
  .map(([id, spread]) => [id, Object.freeze({ ...spread, get positions() {
    return translatePositions(spread.positions, t);
  } })])));
function translatePositions(positions, translate) {
  return Object.freeze(positions.map(place => place.startsWith("tarot.position.") ? translate(place) : place));
}
function getSpreadPositions(id, translate = t) {
  return translatePositions(rawSpreads[id].positions, translate);
}
function getCard(id, translate = t) {
  const card = BY_ID.get(id);
  return card ? Object.freeze({ id, name: cardName(card.label, translate),
    upright: deckText(card.upright, translate), reversed: deckText(card.reversed, translate) }) : null;
}
function getCardNameLabel(id) { return BY_ID.get(id)?.label; }
module.exports = { DECK, SPREADS, getCard, getCardNameLabel, getSpreadPositions };
