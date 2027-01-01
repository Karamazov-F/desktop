(function () {
  "use strict";
  const api = window.petApi;
  const root = document.getElementById("food-dock");
  if (!root || !api.onFoodBag) return;
  root.innerHTML = `
    <div class="food-gain" aria-live="polite" hidden><img alt="">+1</div>
    <button class="food-control" type="button" aria-expanded="false" aria-controls="food-bag">
      <img src="../assets/props/food/fish_rice_ball.png" alt=""><i class="food-dot" aria-hidden="true" hidden></i>
    </button>
    <section id="food-bag" class="food-bag" aria-labelledby="food-bag-title" hidden>
      <h2 id="food-bag-title"></h2><div class="food-items"></div>
      <div class="food-tooltip" role="tooltip" hidden><strong></strong><span></span></div>
    </section>`;
  const find = selector => root.querySelector(selector);
  const button = find(".food-control"), bag = find(".food-bag"), items = find(".food-items");
  const heading = find("#food-bag-title"), tip = find(".food-tooltip"), title = tip.firstElementChild, description = title.nextElementSibling;
  const dot = find(".food-dot"), gain = find(".food-gain"), ghost = document.createElement("img");
  ghost.className = "food-drag-image";
  ghost.alt = "";
  ghost.hidden = true;
  document.body.append(ghost);
  const slots = new Map();
  let state = {}, visible = false, drag = null, boxes = [], rects = [], gainTimer = 0, shownDrop = null;
  const waitsForState = root.dataset?.surface === "wallpaper";
  let ready = !waitsForState, request = 0;
  let stop = null, wallpaperReturn = null;
  let reportedBag = "", bagSize = null, wallpaperAnchor = null;
  const icon = item => "../assets/props/" + item.icon;
  const inside = (box, x, y) => box && x >= box.left && x < box.right && y >= box.top && y < box.bottom;
  const edges = ({ x, y, width, height }) => ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height });
  const updateBoxes = (measurePanel = false, placement) => {
    // Wallpaper supplies the anchor from its layout, including on the first hover.
    const anchor = !root.hidden && (waitsForState ? wallpaperAnchor : placement || button.getBoundingClientRect());
    if (bag.hidden) bagSize = null;
    else if (measurePanel || !waitsForState) bagSize = { width: bag.offsetWidth, height: bag.offsetHeight };
    let panel = null;
    if (anchor && bagSize) {
      const { width, height } = bagSize;
      const preferRight = pages && root.dataset.rightOfPet && anchor.right + width + 22 <= innerWidth;
      const side = !preferRight && anchor.left - width - 10 >= 12 ? anchor.left - width - 10 : anchor.right + 10;
      const x = Math.max(12, Math.min(innerWidth - width - 12, side));
      bag.style.setProperty("--bag-x", `${x}px`);
      const y = Math.max(12, Math.min(innerHeight - height - 12, anchor.bottom - height));
      bag.style.setProperty("--bag-y", `${y}px`);
      bag.toggleAttribute("data-tip-below", y < 100 && innerHeight - y - height > y);
      panel = waitsForState ? edges({ x, y, width, height }) : bag.getBoundingClientRect();
    }
    // During play the stage supplies the exact CSS position. Keep the stop
    // hit box beside the trigger but out of the return target list.
    let stopBox = null;
    if (anchor && stop && !stop.hidden) {
      const offset = window.PlayMotion.stopOffset(anchor.y);
      stop.style.top = offset + "px";
      stopBox = edges({ x: anchor.x, y: anchor.y + offset, width: 48, height: 48 });
    }
    boxes = anchor ? [anchor, stopBox, panel] : [];
    rects = window.BagReturn.targets(anchor, panel);
    if (!waitsForState || !state.bagReturnEnabled || (!state.nest?.deployed && !state.active)) { reportedBag = ""; return; }
    const key = JSON.stringify([state.packRevision, state.epoch, rects]);
    if (key === reportedBag) return;
    reportedBag = key;
    void api.foodWorldEvent({ type: "bag-bounds", packRevision: state.packRevision, epoch: state.epoch, rects }).catch(() => {});
  };
  const report = (measurePanel = true) => { updateBoxes(measurePanel); window.dispatchEvent(new Event("food-dock-changed")); };
  const allowed = item => state.desktopAllowed && (item.kind === "nest" ? !item.deployed : state.writable && !state.active && item.count !== 0);
  let pages, source, closeButton, tabList, current = "food";
  const canOpen = () => state.desktopAllowed || !!state.tabs;
  function showSource() {
    const text = current === "food" ? state.tabs?.foodSource : current === "toys" ? state.tabs?.toysSource : "";
    source.textContent = text || "";
    source.hidden = !text;
  }
  function selectPage(key) {
    if (pages.get(key).tab.hidden) return;
    current = key;
    showSource();
    tip.hidden = true;
    for (const [id, { tab, panel }] of pages) {
      panel.hidden = id !== key;
      tab.setAttribute("aria-selected", String(id === key));
      tab.tabIndex = id === key ? 0 : -1;
    }
  }
  function createPages() {
    pages = new Map();
    heading.hidden = true;
    tabList = document.createElement("div");
    tabList.className = "bag-tabs";
    tabList.setAttribute("role", "tablist");
    for (const key of ["food", "toys", "plants"]) {
      const tab = document.createElement("button"), panel = key === "food" ? items : document.createElement("div");
      tab.type = "button";
      tab.id = "bag-tab-" + key;
      panel.id = "bag-page-" + key;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", panel.id);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      tab.addEventListener("click", () => { selectPage(key); report(); });
      tab.addEventListener("keydown", event => {
        const keys = [...pages.keys()].filter(id => !pages.get(id).tab.hidden), i = keys.indexOf(key);
        const step = document.documentElement.dir === "rtl" ? -1 : 1, n = keys.length;
        const target = { ArrowRight: (i + n + step) % n, ArrowLeft: (i + n - step) % n, Home: 0, End: n - 1 }[event.key];
        if (!Number.isInteger(target)) return;
        event.preventDefault();
        const next = pages.get(keys[target]).tab;
        next.focus();
        next.click();
      });
      pages.set(key, { tab, panel });
      tabList.append(tab);
      if (key !== "food") bag.append(panel);
    }
    closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "bag-close";
    closeButton.textContent = "×";
    closeButton.addEventListener("click", () => open(false));
    bag.prepend(tabList, closeButton);
    source = document.createElement("div");
    source.className = "bag-source";
    bag.append(source);
    selectPage(current);
  }
  function labelPages(tabs) {
    if (!pages) createPages();
    const style = tabs.shared ? "shared" : "mochi";
    if (root.dataset.backpack !== style) {
      root.dataset.backpack = style;
      button.firstElementChild.src = tabs.shared ? "./pet-backpack.svg" : "./mochi-backpack.svg";
    }
    showSource();
    tabList.setAttribute("aria-label", tabs.bag);
    closeButton.title = tabs.close;
    closeButton.setAttribute("aria-label", tabs.close);
    heading.textContent = button.title = tabs.bag;
    button.setAttribute("aria-label", tabs.bag);
    button.setAttribute("aria-disabled", "false");
    for (const [id, { tab, panel }] of pages) {
      tab.hidden = !tabs[id];
      tab.textContent = tabs[id] || "";
      if (id !== "food" && !panel.childElementCount) panel.textContent = waitsForState ? tabs.guide : tabs.unavailable;
    }
    if (pages.get(current).tab.hidden) {
      const focus = document.activeElement === pages.get(current).tab;
      selectPage("toys");
      if (focus) pages.get("toys").tab.focus();
    }
  }
  function open(toggle) {
    if (bag.hidden === !toggle) return;
    bag.hidden = !toggle;
    button.setAttribute("aria-expanded", String(toggle));
    tip.hidden = true;
    if (state.tabs || pages) window.dispatchEvent(new Event("backpack-toggle"));
    report();
  }
  function loadState(next, measurePanel = true) {
    if (!next) return;
    if (state.packRevision !== next.packRevision && pages) {
      open(false);
      tip.hidden = true;
      if (next.tabs) current = next.tabs.food ? "food" : "toys";
    }
    if (drag && (drag.packRevision !== next.packRevision || drag.epoch !== next.epoch ||
        !next.desktopAllowed || (drag.item.kind === "nest" ? next.nest?.deployed : !next.writable || next.active))) cancel();
    state = next;
    // The stage owns pointer capture even when the visible bag is on the
    // wallpaper. Here we only mirror the authenticated hold for feedback.
    if (waitsForState && next.returningFood) {
      if (!wallpaperReturn) {
        open(false);
        wallpaperReturn = beginReturn(false);
      }
    } else if (wallpaperReturn) {
      wallpaperReturn.finish();
      wallpaperReturn = null;
    }
    const hidden = !visible || !ready || !state.enabled;
    root.hidden = hidden;
    if (hidden || !canOpen()) { cancel(); open(false); }
    if (state.labels) {
      button.setAttribute("aria-label", state.labels.feed);
      button.setAttribute("aria-disabled", String(!state.desktopAllowed));
      button.title = state.desktopAllowed ? state.labels.feed : state.labels.desktopOff;
      heading.textContent = state.labels.bag;
    }
    if (state.tabs) {
      labelPages(state.tabs);
      if (pages.get(current).panel.hidden) selectPage(current);
    }
    if (pages) for (const [id, slot] of slots) slot.node.hidden = id === "nest" ? !next.nest : !next.items?.length;
    else slots.get("nest")?.node.toggleAttribute("hidden", !next.nest);
    for (const item of [...(next.items || []), ...(next.nest ? [next.nest] : [])]) {
      const slot = slots.get(item.id) || addSlot(item);
      slot.item = item;
      slot.node.setAttribute("aria-label", item.name);
      slot.node.setAttribute("aria-disabled", String(!allowed(item)));
      slot.count.hidden = item.count === null;
      slot.count.textContent = item.count ?? "";
    }
    dot.hidden = !state.drop;
    report(measurePanel);
  }
  function addSlot(item) {
    const node = document.createElement("button"), image = document.createElement("img"), count = document.createElement("small");
    node.type = "button";
    node.className = "food-slot";
    node.style.setProperty("--food-rarity-color", window.PetFoodRarity.dockBorder(item.rarity));
    image.alt = "";
    image.draggable = false;
    image.src = icon(item);
    node.append(image, count);
    items.append(node);
    const slot = { node, count, item };
    slots.set(item.id, slot);
    const describe = () => {
      title.textContent = slot.item.name;
      description.textContent = slot.item.description;
      tip.hidden = Boolean(drag);
    };
    for (const event of ["pointerenter", "focus"]) node.addEventListener(event, describe);
    for (const event of ["pointerleave", "blur"]) node.addEventListener(event, () => { tip.hidden = true; });
    node.addEventListener("pointerdown", event => {
      if (event.button !== 0 || node.hidden || drag || !allowed(slot.item)) return;
      event.preventDefault();
      const { packRevision, epoch } = state;
      drag = { id: event.pointerId, node, item: slot.item, packRevision, epoch, returning: beginReturn(true), samples: [], point: null };
      ghost.src = icon(slot.item);
      ghost.hidden = false;
      tip.hidden = true;
      track(event);
      try { node.setPointerCapture(event.pointerId); } catch { cancel(); }
    });
    return slot;
  }
  window.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    if (!(event.buttons & 1)) { cancel(); return; }
    track(event, false);
    drag.frame ??= requestAnimationFrame(paintDrag);
  });
  window.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId || event.button !== 0) return;
    track(event, false);
    const current = drag, { clientX, clientY, screenX: x, screenY: y } = event;
    const speed = window.PetPhysics.releaseVelocity(current.samples, performance.now());
    const result = finish({ x: clientX, y: clientY });
    if (!allowed(current.item) || result !== "place") return;
    void api.foodWorldEvent({ type: current.item.kind === "nest" ? "nest-place" : "throw", item: current.item.id, packRevision: current.packRevision,
      epoch: current.epoch, x, y, ...speed }).catch(() => {});
  });
  for (const type of ["pointercancel", "lostpointercapture"])
    window.addEventListener(type, event => { if (drag?.id === event.pointerId) cancel(); });
  root.addEventListener("dragstart", event => event.preventDefault());
  function track(event, paint = true) {
    const now = performance.now(), { clientX: x, clientY: y } = event, last = drag.point;
    if (last && last.x === x && last.y === y) return;
    if (last) drag.samples.push({ t: now, dt: (now - last.t) / 1000, dx: x - last.x, dy: y - last.y });
    while (drag.samples[0] && now - drag.samples[0].t > 120) drag.samples.shift();
    drag.point = { t: now, x, y };
    if (paint) paintDrag();
  }
  function paintDrag() {
    drag.frame = null;
    const { x, y } = drag.point;
    drag.returning.move(drag.point);
    ghost.style.transform = `translate(${x - 21}px,${y - 21}px)`;
  }
  let localHint = null, externalHint = null;
  function paintHint() {
    const hint = externalHint || localHint;
    if (hint) root.dataset.nestReturn = hint.over ? "over" : "ready";
    else delete root.dataset.nestReturn;
  }
  function beginReturn(fromBag) {
    return window.BagReturn.begin({
      fromBag, read: () => rects,
      hint(value) {
        // Keep the open panel as a cancel target for an unissued item.
        if (!fromBag || pages) {
          localHint = value;
          paintHint();
        }
      },
    });
  }
  function cancel() { finish(); }
  function finish(point) {
    if (!drag) return;
    const { node, id, returning } = drag;
    if (drag.frame != null) cancelAnimationFrame(drag.frame);
    drag = null;
    const result = returning.finish(point);
    ghost.hidden = true;
    if (node.hasPointerCapture(id)) node.releasePointerCapture(id);
    if (waitsForState) window.dispatchEvent(new Event("food-dock-changed"));
    return result;
  }
  button.addEventListener("click", () => { if (canOpen()) open(bag.hidden); });
  window.addEventListener("resize", () => report());
  window.addEventListener("blur", cancel);
  root.addEventListener("keydown", event => { if (event.key === "Escape" && (bag.hidden === false || drag || !pages)) { event.stopPropagation(); cancel(); open(false); button.focus(); } });
  const FOOD_BAG_TIMEOUT_MS = 5000;
  function refreshState() {
    const ticket = ++request;
    let timeoutId = null;
    const finish = next => {
      if (timeoutId !== null) { clearTimeout(timeoutId); timeoutId = null; }
      if (ticket !== request || (!visible && !waitsForState)) return;
      ready = true;
      loadState(next || { enabled: false });
    };
    if (api.getFoodBag) {
      // The timeout unblocks rendering while this request can still supply fresh state.
      timeoutId = setTimeout(() => finish(null), FOOD_BAG_TIMEOUT_MS);
      void api.getFoodBag().then(next => {
        if (next || timeoutId !== null) finish(next);
      }, () => { if (timeoutId !== null) finish(null); });
    } else finish(null);
  }
  api.onFoodBag(next => {
    if (!next) return;
    request++;
    if (visible) ready = true;
    if (next.open && next.tabs) {
      ready = true;
      window.dispatchEvent(new Event("backpack-request"));
    }
    loadState(next);
    if (next.open && next.tabs && !root.hidden) open(true);
  });
  api.onLanguageChanged?.(() => { if (visible) refreshState(); });
  window.petFoodDock = {
    close: () => open(false),
    showStop(node, on) {
      if (!stop) { stop = node; root.append(stop); }
      if (node.hidden === !on) return;
      node.hidden = !on;
      report(false);
    },
    get expanded() { return !!pages && !bag.hidden; },
    playPages() {
      if (!pages) createPages();
      return { toys: pages.get("toys").panel, plants: pages.get("plants").panel };
    },
    setNestReturnHint(hint) {
      externalHint = hint;
      if (hint) open(false);
      paintHint();
    },
    setVisible(on) {
      if (visible === on) return;
      visible = on;
      if (!on) wallpaperAnchor = null;
      loadState(state, false);
      if (on && (!waitsForState || !ready)) refreshState();
      if (!on) { clearTimeout(gainTimer); gain.hidden = true; }
    },
    reset() {
      request++;
      ready = !waitsForState;
      wallpaperAnchor = null;
      loadState({});
    },
    hit(x, y) { return boxes.some(box => inside(box, x, y)); },
    beginReturn,
    refreshGeometry(placement) {
      if (placement && waitsForState) wallpaperAnchor = edges(placement);
      updateBoxes(false, !waitsForState && placement ? edges(placement) : null);
    },
    get returningFood() { return !!wallpaperReturn; },
    moveReturn(point) { wallpaperReturn?.move(point); },
    get dragging() { return Boolean(drag); },
    get ready() { return ready; },
    get visible() { return !root.hidden; },
    revealDrop() {
      const drop = state.drop;
      if (root.hidden || !drop || drop.id === shownDrop) return;
      shownDrop = drop.id;
      gain.firstElementChild.src = icon(drop.item);
      gain.firstElementChild.alt = drop.item.name;
      gain.hidden = false;
      clearTimeout(gainTimer);
      gainTimer = setTimeout(() => { gain.hidden = true; }, 2000);
      void api.foodWorldEvent({ type: "ack", id: drop.id }).catch(() => {});
    },
  };
})();
