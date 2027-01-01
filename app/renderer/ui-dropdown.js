"use strict";
// Paper UI listboxes for a choice button or an editable text field.
//
// PetDropdown.create(mount, { id, labelledBy, listLabel, onSelect }) returns a control with
//   setOptions([{ value, label, lang }], value)  replace the list (e.g. after a language change)
//   setValue(value)                              show another option, without calling onSelect
//   value()                                      the option shown
//   setDisabled(bool)                            grey out; gives focus back afterwards if it had it
//   setListLabel(text)                           accessible name of the open list
//   destroy()                                    remove the control and its document listener
// PetDropdown.iconSvg("check" | "chevron") gives the same icons for use next to the control.
// onSelect(value) runs for every pick, also when the picked option is already shown, so the
// caller can treat it as "the user acted". The control shows the pick before onSelect runs;
// to undo it the caller calls setValue.
(function (root) {
  const SVG = "http://www.w3.org/2000/svg";
  const ICONS = { chevron: "m6 9 6 6 6-6", check: "M20 6 9 17l-5-5" };
  let count = 0;

  function iconSvg(name) {
    const svg = document.createElementNS(SVG, "svg");
    for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2",
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(key, value);
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", ICONS[name]);
    svg.append(path);
    return svg;
  }
  function icon(name) {
    const holder = document.createElement("i");
    holder.append(iconSvg(name));
    return holder;
  }
  // IME composition comes first (AGENTS: input method events are let through before shortcuts).
  const composing = event => event.isComposing === true || event.keyCode === 229;

  // position-visibility only stops painting a list whose control was scrolled away, so close it:
  // otherwise it keeps the keyboard and Enter would commit a choice nobody can see.
  function scrolledAway(control, scroller) {
    if (!scroller.contains(control)) return false;
    const box = control.getBoundingClientRect();
    const clip = scroller === document ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
    return box.bottom <= clip.top || box.top >= clip.bottom;
  }
  function closeWhenScrolledAway(control, list, close) {
    const onScroll = event => { if (event.target !== list && scrolledAway(control, event.target)) close(); };
    document.addEventListener("scroll", onScroll, true);
    return () => document.removeEventListener("scroll", onScroll, true);
  }

  // A native picker has no close method and stays open on blur. It is an auto popover, so showing
  // another auto popover closes it.
  function closeNativeWhenScrolledAway() {
    document.addEventListener("scroll", event => {
      const select = document.querySelector("select.pet-dd-native:open");
      if (!select || !scrolledAway(select, event.target)) return;
      const closer = document.createElement("div");
      closer.popover = "auto";
      document.body.append(closer);
      closer.showPopover();
      closer.remove();
    }, true);
  }

  function listItem(id, text, selected, choose) {
    const item = document.createElement("li");
    item.id = id;
    item.setAttribute("role", "option");
    item.setAttribute("aria-selected", String(selected));
    const label = document.createElement("span");
    label.textContent = text;
    item.append(icon("check"), label);
    item.addEventListener("click", choose);
    return item;
  }

  function create(mount, { id, labelledBy, listLabel = "", onSelect = () => {} } = {}) {
    const listId = `pet-dd-list-${++count}`;
    const wrap = document.createElement("div");
    wrap.className = "pet-dd";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pet-dd-btn";
    if (id) button.id = id;
    button.setAttribute("aria-haspopup", "listbox");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-controls", listId);
    if (labelledBy) button.setAttribute("aria-labelledby", labelledBy);
    const text = document.createElement("span");
    button.append(text, icon("chevron"));
    const list = document.createElement("ul");
    list.className = "pet-dd-list";
    list.id = listId;
    list.setAttribute("popover", "manual");
    list.setAttribute("role", "listbox");
    list.tabIndex = -1;
    if (listLabel) list.setAttribute("aria-label", listLabel);
    wrap.append(button, list);
    mount.append(wrap);

    let options = [], current = null, active = -1, restoreFocus = false;

    function itemId(index) { return `${listId}-${index}`; }
    function render() {
      const shown = options.find(option => option.value === current);
      text.textContent = shown ? shown.label : "";
      if (shown?.lang) button.lang = shown.lang; else button.removeAttribute("lang");
      list.replaceChildren(...options.map((option, index) => {
        const item = listItem(itemId(index), option.label, option.value === current, () => choose(index));
        if (option.lang) item.lang = option.lang;
        return item;
      }));
      markActive(active, list.classList.contains("keyboard"));
    }
    function markActive(index, keyboard) {
      active = index;
      list.classList.toggle("keyboard", !!keyboard);
      [...list.children].forEach((item, n) => item.classList.toggle("active", n === index));
      const item = list.children[index];
      if (item) {
        list.setAttribute("aria-activedescendant", item.id);
        if (isOpen()) item.scrollIntoView({ block: "nearest", container: "nearest" });
      } else list.removeAttribute("aria-activedescendant");
    }
    function isOpen() { return list.matches(":popover-open"); }
    // keyboard: opened from the keyboard, so the active option is outlined (mouse hover is not).
    function open(keyboard) {
      if (button.disabled || isOpen()) return;
      button.scrollIntoView({ block: "nearest" });
      list.showPopover({ source: button });
      button.classList.add("open");
      button.setAttribute("aria-expanded", "true");
      markActive(Math.max(0, options.findIndex(option => option.value === current)), keyboard);
      list.focus({ preventScroll: true });
    }
    function close(refocus) {
      if (!isOpen()) return;
      list.hidePopover();
      button.classList.remove("open");
      button.setAttribute("aria-expanded", "false");
      markActive(-1, false);
      if (refocus) button.focus({ preventScroll: true });
    }
    function choose(index) {
      const option = options[index];
      if (!option) return;
      close(true);
      current = option.value;
      render();
      onSelect(option.value);
    }

    button.addEventListener("click", () => (isOpen() ? close(true) : open(false)));
    button.addEventListener("keydown", event => {
      if (composing(event)) return;
      if (!["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      open(true);
    });
    list.addEventListener("keydown", event => {
      if (composing(event)) return;
      const last = options.length - 1;
      const moves = { ArrowDown: Math.min(last, active + 1), ArrowUp: Math.max(0, active - 1), Home: 0, End: last };
      if (event.key in moves) markActive(moves[event.key], true);
      else if (event.key === "Enter" || event.key === " ") choose(active);
      else if (event.key === "Escape") close(true);
      else if (event.key === "Tab") { close(false); return; }
      else return;
      // Handled here, so the window's Esc (close the window or a subpage) does not also run.
      event.preventDefault();
      event.stopPropagation();
    });
    list.addEventListener("focusout", event => { if (!wrap.contains(event.relatedTarget)) close(false); });
    const outside = event => { if (!wrap.contains(event.target)) close(false); };
    document.addEventListener("pointerdown", outside, true);
    const stopScrollWatch = closeWhenScrolledAway(button, list, () => close(false));

    return {
      element: wrap,
      button,
      value: () => current,
      setOptions(next, value = current) { options = next.slice(); current = value; render(); },
      setValue(value) { current = value; render(); },
      setListLabel(label) { list.setAttribute("aria-label", label); },
      setDisabled(disabled) {
        if (disabled) {
          restoreFocus = document.activeElement === button || wrap.contains(document.activeElement);
          close(false);
          button.disabled = true;
        } else {
          button.disabled = false;
          const lost = !document.activeElement || document.activeElement === document.body;
          if (restoreFocus && lost) button.focus({ preventScroll: true });
          restoreFocus = false;
        }
      },
      isOpen,
      destroy() { document.removeEventListener("pointerdown", outside, true); stopScrollWatch(); wrap.remove(); },
    };
  }

  // Keep focus and free-form text in the input. Only an explicit pick commits a suggestion.
  function createEditable(input, labelledBy) {
    const wrap = input.parentElement;
    const list = document.createElement("ul");
    list.className = "pet-dd-list";
    list.id = `pet-dd-list-${++count}`;
    list.setAttribute("popover", "manual");
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-labelledby", labelledBy);
    const arrow = document.createElement("button");
    arrow.type = "button";
    arrow.className = "pet-dd-arrow";
    arrow.tabIndex = -1;
    arrow.setAttribute("aria-labelledby", labelledBy);
    arrow.setAttribute("aria-haspopup", "listbox");
    arrow.append(icon("chevron"));
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-haspopup", "listbox");
    for (const control of [input, arrow]) {
      control.setAttribute("aria-controls", list.id);
      control.setAttribute("aria-expanded", "false");
    }
    wrap.append(arrow, list);

    let options = [], visible = [], active = -1;
    let open = false, inComposition = false, picking = false;

    function setOpen(next) {
      if (open === next) return;
      open = next;
      if (next) input.scrollIntoView({ block: "nearest" });
      if (next) list.showPopover({ source: input });
      else list.hidePopover();
      for (const control of [input, arrow]) control.setAttribute("aria-expanded", String(next));
    }
    function markActive(index) {
      active = index;
      list.classList.toggle("keyboard", index >= 0);
      const item = list.children[index];
      for (const row of list.children) row.classList.toggle("active", row === item);
      if (item) {
        input.setAttribute("aria-activedescendant", item.id);
        item.scrollIntoView({ block: "nearest", container: "nearest" });
      } else input.removeAttribute("aria-activedescendant");
    }
    function close() {
      if (!open) return;
      setOpen(false);
      markActive(-1);
    }
    function choose(value) {
      close();
      input.value = value;
      input.focus({ preventScroll: true });
      picking = true;
      try {
        input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } finally {
        picking = false;
      }
    }
    function show(all) {
      const query = input.value.toLowerCase();
      visible = all ? options : options.filter(value => value.toLowerCase().includes(query));
      if (!visible.length) { close(); return; }
      list.replaceChildren(...visible.map((value, index) => {
        const item = listItem(`${list.id}-${index}`, value, value === input.value, () => choose(value));
        // Selecting a row must not blur the input before the click, including after a drag.
        item.addEventListener("mousedown", event => event.preventDefault());
        return item;
      }));
      markActive(-1);
      list.scrollTop = 0;
      setOpen(true);
    }

    arrow.addEventListener("mousedown", event => event.preventDefault());
    arrow.addEventListener("click", () => {
      if (input.disabled) return;
      input.focus({ preventScroll: true });
      if (open) close();
      else show(true);
    });
    input.addEventListener("input", event => {
      if (!picking && !inComposition && !composing(event)) show(false);
    });
    input.addEventListener("compositionstart", () => { inComposition = true; close(); });
    input.addEventListener("compositionend", () => {
      inComposition = false;
      if (document.activeElement === input) show(false);
    });
    input.addEventListener("keydown", event => {
      if (inComposition || composing(event)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const step = event.key === "ArrowDown" ? 1 : -1;
        if (!open) show(true);
        if (!open) return;
        const last = visible.length - 1;
        markActive(active < 0 ? (step > 0 ? 0 : last) : Math.max(0, Math.min(last, active + step)));
      } else if (open && event.key === "Enter" && active >= 0) choose(visible[active]);
      else if (open && event.key === "Escape") close();
      else if (event.key === "Tab") { close(); return; }
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
    input.addEventListener("blur", close);
    document.addEventListener("pointerdown", event => { if (!wrap.contains(event.target)) close(); }, true);
    closeWhenScrolledAway(input, list, close);

    return {
      setOptions(next) {
        if (options.length === next.length && options.every((value, index) => value === next[index])) return;
        options = next.slice();
        close();
      },
    };
  }

  if (typeof document !== "undefined" && document.addEventListener) closeNativeWhenScrolledAway();
  root.PetDropdown = { create, createEditable, iconSvg };
})(typeof window !== "undefined" ? window : globalThis);
