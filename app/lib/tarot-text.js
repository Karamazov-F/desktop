(function (root) {
  function deckText(value, t) {
    return typeof value === "string" && value.startsWith("tarot.deck.") ? t(value) : value;
  }
  function cardName(label, t) {
    if (typeof label === "string") return deckText(label, t);
    return t("tarot.deck.minor_name", { suit: deckText(label.suit, t), rank: deckText(label.rank, t) });
  }
  function cardCaption(card, t) {
    const orientation = t(card.reversed ? "tarot.chat.reversed" : "tarot.chat.upright");
    return t("tarot.chat.card", { name: card.name, orientation });
  }
  const api = { deckText, cardName, cardCaption };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TarotText = api;
})(globalThis);
