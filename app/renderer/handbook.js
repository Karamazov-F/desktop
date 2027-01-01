(function () {
  "use strict";

  const t = (key, params) => PetI18n.t(key, params);
  let unmount, stop;

  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function button(text, click, className) {
    const el = node("button", text, className);
    el.type = "button";
    el.addEventListener("click", click);
    return el;
  }

  function first(date) {
    // Local calendar dates, never UTC midnight.
    const time = node("time", t("independent.book.first", { date: PetI18n.formatDate(new Date(date + "T12:00:00")) }));
    time.dateTime = date;
    return time;
  }

  function mount(host, { entry, pack, loadFrameImage }) {
    unmount?.();
    let revision = 0, current = true, favorites = false, limit = 24, data;
    const pending = new Set();
    const error = node("p");
    error.setAttribute("role", "status");

    function row({ id, title, date, favorite, ...info }) {
      const label = title || window.PetJournalReplay.caption(pack, info) || t("independent.book.still");
      const item = node("div", "", "journal-entry");
      const open = button("", () => {
        if (!current) return;
        stop?.();
        stop = window.PetJournalReplay.open({ id, pack, loadFrameImage, first: first(date) });
      }, "journal-open");
      open.setAttribute("aria-label", t("independent.book.replay", { title: label }));
      open.append(node("span", label), first(date));
      const star = button("", async () => {
        if (pending.has(id) || !current) return;
        pending.add(id);
        star.disabled = true;
        error.textContent = "";
        let ok;
        try { ok = await window.petApi.setHandbookFavorite(id, !favorite); }
        catch { ok = false; }
        pending.delete(id);
        if (!current) return;
        if (ok) await refresh();
        else {
          render();
          error.textContent = t("independent.book.unavailable");
          error.scrollIntoView({ block: "nearest" });
        }
      }, "journal-star");
      star.disabled = pending.has(id);
      star.setAttribute("aria-pressed", String(favorite));
      star.title = t(favorite ? "independent.book.unfavorite" : "independent.book.favorite");
      star.setAttribute("aria-label", star.title);
      item.append(open, star);
      return item;
    }

    function render() {
      host.replaceChildren(node("h2", t("independent.book.title")));
      if (data?.roleId !== entry.id || !Array.isArray(data?.entries) || !Array.isArray(data?.moments)) {
        stop?.();
        host.append(node("p", t("independent.book.unavailable")));
        return;
      }
      const { entries, moments } = data;
      if (moments.length) {
        const special = node("details", "", "journal-moments");
        special.open = momentsOpen;
        special.addEventListener("toggle", () => { momentsOpen = special.open; });
        special.append(node("summary", t("independent.book.moments")));
        for (const card of moments) {
          const item = node("article");
          item.append(node("span", card.title), first(card.date));
          special.append(item);
        }
        host.append(special);
      }
      const heading = node("div", "", "journal-heading");
      const filter = button(t("independent.book.favorites"), () => {
        favorites = !favorites;
        limit = 24;
        update();
      }, "journal-filter");
      const list = node("div", "", "journal-items");
      const more = button(t("independent.book.more"), () => { limit += 24; update(); });
      function update() {
        filter.setAttribute("aria-pressed", String(favorites));
        const shown = favorites ? entries.filter(item => item.favorite) : entries;
        list.replaceChildren(...shown.slice(0, limit).map(row));
        if (!shown.length) list.append(node("p", t(favorites ? "independent.book.no_favorites" : "independent.book.no_entries")));
        more.hidden = shown.length <= limit;
      }
      heading.append(node("h3", t("independent.book.daily")), filter);
      filter.hidden = !entries.length;
      host.append(heading, node("p", PetI18n.tp("independent.book.count", entries.length), "journal-count"), error, list, more);
      update();
    }

    async function refresh() {
      const request = ++revision;
      const next = await window.petApi.getHandbook().catch(() => null);
      if (!current || request !== revision) return;
      data = next;
      render();
    }

    let momentsOpen = false;
    const unsubscribe = window.petApi.onHandbookChanged(refresh);
    unmount = () => {
      current = false;
      stop?.();
      unsubscribe?.();
      host.replaceChildren();
    };
    return refresh();
  }

  window.addEventListener("pagehide", () => unmount?.());
  window.PetHandbook = { mount, unmount: () => unmount?.(), stop: () => stop?.() };
})();
