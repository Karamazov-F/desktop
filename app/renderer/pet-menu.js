const wrap = document.getElementById("wrap");
const menu = document.getElementById("menu");
const items = document.getElementById("items");
const footer = document.getElementById("menu-footer");
const sub = document.getElementById("sub");
const subPanel = document.getElementById("sub-panel");
const status = document.getElementById("menu-status");
let revision = 0, refreshToken = 0, parentButton = null;
const t = (key, params) => PetI18n.t(key, params);
function reportMenuPanels() {
  if (!window.petApi.reportControlPanels) return;
  window.petApi.reportControlPanels((sub.hidden ? [menu] : [menu, subPanel]).map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height, 15];
  }).filter(b => b[2] && b[3]));
}
if (typeof ResizeObserver === "function") {
  const panels = new ResizeObserver(reportMenuPanels);
  panels.observe(menu);
  panels.observe(subPanel);
}
let repaintStatus;
function showStatus(text, key, reasonKey) {
  repaintStatus = key ? () => {
    status.textContent = t(key, reasonKey ? { reason: t(reasonKey) } : undefined);
  } : null;
  if (repaintStatus) repaintStatus();
  else status.textContent = text;
}
// Pages only need the snapshot for their own fixed text; the menu items arrive already translated.
let receivedLanguage = false;
const localeReady = (async () => {
  try {
    const snapshot = await window.petApi.getLocale();
    if (!receivedLanguage) { PetI18n.loadSnapshot(snapshot); PetI18n.applyDom(); }
  } catch (_) { /* zh.js already loaded the Chinese table; the page keeps showing it */ }
})();
PetI18n.applyDom();
window.petApi.onLanguageChanged(snapshot => {
  receivedLanguage = true;
  PetI18n.loadSnapshot(snapshot);
  PetI18n.applyDom();
  repaintStatus?.();
});

function icon(name) {
  const shape = document.createElement("span");
  shape.className = "icon";
  shape.setAttribute("aria-hidden", "true");
  if (name) shape.style.maskImage = 'url("./menu-icons/' + name + '.svg")';
  return shape;
}
function buttons(panel) {
  const rows = [...panel.querySelectorAll(".item")];
  if (panel === items) rows.push(...footer.querySelectorAll(".item"));
  return rows;
}
function clearItems() {
  items.replaceChildren();
  footer.replaceChildren();
}
function focusButton(button, panel = items) {
  for (const other of buttons(panel)) other.tabIndex = other === button ? 0 : -1;
  button?.focus();
  button?.scrollIntoView?.({ block: "nearest" });
}
async function send(id) {
  try {
    const result = await window.petApi.petMenuCommand({ id, revision });
    if (result?.ok === false) showStatus(result.error, result.errorKey, result.errorReasonKey);
    if (result?.setup) {
      closeSub();
      const message = document.createElement("span");
      status.replaceChildren(message);
      const actions = [["model-setup", "menu.setup_go"], ["close", "menu.setup_later"]].map(([id, labelKey]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "setup-action";
        button.onclick = () => void send(id);
        status.append(button);
        return { button, labelKey };
      });
      repaintStatus = () => {
        message.textContent = result.setupKey ? PetI18n.tOr(result.setupKey, undefined, result.setup) : result.setup;
        for (const { button, labelKey } of actions) button.textContent = t(labelKey);
      };
      repaintStatus();
      status.querySelector("button:last-child")?.focus();
    }
  } catch (_) { showStatus("", "menu.action_failed"); }
}
function closeSub({ focus = false } = {}) {
  if (focus) focusButton(parentButton);
  parentButton?.setAttribute("aria-expanded", "false");
  parentButton = null;
  if (!sub.hidden) {
    sub.hidden = true;
    reportMenuPanels();
  }
}
function openSub(button, item, focus) {
  if (parentButton !== button) {
    closeSub();
    parentButton = button;
    subPanel.setAttribute("aria-label", item.label);
    subPanel.replaceChildren();
    render(subPanel, item.children);
    sub.hidden = false;
    button.setAttribute("aria-expanded", "true");
    const top = button.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
    sub.style.top = Math.max(6, Math.min(top, innerHeight - sub.offsetHeight - 6)) + "px";
  }
  reportMenuPanels();
  if (focus) focusButton(buttons(subPanel)[0], subPanel);
}
function render(panel, entries) {
  for (const item of entries) {
    const target = panel === items && item.id === "quit" ? footer : panel;
    if (item.divider) {
      const divider = document.createElement("div");
      divider.className = "divider";
      divider.setAttribute("role", "separator");
      target.append(divider);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "item";
    button.setAttribute("role", item.selected == null ? "menuitem" : "menuitemradio");
    if (item.selected != null) button.setAttribute("aria-checked", item.selected);
    button.tabIndex = -1;
    button.dataset.id = item.id;
    if (item.reason) button.setAttribute("aria-disabled", "true");
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = item.label;
    if (item.reason) {
      const reason = document.createElement("small");
      reason.textContent = item.reason;
      label.append(reason);
    }
    button.append(icon(item.icon), label);
    if (item.children) {
      button.setAttribute("aria-haspopup", "menu");
      button.setAttribute("aria-controls", "sub-panel");
      button.setAttribute("aria-expanded", "false");
      button.append(icon(wrap.dataset.side === "right" ? "chevron-left" : "chevron-right"));
    } else if (item.shortcut) {
      const hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = item.shortcut;
      button.append(hint);
    }
    button.onclick = () => {
      if (item.reason) return;
      if (item.children) openSub(button, item, true);
      else void send(item.id);
    };
    if (panel === items) button.onmouseenter = () => {
      if (item.children) openSub(button, item, false); else closeSub();
    };
    target.append(button);
  }
}

wrap.addEventListener("mouseleave", () => { if (!sub.contains(document.activeElement)) closeSub(); });
wrap.addEventListener("pointerdown", event => { if (event.target === wrap) void send("close"); });
document.addEventListener("keydown", event => {
  const active = document.activeElement, inSub = subPanel.contains(active), panel = inSub ? subPanel : items;
  const rows = buttons(panel), index = rows.indexOf(active);
  const opensLeft = wrap.dataset.side === "right";
  if (event.key === "Escape" || (event.key === (opensLeft ? "ArrowRight" : "ArrowLeft") && inSub)) {
    event.preventDefault();
    if (parentButton) closeSub({ focus: true }); else void send("close");
  } else if (event.key === (opensLeft ? "ArrowLeft" : "ArrowRight") && active?.hasAttribute("aria-haspopup")) {
    event.preventDefault();
    active.click();
  } else if (event.key === "Tab") {
    event.preventDefault();
    void send("close");
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && rows.length) {
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 :
      index < 0 ? (event.key === "ArrowUp" ? rows.length - 1 : 0) :
      (index + (event.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length;
    if (!inSub && rows[next] !== parentButton) closeSub();
    focusButton(rows[next], panel);
  }
});

async function init(focus, preserveStatus = false) {
  const token = ++refreshToken;
  const activeId = document.activeElement?.dataset.id;
  try {
    const data = await window.petApi.getPetMenu();
    if (token !== refreshToken) return;
    closeSub();
    revision = data.revision;
    wrap.dataset.side = data.placement?.side || "";
    wrap.dataset.edge = data.placement?.edge || "";
    clearItems();
    if (!preserveStatus || !repaintStatus) showStatus("");
    document.getElementById("pet-name").textContent = data.name || "";
    const context = document.getElementById("pet-context");
    context.textContent = data.context || "";
    context.hidden = !data.context;
    render(items, data.items);
    const rows = buttons(items);
    const first = rows.find(row => row.dataset.id === activeId) || rows[0];
    if (first && focus && !status.contains(document.activeElement)) focusButton(first);
    else if (first) first.tabIndex = 0;
  } catch (_) {
    if (token !== refreshToken) return;
    closeSub();
    clearItems();
    showStatus("", "menu.load_failed");
  }
}
let refresh = localeReady.then(() => init(false));
window.petApi.onPetMenuRefresh(preserveStatus => { refresh = init(true, preserveStatus); });
window.petApi.onControlPrepare(async id => {
  await refresh;
  reportMenuPanels();
  requestAnimationFrame(() => requestAnimationFrame(() => window.petApi.controlPainted(id)));
});
