"use strict";
(() => {
  const panel = document.getElementById("panel"), bar = document.getElementById("bar"), content = document.getElementById("content");
  const t = (key, params) => window.PetI18n.t(key, params);
  const cardName = card => card.nameLabel === undefined ? card.name : window.TarotText.cardName(card.nameLabel, t);
  const close = () => window.petApi.closeDailyCard().catch(error => console.warn("Daily card did not close", error));
  document.getElementById("close").addEventListener("click", close);
  document.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); close(); }
  });
  let revision = 0, paint = Promise.resolve(false), presentationSerial = 0, labels = null;
  function element(tag, cls, text) {
    const node = document.createElement(tag); node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function measure() {
    if (!revision) return;
    // Only the content below the fixed header scrolls; ask for the natural
    // height (header + full content + the panel's 1px border on both edges).
    const height = Math.min(100000, Math.ceil(bar.offsetHeight + content.scrollHeight + panel.offsetHeight - panel.clientHeight));
    window.petApi.resizeDailyCard({ revision, height }).catch(error => console.warn("Daily card size was not updated", error));
  }
  const orientation = card => t(card.reversed ? "daily.reversed" : "daily.upright");
  function relabel() {
    if (!labels) return;
    const { card, name, direction, view } = labels;
    const label = cardName(card);
    direction.textContent = orientation(card);
    name.textContent = label;
    view.setAttribute("aria-label", label);
  }
  new ResizeObserver(measure).observe(content);
  window.PetI18n.bindDom(relabel);
  window.petApi.onDailyCard(payload => {
    const serial = ++presentationSerial;
    if (payload.resume && payload.revision === revision) {
      paint.then(painted => { if (painted && serial === presentationSerial) window.PetChatPresentation.ack(payload.proof); });
      return;
    }
    revision = payload.revision;
    const current = revision, card = payload.card, ns = "http://www.w3.org/2000/svg";
    const figure = element("figure", "card"), flip = element("div", "flip");
    const back = element("div", "back"), face = element("div", card.reversed ? "front reversed" : "front");
    back.append(element("i", "field")); back.setAttribute("aria-hidden", "true");
    const view = document.createElementNS(ns, "svg"), image = document.createElementNS(ns, "image");
    view.setAttribute("viewBox", window.TarotArtView[card.id].join(" "));
    view.setAttribute("role", "img");
    image.setAttribute("href", `./assets/tarot-rws/${card.id}.jpg`);
    image.setAttribute("width", "640"); image.setAttribute("height", "1104");
    view.append(image); face.append(view); flip.append(back, face);
    const caption = element("figcaption", "caption");
    const name = element("strong", "name"), direction = element("span", "orientation");
    labels = { card, name, direction, view };
    relabel();
    caption.append(name, direction);
    figure.append(flip, caption);
    // Each line of the reading becomes its own paragraph; blank lines are only separators.
    const paragraphs = String(payload.text).split(/\s*\n\s*/).filter(Boolean).map(text => element("p", "daily-reading", text));
    content.replaceChildren(figure, element("h1", "title", payload.title), ...paragraphs);
    content.scrollTop = 0; measure();
    // Wait for the actual image and flip, then use the same paint ACK as stage.
    const loaded = new Image(); loaded.src = `./assets/tarot-rws/${card.id}.jpg`;
    paint = loaded.decode().then(() => Promise.all(content.getAnimations({ subtree: true }).map(animation => animation.finished)))
      .then(() => true)
      .catch(error => { console.warn("Daily card face was not painted", error); return false; });
    paint.then(painted => { if (painted && current === revision && serial === presentationSerial) window.PetChatPresentation.ack(payload.proof); });
  });
})();
