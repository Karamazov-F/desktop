const api = window.petApi, scene = document.getElementById("scene"), theatre = document.getElementById("theatre");
const noticeLine = document.getElementById("notice");
const t = (key, params) => window.PetI18n.t(key, params);
const cardName = card => card.nameLabel === undefined ? card.name : window.TarotText.cardName(card.nameLabel, t);
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
// 问题上限与主进程共用 lib/tarot-question.js；450 字起才显示计数，超出时不截断，只拦下「开始」。
const { MAX: QUESTION_MAX, SHOW_COUNT: QUESTION_SHOW_COUNT, length: questionLength } = window.TarotQuestion;
let snapshot, busy = false, closing = false, mixingUntil = 0, drawTimer;
let shown = -1, active = -1, overall = false, turning = false, draft, scrollLeft = 0, focusAfterDraw = null;
let captionScroll = 0, captionSync = null;
const recommendations = window.TarotQuestions.sample();
const transfers = new Set();
const positions = () => snapshot.spread === "single" ? [t("tarot.position.focus")]
  : [t("tarot.position.current"), t("tarot.position.obstacle"), t("tarot.position.advice")];
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
function button(text, fn, cls = "", disabled = false) { const n = el("button", cls, text); n.type = "button"; n.disabled = disabled; n.onclick = fn; return n; }
function back(tag = "div", cls = "") {
  const n = el(tag, `back ${cls}`.trim()); if (tag === "button") n.type = "button";
  n.append(el("i", "field")); return n;
}
function notice(message, kind) {
  noticeLine.textContent = message || "";
  if (kind) noticeLine.dataset.kind = kind; else delete noticeLine.dataset.kind;
}
function apply(next) {
  if (!next || closing) return;
  if (snapshot?.sessionId === next.sessionId && next.revision < snapshot.revision) return;
  if (snapshot && snapshot.sessionId !== next.sessionId) { cancelTransfers(); shown = active = -1; overall = false; draft = null; scrollLeft = 0; captionScroll = 0; }
  snapshot = next; schedule();
}
function schedule() {
  clearTimeout(drawTimer); const remaining = mixingUntil - performance.now();
  if (remaining > 0) drawTimer = setTimeout(schedule, Math.ceil(remaining) + 1); else if (!transfers.size) render();
}
async function command(action, args = {}) {
  if (busy || !snapshot) return false;
  const owner = snapshot.sessionId;
  busy = true; notice("");
  try {
    const reply = await api.tarotCommand({ sessionId: snapshot.sessionId, revision: snapshot.revision,
      commandId: crypto.randomUUID(), action, args });
    if (closing || snapshot?.sessionId !== owner) return false;
    if (!reply?.ok) { if (reply?.snapshot) apply(reply.snapshot); notice(reply?.error || t("tarot.error.command")); return false; }
    apply(reply.snapshot); return true;
  } catch (_) { if (!closing && snapshot?.sessionId === owner) notice(t("tarot.error.disconnected")); return false; }
  finally { busy = false; }
}
function requestClose() { closing = true; clearTimeout(drawTimer); cancelTransfers(); api.closeTarot(); }
function arrow() {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), path = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 16 10"); svg.setAttribute("aria-hidden", "true");
  path.setAttribute("d", "M0 5h14M10 1l4 4-4 4"); svg.append(path); return svg;
}
function spreadButton(value, n, label, hint, choices) {
  const b = button("", () => { draft.spread = value; choices.querySelectorAll(".spread").forEach(node => node.setAttribute("aria-pressed", String(node === b))); }, "spread");
  b.dataset.spread = value; b.setAttribute("aria-pressed", String(draft.spread === value));
  const glyph = el("span", "glyph"); for (let i = 0; i < n; i++) glyph.append(el("i"));
  const text = el("span", "spread-text"); text.append(el("b", "", t(label)), el("small", "", t(hint)));
  b.append(glyph, text); return b;
}
function consent() {
  draft ||= { question: snapshot.question, spread: snapshot.spread };
  const opening = el("div", "opening"), deck = el("div", "deck"); deck.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 4; i++) deck.append(back("div", "deck-card"));
  const form = el("form", "opening-form"), label = el("label", "question-label", t("tarot.question.label"));
  label.htmlFor = "question";
  const field = el("div", "question-field"), input = el("textarea", "question"), count = el("span", "question-count");
  input.id = "question"; input.rows = 2; input.value = draft.question; input.setAttribute("aria-label", t("tarot.question.aria"));
  count.setAttribute("aria-live", "polite"); count.hidden = true; field.append(input, count);
  // 输入框固定两行高：光标在末尾时跟到最后一行；计数和超限提示随字数即时更新。
  const fit = () => {
    const atEnd = document.activeElement !== input || input.selectionStart === input.value.length;
    if (input.scrollHeight > input.clientHeight && atEnd) input.scrollTop = input.scrollHeight;
    const n = questionLength(input.value), over = n - QUESTION_MAX;
    count.hidden = n < QUESTION_SHOW_COUNT; count.classList.toggle("over", over > 0);
    count.textContent = over > 0 ? t("tarot.question.over", { over }) : t("tarot.question.count", { count: n, max: QUESTION_MAX });
    if (over <= 0 && noticeLine.dataset.kind === "limit") notice("");
  };
  input.oninput = () => { draft.question = input.value; fit(); };
  const list = el("div", "recommendations");
  recommendations.forEach(key => {
    const text = t(key);
    list.append(button(text, () => { input.value = draft.question = text; input.focus(); notice(""); fit(); }, "recommendation"));
  });
  const bottom = el("div", "form-bottom"), choices = el("div", "spread-choice");
  choices.setAttribute("role", "group"); choices.setAttribute("aria-label", t("tarot.spread.aria"));
  choices.append(spreadButton("single", 1, "tarot.spread.single", "tarot.spread.single_hint", choices),
    spreadButton("three", 3, "tarot.spread.three", "tarot.spread.three_hint", choices));
  const start = button(t("tarot.start"), null, "primary"); start.type = "submit"; bottom.append(choices, start);
  form.onsubmit = event => { event.preventDefault(); begin(); };
  form.append(label, field, list, bottom); opening.append(deck, form); scene.append(opening);
  fit(); document.fonts?.ready.then(() => { if (input.isConnected) fit(); });
}
async function begin() {
  if (busy) return;
  const input = document.getElementById("question"), over = questionLength(draft.question) - QUESTION_MAX;
  if (!draft.question.trim()) { notice(t("tarot.question.empty")); input.focus(); return; }
  if (over > 0) { notice(t("tarot.question.limit", { max: QUESTION_MAX, over }), "limit"); input.focus(); return; }
  if (await command("confirm", { ...draft, reversed: false })) {
    mixingUntil = performance.now() + (reduced.matches ? 80 : 1250);
    render(); schedule();
  }
}
function mixing() {
  theatre.dataset.phase = "mixing";
  const stack = el("div", "shuffle-stack"); stack.setAttribute("aria-label", t("tarot.shuffle_aria"));
  for (let i = 0; i < 8; i++) { const card = back("div", "shuffle-card"); card.style.setProperty("--i", i); stack.append(card); }
  scene.append(stack);
}
// 顶部的问题最多两行高，更长的在这块区域内滚动；只有可滚动时才能聚焦并作为一个区域朗读。
function caption() {
  const line = el("p", "question-caption"), text = el("span", "", snapshot.question);
  line.append(text); scene.append(line);
  const sync = () => {
    if (!text.isConnected) return;
    const scrolls = text.scrollHeight > text.clientHeight + 1;
    text.classList.toggle("scrolls", scrolls);
    text.classList.toggle("at-end", text.scrollTop + text.clientHeight >= text.scrollHeight - 1);
    if (scrolls) { text.tabIndex = 0; text.setAttribute("role", "region"); text.setAttribute("aria-label", t("tarot.question.caption_aria")); }
    else { text.removeAttribute("tabindex"); text.removeAttribute("role"); text.removeAttribute("aria-label"); }
  };
  text.scrollTop = captionScroll;
  text.addEventListener("scroll", () => { captionScroll = text.scrollTop; sync(); });
  captionSync = sync; sync(); document.fonts?.ready.then(sync);
}
function face(card) {
  const frame = el("div", `front ${card.reversed ? "reversed" : ""}`.trim()), bounds = window.TarotArtView[card.id];
  if (!bounds) { notice(t("tarot.face.incomplete")); return frame; }
  const ns = "http://www.w3.org/2000/svg", view = document.createElementNS(ns, "svg"), image = document.createElementNS(ns, "image");
  view.classList.add("art-crop"); view.setAttribute("viewBox", bounds.join(" ")); view.setAttribute("preserveAspectRatio", "xMidYMid meet");
  view.setAttribute("role", "img"); view.setAttribute("aria-label", cardName(card));
  image.setAttribute("href", `assets/tarot-rws/${card.id}.jpg`); image.setAttribute("width", "640"); image.setAttribute("height", "1104");
  image.onerror = () => notice(t("tarot.face.load_failed")); view.append(image); frame.append(view); return frame;
}
function slots() {
  const row = el("div", "card-row"); row.classList.toggle("single", snapshot.spread === "single");
  positions().forEach((place, slot) => {
    const cell = el("div", `card-slot ${active === slot && !overall ? "active" : ""}`.trim()), cap = el("div", "slot-cap");
    cell.dataset.slot = slot;
    if (snapshot.phase === "result") {
      const card = snapshot.revealed[slot];
      const label = cardName(card);
      const flip = button("", () => reveal(slot), `flip-card ${slot <= shown ? "revealed" : ""}`.trim(), turning || slot > shown + 1);
      flip.setAttribute("aria-label", slot <= shown ? t("tarot.card.view", { place, name: label }) : t("tarot.card.reveal", { place }));
      const inner = el("span", "flip-inner"); inner.append(back("div", "flip-back"), face(card)); flip.append(inner); cell.append(flip);
      if (slot <= shown) {
        const name = el("span", "card-name", label);
        name.classList.toggle("on", slot === active && !overall && snapshot.spread === "three");
        cap.append(name, el("span", "position-label", place));
      } else if (slot === shown + 1 && !turning) {
        flip.classList.add("available");
        const cue = el("span", "reveal-cue", t("tarot.card.reveal_cue")); cue.setAttribute("aria-hidden", "true");
        cap.append(cue, el("span", "position-label", place));
      } else cap.append(el("span", "position-label", place));
    } else {
      const chosen = snapshot.selected.some(c => c.slot === slot);
      cell.append(chosen ? back("div", snapshot.phase === "waiting" ? "breathing" : "") : el("div", "empty-slot"));
      cap.append(el("span", "position-label", place));
    }
    cell.append(cap); row.append(cell);
  });
  return row;
}
function fan() {
  const rail = el("div", "fan-rail"), strip = el("div", "fan-strip"); rail.setAttribute("aria-label", t("tarot.fan.aria"));
  const unavailable = new Set(snapshot.selected.map(card => card.position));
  let firstAvailable = 0; while (unavailable.has(firstAvailable)) firstAvailable++;
  for (let position = 0; position < 78; position++) {
    const chosen = unavailable.has(position), card = back("button", `fan-card ${chosen ? "chosen" : ""}`.trim());
    card.dataset.pos = position; card.disabled = chosen; card.tabIndex = position === firstAvailable ? 0 : -1;
    card.setAttribute("aria-label", t("tarot.fan.card", { n: position + 1 })); card.onclick = () => select(position, card);
    card.onkeydown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault(); const direction = event.key === "ArrowLeft" || event.key === "End" ? -1 : 1;
      let next = event.key === "Home" ? 0 : event.key === "End" ? 77 : Math.max(0, Math.min(77, position + direction));
      while (unavailable.has(next) && next >= 0 && next < 78) next += direction;
      if (next < 0 || next >= 78) return;
      strip.querySelectorAll("button").forEach(n => n.tabIndex = -1); const target = strip.querySelector(`[data-pos="${next}"]`); target.tabIndex = 0; target.focus(); target.scrollIntoView({ block: "nearest", inline: "center" });
    }; strip.append(card);
  }
  let drag, suppress = false;
  rail.onpointerdown = event => { if (event.button !== 0) return; drag = { x: event.clientX, left: rail.scrollLeft }; suppress = false; };
  rail.onpointermove = event => { if (!drag) return; const dx = event.clientX - drag.x; if (Math.abs(dx) > 8) { suppress = true; rail.scrollLeft = drag.left - dx; } };
  rail.onpointerup = rail.onpointerleave = () => { drag = null; };
  rail.addEventListener("click", event => { if (suppress) { event.stopPropagation(); suppress = false; } }, true);
  rail.onwheel = event => { event.preventDefault(); rail.scrollLeft += event.deltaX || event.deltaY; };
  rail.onscroll = () => { scrollLeft = rail.scrollLeft; };
  rail.append(strip); scene.append(rail); rail.scrollLeft = scrollLeft;
  if (focusAfterDraw !== null) {
    let next = focusAfterDraw; while (unavailable.has(next)) next = (next + 1) % 78;
    const target = strip.querySelector(`[data-pos="${next}"]`); target.tabIndex = 0; target.focus(); target.scrollIntoView({ block: "nearest", inline: "center" }); focusAfterDraw = null;
  }
}
// Preserve the source's actual pose, rather than its rotated bounding box.
// Animating native dimensions keeps the border, grain and shadow identical at
// handoff; scale() would magnify those details before replacing the card.
function flightPose(node) {
  const box = node.getBoundingClientRect(), style = getComputedStyle(node);
  const matrix = new DOMMatrixReadOnly(style.transform === "none" ? undefined : style.transform);
  const [ox, oy] = style.transformOrigin.split(" ").map(Number.parseFloat);
  const width = parseFloat(style.width), height = parseFloat(style.height);
  const tx = matrix.e + ox - matrix.a * ox - matrix.c * oy;
  const ty = matrix.f + oy - matrix.b * ox - matrix.d * oy;
  const xs = [0, matrix.a * width, matrix.c * height, matrix.a * width + matrix.c * height];
  const ys = [0, matrix.b * width, matrix.d * height, matrix.b * width + matrix.d * height];
  return { left: `${box.left - tx - Math.min(...xs)}px`, top: `${box.top - ty - Math.min(...ys)}px`,
    width: `${width}px`, height: `${height}px`,
    transform: `matrix(${matrix.a},${matrix.b},${matrix.c},${matrix.d},${tx},${ty})`, boxShadow: style.boxShadow };
}
function flyToSlot(transfer, duration = 400) {
  const target = scene.querySelector(`[data-slot="${transfer.slot}"]`)?.firstElementChild;
  if (!target) return;
  const from = flightPose(transfer.node), to = target.getBoundingClientRect();
  if (transfer.animation) { transfer.animation.onfinish = null; transfer.animation.cancel(); }
  Object.assign(transfer.node.style, from);
  transfer.resolve?.(); transfer.arrived = false;
  transfer.arrival = new Promise(resolve => { transfer.resolve = resolve; });
  transfer.endsAt = performance.now() + duration;
  transfer.animation = transfer.node.animate([from, { left: `${to.left}px`, top: `${to.top}px`,
    width: `${to.width}px`, height: `${to.height}px`, transform: "none", boxShadow: transfer.restShadow }],
    { duration, easing: "cubic-bezier(.18,.65,.25,1)", fill: "forwards" });
  transfer.animation.onfinish = () => { transfer.arrived = true; transfer.resolve(); };
}
function discardTransfer(transfer) {
  transfers.delete(transfer);
  if (transfer.animation) { transfer.animation.onfinish = null; transfer.animation.cancel(); }
  transfer.source?.classList.remove("departing");
  transfer.node?.remove(); transfer.resolve?.();
}
function cancelTransfers() { for (const transfer of [...transfers]) discardTransfer(transfer); }
async function select(position, source) {
  if (busy || turning || snapshot?.phase !== "choose" || snapshot.selected.length >= positions().length || performance.now() < mixingUntil) return;
  const slot = snapshot.selected.length, target = scene.querySelector(`[data-slot="${slot}"]`)?.firstElementChild;
  if (!target || [...transfers].some(transfer => transfer.position === position)) return;
  if (source.matches(":focus-visible")) focusAfterDraw = (position + 1) % 78;
  const pose = flightPose(source);
  const transfer = { slot, position, source, owner: snapshot.sessionId, arrived: reduced.matches };
  transfers.add(transfer); source.classList.add("departing");
  if (!reduced.matches) {
    const fly = transfer.node = back("div", "flight"); fly.dataset.flightSlot = slot;
    document.body.append(fly); transfer.restShadow = getComputedStyle(fly).boxShadow;
    Object.assign(fly.style, pose);
    flyToSlot(transfer);
  }
  const accepted = await command("select", { position });
  if (!transfers.has(transfer)) return;
  if (!accepted) { discardTransfer(transfer); if (!transfers.size) schedule(); return; }
  while (transfers.has(transfer) && !transfer.arrived) await transfer.arrival;
  if (!transfers.has(transfer)) return;
  if (snapshot.sessionId !== transfer.owner) { discardTransfer(transfer); schedule(); return; }
  // Paint the settled card first, then remove its overlay in the same task.
  // Other cards may still be flying, so commit only this slot until the last
  // transfer completes; do not expose a duplicate or a blank animation frame.
  // "taken" keeps the drawn card's place in the fan until the next full render,
  // where it is removed (".chosen"), so cards still in flight keep their source.
  source.classList.add("taken");
  transfers.delete(transfer);
  const cell = scene.querySelector(`[data-slot="${slot}"]`);
  if (transfers.size) cell?.firstElementChild?.replaceWith(back());
  else schedule();
  discardTransfer(transfer);
}
async function reveal(slot) {
  if (turning) return;
  if (slot <= shown) { active = slot; overall = false; render(); return; }
  if (slot !== shown + 1) return;
  turning = true; const cell = scene.querySelector(`[data-slot="${slot}"]`), card = cell.querySelector(".flip-card");
  scene.querySelectorAll(".flip-card").forEach(n => n.disabled = true);
  card.classList.remove("available"); cell.querySelector(".reveal-cue")?.remove(); card.classList.add("illuminating");
  if (!reduced.matches) await new Promise(resolve => setTimeout(resolve, 420));
  card.classList.add("revealed");
  if (!reduced.matches) await new Promise(resolve => setTimeout(resolve, 520));
  shown = active = slot; overall = false; turning = false; render();
  scene.querySelector(".interpretation")?.focus({ preventScroll: true });
}
function interpretation() {
  const data = JSON.parse(snapshot.result), sheet = el("article", "interpretation"); sheet.tabIndex = -1;
  if (overall || snapshot.spread === "single") {
    // 牌名和位置已经在牌下方，解读区不再重复。
    if (snapshot.spread === "single") sheet.append(el("p", "", data.cards[0].text));
    else sheet.append(el("h2", "", t("tarot.overall")));
    if (snapshot.spread !== "single" || !data.cards[0].text.includes(data.summary)) sheet.append(el("p", "summary", data.summary));
    const reflection = el("p", "reflection"); reflection.append(el("i", "diamond"), el("span", "", data.reflection));
    sheet.append(el("p", "action", data.action), reflection);
  } else {
    sheet.append(el("p", "", data.cards[active].text));
    if (shown === positions().length - 1) {
      const go = button("", () => { overall = true; render(); }, "text-action");
      go.append(el("span", "", t("tarot.overall")), arrow()); sheet.append(go);
    }
  }
  return sheet;
}
function render() {
  if (!snapshot) return;
  const oldCaption = scene.querySelector(".question-caption span");
  if (oldCaption) captionScroll = oldCaption.scrollTop;
  const oldInput = document.getElementById("question");
  const keepFocus = snapshot.phase === "consent" && oldInput && document.activeElement === oldInput;
  const keepSelection = keepFocus ? [oldInput.selectionStart, oldInput.selectionEnd] : null;
  const keepLimitNotice = snapshot.phase === "consent" && noticeLine.dataset.kind === "limit";
  captionSync = null; scene.replaceChildren();
  theatre.dataset.phase = snapshot.phase; theatre.dataset.spread = snapshot.spread; theatre.classList.toggle("waiting", snapshot.phase === "waiting");
  notice(snapshot.notice || "");
  if (snapshot.phase === "consent") {
    consent();
    if (keepLimitNotice) {
      const over = questionLength(draft.question) - QUESTION_MAX;
      if (over > 0) notice(t("tarot.question.limit", { max: QUESTION_MAX, over }), "limit");
    }
    if (keepFocus) {
      const restored = document.getElementById("question");
      if (restored) {
        restored.focus({ preventScroll: true });
        if (keepSelection && keepSelection[0] != null && keepSelection[1] != null) {
          restored.setSelectionRange(keepSelection[0], keepSelection[1]);
        }
      }
    }
  }
  else if (performance.now() < mixingUntil) mixing();
  else {
    caption();
    if (snapshot.phase === "result") {
      const reading = el("div", "reading"); reading.append(slots());
      if (shown >= 0) reading.append(interpretation());
      scene.append(reading); return;
    }
    scene.append(slots());
    if (snapshot.phase === "choose") fan();
    else if (snapshot.phase === "waiting") {
      const progress = el("div", "reading-progress"); progress.setAttribute("role", "status");
      progress.setAttribute("aria-label", t("tarot.waiting_aria")); scene.append(progress);
    } else if (snapshot.phase === "error") {
      const error = el("div", "error-line"); error.append(el("span", "", snapshot.error), button(t("tarot.retry"), () => command("retry"), "retry")); scene.append(error);
    }
  }
}
window.PetI18n.bindDom(() => { if (snapshot && !transfers.size && !turning) schedule(); });
document.getElementById("close").onclick = requestClose;
document.addEventListener("keydown", event => { if (!event.isComposing && event.keyCode !== 229 && event.key === "Escape") { event.preventDefault(); requestClose(); } });
window.addEventListener("resize", () => {
  for (const transfer of transfers) {
    if (!transfer.node) continue;
    flyToSlot(transfer, Math.max(80, transfer.endsAt - performance.now()));
  }
  captionSync?.();
  if (snapshot?.phase !== "consent") schedule();
});
api.onTarotState(apply);
api.getTarot().then(reply => {
  if (!reply?.ok) { notice(reply?.error || t("tarot.error.open")); return; }
  apply(reply.snapshot);
}).catch(() => notice(t("tarot.error.connect")));
