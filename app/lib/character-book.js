const { t } = require("./i18n");
const { controlTagImportTip } = require("./control-tags");

// R-PROMPT.4: character_book is stored and counted, never injected.
function bookEntries(card) {
  const data = card && card.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  if (!Object.prototype.hasOwnProperty.call(data, "character_book")) return [];
  const book = data.character_book;
  if (!book || typeof book !== "object" || Array.isArray(book) || !Array.isArray(book.entries)) return [];
  return book.entries;
}

function bookPanel(card) {
  const entries = bookEntries(card);
  if (entries.length > 0) {
    return {
      inactive: true,
      notice: t("characters.book_help"),
      countText: t("characters.book_count", { count: entries.length }),
    };
  }
  return { inactive: false, notice: t("characters.book_empty"), countText: "" };
}

function importBookTip(card) {
  return bookEntries(card).length > 0 ? bookPanel(card).notice : "";
}

function characterImportTip(card) {
  const controls = controlTagImportTip(card);
  const book = importBookTip(card);
  return controls && book ? t("characters.import_card.combined_tips", { controls, book }) : controls || book;
}

module.exports = {
  bookEntries,
  bookPanel,
  importBookTip,
  characterImportTip,
};
