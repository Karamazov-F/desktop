/** Short descriptions of effects already executed, never pending clip requests or future landings. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetInteractionReflex = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const effects = { poke: "squished and bounced back", pet_head: "", drop: "dropped from their hand", throw: "slid with the momentum" };
  return function interactionReflex(kind, { hearts = false, onGround = false, actionName } = {}) {
    const effect = kind === "pet_head" && hearts ? "showed hearts"
      : kind === "drop" && onGround ? "stopped on the ground" : effects[kind];
    const cleaned = typeof actionName === "string" ? (typeof actionName.toWellFormed === "function" ? actionName.toWellFormed() : actionName) : "";
    const name = cleaned ? cleaned.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim() : "";
    if (!name) return effect;
    const prefix = effect ? `${effect} and kept doing “` : "kept doing “", budget = 80 - prefix.length - 1;
    let label = name;
    if (label.length > budget) {
      label = "";
      for (const char of name) { if (label.length + char.length > budget - 1) break; label += char; }
      label += "…";
    }
    return `${prefix}${label}”`;
  };
});
