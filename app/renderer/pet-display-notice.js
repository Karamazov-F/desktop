"use strict";
(function(root) {
  const emptyDisplayNotice = () => ({ packId: null, epoch: -1, revision: -1, text: "" });
  function reduceDisplayNotice(state, event) {
    if (!event || !Number.isSafeInteger(event.epoch) || event.epoch < state.epoch) return state;
    if (Number.isSafeInteger(event.revision) && event.revision < state.revision) return state;
    const revision = event.revision ?? state.revision;
    if (event.kind === "context") return { packId: event.packId, epoch: event.epoch, revision, text: "" };
    if (event.packId !== state.packId) return state;
    return { packId: state.packId, epoch: event.epoch, revision, text: event.resolved ? "" : event.text,
      ...(!event.resolved && event.message && { message: event.message }) };
  }
  async function bindDisplayNotice(api, render) {
    let state = emptyDisplayNotice(), buffered = [];
    const accept = event => { state = reduceDisplayNotice(state, event); render(state); };
    api.onPetDisplayNotice(event => { if (buffered) buffered.push(event); else accept(event); });
    try {
      const snapshot = await api.getPetDisplayNotice();
      accept(snapshot?.context); accept(snapshot?.notice);
    } finally {
      const pending = buffered; buffered = null;
      for (const event of pending) accept(event);
    }
  }
  const api = { emptyDisplayNotice, reduceDisplayNotice, bindDisplayNotice };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else {
    root.PetDisplayNotice = api;
    const text = (key, fallback) => root.PetI18n?.tOr(key, undefined, fallback) ?? fallback;
    let displayed = emptyDisplayNotice();
    const render = state => {
      displayed = state;
      const node = document.getElementById("pet-display-status");
      if (!node) return;
      const message = state.unavailable ? text("display.unavailable", "Display status can't be read right now. Try again later.")
        : root.PetI18n && state.message ? text(state.message.key, state.message.fallback) : state.text;
      node.hidden = !message;
      node.replaceChildren(message);
      if (state.text && state.epoch >= 0) {
        const detail = document.createElement("button");
        detail.type = "button";
        detail.className = "text-action";
        detail.textContent = text("display.details", "Details");
        detail.addEventListener("click", () => root.petApi.openPetDisplayNoticeDetails().catch(() => {}));
        node.append(" ", detail);
      }
    };
    if (root.PetI18n) root.petApi.onLanguageChanged?.(snapshot => {
      root.PetI18n.loadSnapshot(snapshot);
      render(displayed);
    });
    bindDisplayNotice(root.petApi, render).catch(() => {
      if (!displayed.text) render({ unavailable: true, text: "" });
    });
  }
})(globalThis);
