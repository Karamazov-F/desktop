"use strict";

const cards = ["orange", "berry", "mint", "blue"];
const modes = ["light", "dark", "system"];

function validAppearance(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 2 && Object.hasOwn(value, "card") && Object.hasOwn(value, "mode") &&
    cards.includes(value.card) && modes.includes(value.mode));
}

// Only the preference is durable. The system colour and sequence are local to this process.
function createAppearance({ initial, mochi, theme, save, notify, report }) {
  const defaultCard = mochi ? "berry" : "orange";
  let preference = validAppearance(initial) ? initial : { card: defaultCard, mode: "light" };
  let revision = 0;
  const dark = () => preference.mode === "system" ? Boolean(theme.shouldUseDarkColors) : preference.mode === "dark";
  let isDark = dark();
  function snapshot() {
    return { ...preference, dark: isDark, defaultCard, revision };
  }
  function refresh(force) {
    const next = dark();
    if (!force && next === isDark) return;
    isDark = next;
    ++revision;
    notify(snapshot());
  }
  function set(value) {
    if (!validAppearance(value)) return { ok: false, snapshot: snapshot() };
    const next = { mode: value.mode, card: value.card };
    try { save({ appearance: next }); }
    catch (error) {
      report(error);
      return { ok: false, snapshot: snapshot() };
    }
    preference = next;
    refresh(true);
    return { ok: true, snapshot: snapshot() };
  }
  return { snapshot, set, systemChanged: () => refresh(false) };
}

module.exports = { validAppearance, createAppearance };
