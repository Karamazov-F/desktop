"use strict";
window.createPlayShelf = function ({ send, begin, single }) {
  const art = window.PlayArt, { t } = window.PetI18n;
  const names = {
    ball: ["play.ball.basic", "play.ball.tennis", "play.ball.melon", "play.ball.planet", "play.ball.crystal"],
    wand: ["play.wand.basic", "play.wand.sakura", "play.wand.stars", "play.wand.rainbow", "play.wand.snow"],
    flower: ["play.flower.sun", "play.flower.puff", "play.flower.glow", "play.flower.sakura", "play.flower.shy", "play.flower.star"],
  };
  const stages = ["play.seed", "play.sprout", "play.young", "play.bud", "play.bloom"];
  const name = (kind, i) => t(names[kind][i]);
  function el(type, text, cls) {
    const node = document.createElement(type);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function button(key, run, cls) {
    const node = el("button", t(key), cls);
    node.type = "button";
    if (run) node.addEventListener("click", event => { if (node.isConnected) run(event); });
    return node;
  }
  const dock = window.petFoodDock, { toys, plants } = dock.playPages();
  const toast = el("output", "", "play-toast");
  const stop = el("button", "", "play-stop");
  stop.type = "button";
  let pressed;
  stop.addEventListener("pointerdown", () => { pressed = state?.session; });
  stop.addEventListener("click", event => {
    if (state?.mode && (!event.detail || pressed === state.session)) send({ type: "stop" });
    pressed = null;
  });
  stop.hidden = toast.hidden = true;
  document.body.append(toast);
  let state, timer, key, page = "plants", replayFrame, inspecting;
  function note(text) {
    clearTimeout(timer);
    toast.textContent = text;
    toast.hidden = false;
    timer = setTimeout(() => { toast.hidden = true; }, 3300);
  }
  function describe() {
    const { pot, stages, flower, arrival } = state;
    if (arrival != null && inspecting !== flower) return t("play.arrived", { seed: name("flower", arrival), flower: name("flower", flower) });
    if ((!pot || inspecting !== flower) && stages.every(s => s === 4)) return t("play.all_bloomed");
    if (pot && stages[flower] === 4 && (inspecting === flower || stages.includes(null))) {
      const tips = [state.shared ? "play.shared.sun_turn" : "play.sun_turn", "play.puff_touch", "play.glow_touch", "play.sakura_move", "play.shy_touch", "play.star_touch"];
      return t(tips[flower]);
    }
    if (!stages.includes(null)) return t("play.all_seeds");
    if (!pot) return t(stages[flower] ? "play.rest" : state.shared ? "play.shared.grow" : "play.grow");
    if (stages[flower] === 1) return t("play.leaves");
    if (stages[flower] === 3) return t(flower === 0 ? "play.sun_bud" : "play.buds");
    return t("play.next_seed");
  }
  function show(next) {
    page = next;
    renderGarden();
    plants.scrollTop = 0;
    plants.querySelector(".garden-tools button")?.focus({ preventScroll: true });
  }
  function replay(canvas, index) {
    const start = performance.now();
    function draw(now) {
      if (!canvas.isConnected || !dock.expanded) return;
      const progress = Math.max(0, Math.min(1, (now - start) / 1750));
      art.draw(canvas, 150, c => {
        c.scale(1.24, 1.24);
        c.translate(0, 35);
        art.pot(c, index, 4, now, { progress, night: index === 2 });
      });
      if (progress < 1) replayFrame = requestAnimationFrame(draw);
    }
    replayFrame = requestAnimationFrame(draw);
  }
  function renderGarden() {
    cancelAnimationFrame(replayFrame);
    const restore = plants.contains(document.activeElement);
    plants.replaceChildren();
    if (!state) return;
    const { flower, stages: growth, pin, arrival, pot } = state;
    const pins = page === "pins", watching = page === "replay";
    const title = el("div", "", "play-caption");
    if (pins) title.append(el("b", t("play.pin_title")));
    else title.append(el("b", name("flower", flower)), el("span", t(stages[growth[flower]])));
    plants.append(title);
    const tools = el("div", "", "garden-tools");
    const back = button("play.back", () => show("plants"));
    if (watching) {
      const canvas = el("canvas", "", "garden-view");
      plants.append(canvas);
      tools.append(back, button("play.replay", () => show("replay")));
      replay(canvas, flower);
    } else {
      const row = el("div", "", "play-row");
      growth.forEach((stage, index) => {
        if (pins && stage !== 4) return;
        const locked = stage === null;
        const detail = name("flower", index) + " · " + t(locked ? "play.locked" : stages[stage]);
        const tile = el("button");
        tile.type = "button";
        tile.title = detail;
        tile.disabled = locked;
        tile.setAttribute("aria-label", (index === arrival ? t("play.new") + " · " : "") + detail);
        tile.setAttribute("aria-pressed", String(index === (pins ? pin : flower)));
        if (pins) {
          const canvas = el("canvas");
          art.draw(canvas, 46, c => { c.scale(.9, .9); art.floret(c, index, 0, true); });
          tile.append(canvas);
        } else tile.append(art.icon("flower", index, locked ? 4 : stage, state.growth?.[index]));
        if (!locked) {
          tile.append(el("span", name("flower", index)));
          tile.addEventListener("click", () => {
            if (!tile.isConnected) return;
            if (pins) return send({ type: "pin", index });
            inspecting = index;
            if (index === flower) plants.querySelector("p").textContent = describe();
            else send({ type: "choose", kind: "flower", index });
          });
        }
        if (index === arrival) tile.append(el("small", t("play.new"), "garden-new"));
        row.append(tile);
      });
      plants.append(row);
      if (pins) {
        if (pin != null) {
          const preview = el("canvas", "", "garden-view garden-preview");
          art.draw(preview, 94, c => {
            c.translate(0, 26); c.scale(.79, .79);
            art.pot(c, flower, growth[flower], 0, { pin, step: state.growth[flower] });
          });
          plants.append(preview);
        }
        tools.append(back);
        if (pin != null) tools.append(button("play.unpin", () => send({ type: "pin", index: null })));
      } else {
        plants.append(button(pot ? "play.pack" : "play.place", () => send(pot ?
          { type: "pack" } : { type: "place", x: 0.33, y: 1 }), "play-action"));
        if (growth.includes(4)) tools.append(button("play.pin", () => show("pins")));
        if (growth[flower] === 4) tools.append(button("play.replay", () => show("replay")));
      }
    }
    if (tools.childElementCount) plants.append(tools);
    if (!pins) {
      const text = el("p", describe());
      text.setAttribute("role", "status");
      plants.append(text);
    }
    if (restore) (plants.querySelector('[aria-pressed="true"]') || back).focus({ preventScroll: true });
  }
  function render() {
    dock.showStop(stop, !!state?.mode);
    stop.title = t("play.stop");
    stop.setAttribute("aria-label", stop.title);
    toys.replaceChildren();
    renderGarden();
    if (!state) return;
    for (const kind of ["ball", "wand"]) {
      const selected = state.selected[kind];
      const row = el("div", "", "play-row");
      const title = el("div", "", "play-caption");
      const hint = kind === "ball" ? "play.throw" : "play.blow";
      title.append(el("b", name(kind, selected)), el("span", t(hint)));
      names[kind].forEach((id, index) => {
        const locked = !state[kind].includes(index);
        const detail = t(id) + (locked ? " · " + t("play.locked") : "");
        const tile = el("button");
        tile.type = "button";
        tile.disabled = locked;
        tile.title = detail;
        tile.setAttribute("aria-label", detail);
        tile.setAttribute("aria-pressed", String(index === selected));
        tile.append(art.icon(kind, index));
        if (!locked) {
          tile.addEventListener("pointerdown", event => { if (tile.isConnected) begin(event, kind, false, index); });
          tile.addEventListener("click", event => {
            if (!tile.isConnected || event.detail) return;
            if (kind === "wand") single(index);
            else send({ type: "start", kind, index, x: 0.5, y: 0.5, vx: 0, vy: 0 });
          });
        }
        row.append(tile);
      });
      toys.append(title, row);
    }
    toys.append(button(state.mode ? "play.stop" : "play.cursor", () => send(state.mode ?
      { type: "stop" } : { type: "start", kind: "cursor" }), "play-action"));
  }
  function sync(next, keepOpen = false) {
    if (!next || (!keepOpen && next.mode && next.session !== state?.session) ||
        (next.drop && !state?.pot)) dock.close();
    if (!next) toast.hidden = true;
    if (!next || next.flower !== state?.flower || next.owner?.roleId !== state?.owner?.roleId) page = "plants";
    if (!next || next.owner?.roleId !== state?.owner?.roleId || next.change) inspecting = null;
    state = next;
    if (next?.gifts?.length) note(next.gifts.map(({ kind, index }) =>
      t("play.new_toy", { name: name(kind, index) })).join("   "));
    const nextKey = JSON.stringify([next?.owner?.roleId, next?.roleRevision, next?.session, next?.mode, next?.ball,
      next?.wand, next?.selected, next?.flower, next?.stages, next?.growth, next?.pin, next?.arrival, !!next?.pot]);
    if (key !== nextKey) { key = nextKey; render(); }
  }
  window.addEventListener("backpack-toggle", () => {
    if (!dock.expanded && (page !== "plants" || inspecting != null)) {
      inspecting = null;
      page = "plants";
      renderGarden();
    }
  });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
      if (dock.expanded) dock.close();
      else if (state?.mode) send({ type: "stop" });
    }
  });
  window.PetI18n.bindDom(render);
  return { sync, note };
};
