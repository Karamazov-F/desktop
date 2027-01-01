"use strict";
(() => {
  const appearance = window.PetAppearance;
  const section = document.querySelector(".appearance");
  if (!appearance) return;
  const error = document.getElementById("appearance-error");
  const buttons = section.querySelectorAll("button");
  let request = 0;
  let pending;
  function render() {
    const { card, mode } = appearance.current();
    for (const button of buttons) {
      if (button.dataset.card) button.setAttribute("aria-pressed", String(button.dataset.card === card));
      if (button.dataset.mode) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    }
  }
  section.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button) return;
    const { defaultCard } = appearance.current();
    const { card, mode } = pending || appearance.current();
    const reset = button.id === "appearance-reset";
    const choice = reset ? { card: defaultCard, mode: "light" } :
      { card: button.dataset.card || card, mode: button.dataset.mode || mode };
    pending = choice;
    const id = ++request;
    error.hidden = true;
    try {
      const result = await window.petApi.setAppearance(choice);
      appearance.apply(result.snapshot);
      if (id === request) error.hidden = result.ok;
    } catch {
      if (id === request) error.hidden = false;
    } finally {
      if (id === request) pending = undefined;
    }
  });
  window.addEventListener("pet-appearance", render);
  render();
})();
