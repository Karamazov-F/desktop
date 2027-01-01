// 记住的事（回忆）— 定稿 1:1. Main supplies display-ready rows (role-voice sentence or the
// short template, newest first); this page never sees sources or dates. All text is set
// with textContent (AGENTS.md 47); every string comes from app/locales/strings.csv.
(() => {
  "use strict";
  const api = window.petApi, t = (key, params) => PetI18n.t(key, params);
  const $ = id => document.getElementById(id);
  const SVG = "http://www.w3.org/2000/svg";
  // Lucide icons, same set as the design.
  const ICONS = {
    check: [["path", { d: "M20 6 9 17l-5-5" }]],
    "book-open": [["path", { d: "M12 7v14" }], ["path", { d: "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" }]],
    pencil: [["path", { d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" }], ["path", { d: "m15 5 4 4" }]],
    user: [["path", { d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" }], ["circle", { cx: "12", cy: "7", r: "4" }]],
  };
  const CORRECTED_MS = 4000, FADE_MS = 200, BACKFILL_ROUNDS = 25;
  const COUNT_FROM = 0.9; // the length counter appears at 90% of the field's limit, as on the tarot question

  let data = null;        // last getMemories() result
  let token = 0;          // bumps on every load; late replies from an older load are dropped
  let historyOpen = false;
  let editing = null;     // { id, value, syncSave } while a row is being corrected
  let saving = null, backfilling = false;
  let notice = null, noticeTimer = 0; // { kind: "ok" | "text", key }

  function svg(name) {
    const s = document.createElementNS(SVG, "svg");
    for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "2",
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) s.setAttribute(k, v);
    for (const [tag, attrs] of ICONS[name] || []) {
      const node = document.createElementNS(SVG, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      s.append(node);
    }
    return s;
  }
  function icon(name) { const i = document.createElement("i"); i.dataset.icon = name; i.append(svg(name)); return i; }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function button(cls, text, onClick) {
    const b = el("button", cls); b.type = "button";
    if (text != null) b.append(el("span", null, text));
    b.addEventListener("click", onClick);
    return b;
  }
  const facts = () => (Array.isArray(data?.facts) ? data.facts : []);
  const who = () => data?.roleName || t("memories.role_fallback");
  const modelReady = () => data?.model === "ready";
  const modelOff = () => data?.model === "disabled";

  // ── Status line under the title: a transient notice wins over the backfill spinner ──
  // A timed notice fades out (FADE_MS) before it is hidden. A failure stays until
  // the user's next action, which clears it (clearFailure).
  let noticeFading = false;
  function setNotice(kind, key, ms) {
    clearTimeout(noticeTimer);
    noticeFading = false;
    notice = kind ? { kind, key } : null;
    if (notice && ms) noticeTimer = setTimeout(() => {
      noticeFading = true;
      $("status").classList.add("fading");
      noticeTimer = setTimeout(() => { noticeFading = false; notice = null; renderStatus(); }, FADE_MS);
    }, ms);
    renderStatus();
  }
  function clearFailure() { if (notice?.kind === "text") setNotice(null); }
  function renderStatus() {
    const st = $("status");
    st.classList.toggle("fading", Boolean(notice && noticeFading));
    st.replaceChildren();
    if (notice?.kind === "ok") { const c = el("span", "okc"); c.append(svg("check")); st.append(c, el("span", null, t(notice.key))); }
    else if (notice) st.append(el("span", null, t(notice.key))); // follows a language change
    else if (backfilling) { const spin = el("span", "spin"); spin.setAttribute("aria-hidden", "true"); st.append(spin, el("span", null, t("memories.backfilling"))); }
    st.hidden = !st.childNodes.length;
  }

  // ── Header ──
  function renderHero() {
    const tile = $("tile"), role = data?.roleId ? data : null;
    tile.replaceChildren(); tile.className = "tile"; tile.style.removeProperty("--tile-bg");
    tile.hidden = !role;
    if (role) {
      const letter = () => {
        tile.replaceChildren(); tile.classList.add("letter");
        const first = Array.from(String(role.roleName || "").trim())[0];
        if (first) tile.textContent = first; else tile.append(icon("user"));
      };
      if (role.tile?.url) {
        const img = el("img"); img.alt = ""; img.decoding = "async";
        img.addEventListener("error", letter, { once: true });
        img.src = role.tile.url;
        if (role.tile.color) tile.style.setProperty("--tile-bg", role.tile.color);
        tile.append(img);
      } else letter();
    }
    $("title").textContent = data?.roleName ? t("memories.title_role", { name: data.roleName }) : t("memories.title");
    $("diary").hidden = !(role && data.latestDiaryId);
  }

  // ── Body ──
  function blank(title, body, action, onAction) {
    const box = el("div", "blank");
    const art = $("blank-art-tpl")?.content?.firstElementChild?.cloneNode(true);
    if (art) box.append(art);
    box.append(el("b", null, title), el("p", null, body));
    if (action) box.append(button("btn quiet", action, onAction));
    return box;
  }
  function navigate(open) {
    clearFailure();
    Promise.resolve().then(open).catch(() => setNotice("text", "memories.navigate_failed"));
  }
  function editArea(fact) {
    const form = fact.edit || { kind: "fact", value: fact.displayText, max: 240 };
    const box = el("div", "edit"), field = el(form.kind === "fact" ? "textarea" : "input");
    const label = el("label", "lbl", t(form.kind === "address" ? "memories.edit_address" : form.kind === "gender" ? "memories.edit_gender" : "memories.edit_fact"));
    field.id = "memory-edit"; label.htmlFor = field.id;
    if (form.kind === "fact") field.rows = 2; else field.type = "text";
    const max = field.maxLength = Math.max(1, form.max | 0 || 240);
    field.value = editing.value;
    // Near the limit the length shows under the field (定稿 说明.md:48); at the limit it turns accent.
    const count = el("span", "count");
    count.id = "memory-edit-count"; count.setAttribute("aria-live", "polite");
    const counted = () => {
      const n = field.value.length;
      count.hidden = n < Math.ceil(max * COUNT_FROM);
      count.classList.toggle("full", n >= max);
      count.textContent = count.hidden ? "" : t("memories.edit_count", { count: n, max });
    };
    const cancel = button("btn quiet", t("memories.cancel"), () => endEdit(fact.id));
    const save = button("btn primary", t("memories.save"), () => saveEdit());
    const sync = editing.syncSave = () => {
      const value = field.value.trim();
      save.disabled = Boolean(saving) || !value || value === String(form.value).trim();
    };
    field.addEventListener("input", () => { editing.value = field.value; sync(); counted(); });
    field.addEventListener("keydown", event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); endEdit(fact.id); }
      else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); if (!save.disabled) saveEdit(); }
    });
    sync(); counted();
    const acts = el("div", "acts"); acts.append(count, cancel, save);
    box.append(label, field, acts);
    return box;
  }
  function factRow(fact) {
    const row = el("li", "fact");
    row.dataset.id = fact.id;
    row.append(el("p", fact.voiced ? "say" : "plain", fact.displayText));
    const fix = button("fix", null, () => beginEdit(fact));
    fix.append(icon("pencil"), el("span", null, t("memories.fix")));
    fix.setAttribute("aria-label", t("memories.fix_aria", { text: fact.displayText }));
    if (data?.groups === undefined) row.append(fix);
    else {
      const actions = el("div", "fact-actions");
      const remove = button("fix", t("memories.remove"), () =>
        changeMemory("removeMemory", { id: fact.id }, "memories.removed", "memories.remove_failed"));
      remove.setAttribute("aria-label", t("memories.remove_aria", { text: fact.displayText }));
      actions.append(fix, remove);
      row.append(actions);
    }
    if (editing?.id === fact.id) { row.classList.add("editing"); row.append(editArea(fact)); }
    return row;
  }
  function renderList(rows) {
    const list = el("ol", "facts");
    for (const fact of rows) list.append(factRow(fact));
    return list;
  }

  function oldMemoriesNotice() {
    const missing = data.missing;
    if (!missing?.length) return null;
    const box = el("section", "memory-notice");
    const ids = missing.map(fact => fact.id);
    const list = el("ul", "missing-memories");
    for (const fact of missing) list.append(el("li", null, fact.displayText));
    const actions = el("div", "memory-notice-actions");
    actions.append(button("btn quiet", t("memories.keep"), () =>
      changeMemory("resolveOldMemories", { ids }, null, "memories.keep_failed")));
    actions.append(button("btn quiet", t("memories.remove_old"), () =>
      changeMemory("resolveOldMemories", { ids, remove: true }, "memories.removed", "memories.remove_failed")));
    box.append(el("h2", "memory-heading", t("memories.old_removed", { count: missing.length })), list, actions);
    return box;
  }

  function historyPanel() {
    if (!data.history?.length) return null;
    const panel = el("details", "memory-history");
    panel.open = historyOpen;
    panel.addEventListener("toggle", () => { historyOpen = panel.open; });
    const list = el("ol", "facts");
    const labels = {
      create: t("memories.history_create"),
      str_replace: t("memories.history_str_replace"),
      insert: t("memories.history_insert"),
      delete: t("memories.history_delete"),
      rename: t("memories.history_rename"),
      undo: t("memories.history_undo"),
    };
    for (const { id, name, at, command } of data.history) {
      const row = el("li", "memory-history-row");
      const detail = el("div", "memory-history-detail");
      detail.append(el("span", null, t("memories.history_file_action", { file: name, action: labels[command] })));
      const when = new Date(at);
      if (Number.isFinite(when.getTime())) {
        const time = el("time", null, PetI18n.formatDate(when, { dateStyle: "medium", timeStyle: "short" }));
        time.dateTime = when.toISOString();
        detail.append(time);
      }
      const undo = button("btn quiet", t("memories.undo"), () =>
        changeMemory("undoMemory", { id }, "memories.undone", "memories.undo_failed"));
      undo.setAttribute("aria-label", t("memories.undo_aria", { file: name }));
      row.append(detail, undo);
      list.append(row);
    }
    panel.append(el("summary", "memory-heading", t("memories.history")), list);
    return panel;
  }

  let schedule = null, scheduleLoad = 0, mutatingSchedule = false;
  let recentlyDeletedOpen = false;
  const scheduleLabels = {
    upcoming: "schedule.status.upcoming", fired: "schedule.status.fired",
    pending: "schedule.status.pending", missed: "schedule.status.missed",
  };

  async function loadSchedule() {
    const roleId = data?.roleId;
    if (!roleId || !api.getSchedule) return;
    const seq = ++scheduleLoad;
    let next;
    try { next = await api.getSchedule(); }
    catch { next = { errorKey: "schedule.error.storage" }; }
    if (seq !== scheduleLoad || data?.roleId !== roleId || next?.roleId && next.roleId !== roleId) return;
    schedule = next;
    renderSchedule($("body"));
  }

  async function changeSchedule(id, restore) {
    if (!data?.roleId || mutatingSchedule) return;
    const roleId = data.roleId;
    mutatingSchedule = true;
    clearFailure();
    let result;
    try { result = await (restore ? api.restoreSchedule : api.deleteSchedule)({ roleId, id }); }
    catch { result = { errorKey: "schedule.error.storage" }; }
    finally { mutatingSchedule = false; }
    if (data?.roleId !== roleId) return;
    if (result?.cancelled) return;
    await loadSchedule();
    if (data?.roleId !== roleId) return;
    if (result?.ok) setNotice("ok", restore ? "schedule.restored" : "schedule.deleted", CORRECTED_MS);
    else setNotice("text", result?.errorKey || "schedule.error.storage");
  }

  function scheduleList(events, deleted) {
    const list = el("ul", "facts");
    for (const event of events) {
      const row = el("li", "schedule-row");
      const details = el("div", "schedule-details");
      const title = el("strong", null, event.title);
      const at = el("time", null, event.at.replace("T", " "));
      at.dateTime = event.at;
      const when = el("p", "schedule-meta");
      when.append(at, el("span", null, event.timezone));
      if (event.yearly) when.append(el("span", null, t("schedule.yearly")));
      if (!deleted && scheduleLabels[event.status]) when.append(el("span", null, t(scheduleLabels[event.status])));
      details.append(title, when);
      if (event.note) details.append(el("p", "schedule-note", event.note));
      row.append(details);
      if (!schedule.readOnly) {
        const action = button("btn quiet", t(deleted ? "schedule.restore" : "schedule.delete"), () =>
          changeSchedule(event.id, deleted));
        action.setAttribute("aria-label", t(deleted ? "schedule.restore_aria" : "schedule.delete_aria", { title: event.title }));
        row.append(action);
      }
      list.append(row);
    }
    return list;
  }

  function schedulePanel() {
    if (!schedule) return null;
    const panel = el("section", "schedule-panel");
    panel.append(el("h2", null, t("schedule.title")));
    if (!schedule.ok) {
      panel.append(el("p", "schedule-note", t(schedule.errorKey || "schedule.error.storage")));
      return panel;
    }
    if (schedule.readOnly) panel.append(el("p", "schedule-note", t("schedule.error.read_only")));
    if (schedule.warningKey) panel.append(el("p", "schedule-note", t(schedule.warningKey, schedule.warningParams)));
    panel.append(schedule.events.length ? scheduleList(schedule.events, false)
      : el("p", "schedule-note", t("schedule.empty")));
    if (schedule.recentlyDeleted.length) {
      const deleted = el("details", "schedule-deleted");
      deleted.open = recentlyDeletedOpen;
      deleted.addEventListener("toggle", () => { recentlyDeletedOpen = deleted.open; });
      deleted.append(el("summary", null, t("schedule.recently_deleted")), scheduleList(schedule.recentlyDeleted, true));
      panel.append(deleted);
    }
    return panel;
  }

  function renderSchedule(body) {
    const current = body.querySelector(".schedule-panel");
    const next = data?.roleId ? schedulePanel() : null;
    if (current && next) current.replaceWith(next);
    else if (next) body.append(next);
    else current?.remove();
  }

  function renderBody() {
    const body = $("body"), top = body.scrollTop, focused = document.activeElement?.id === "memory-edit" ? document.activeElement : null;
    const caret = focused ? [focused.selectionStart, focused.selectionEnd] : null;
    if (editing && !facts().some(fact => fact.id === editing.id)) editing = null;
    body.replaceChildren();
    if (!data) return;
    const entry = window.PetModelEntry.describe(data.model);
    if (!data.roleId) body.append(blank(t("memories.norole_title"), t("memories.norole_body"), t("memories.pick_role"), () => navigate(() => api.workspaceNavigate("characters"))));
    else if (!facts().length) {
      // A model the user switched off keeps the explanation but gets no connect button.
      const bodyKey = modelReady() ? "memories.empty_body" : "memories.empty_nomodel_body";
      const explanation = [t(bodyKey, { name: who() }), entry.text].filter(Boolean).join(" ");
      body.append(blank(t("memories.empty_title"), explanation, modelReady() || modelOff() ? null : entry.action, () => navigate(entry.open)));
    } else {
      // Only when there is no model and some row still lacks a role-voice sentence.
      // A model the user switched off on purpose is not nagged about (AGENTS.md 33).
      if (!modelReady() && !modelOff() && facts().some(fact => !fact.voiced)) {
        const tip = el("p", "tip");
        tip.append(el("span", null, [t("memories.tip", { name: who() }), entry.text].join(" ")), button("link", entry.action, () => navigate(entry.open)));
        body.append(tip);
      }
      const notice = oldMemoriesNotice();
      if (notice) body.append(notice);
      if (data.groups?.length) {
        for (const group of data.groups) {
          const box = el("section", "memory-group");
          box.append(el("h2", "memory-heading", group.name), renderList(group.facts));
          body.append(box);
        }
      } else body.append(renderList(facts()));
    }
    const history = historyPanel();
    if (history) body.append(history);
    renderSchedule(body);
    body.scrollTop = top;
    if (focused) { const field = $("memory-edit"); if (field) { field.focus(); field.setSelectionRange(caret[0], caret[1]); } }
  }
  function render() { renderHero(); renderBody(); renderStatus(); }

  async function changeMemory(operation, values, success, failure) {
    if (saving || !data?.roleId) return;
    const owner = saving = { roleId: data.roleId, version: data.version };
    editing?.syncSave?.();
    clearFailure();
    try {
      const result = await api[operation]({ ...owner, ...values });
      if (!ownsSave(owner) || data.version !== owner.version) return;
      if (result?.error === "cancelled") return;
      await load();
      if (!ownsSave(owner)) return;
      if (result?.error === "conflict") setNotice("text", "memories.undo_conflict");
      else if (result?.ok && success) setNotice("ok", success, CORRECTED_MS);
    } catch {
      if (ownsSave(owner) && data.version === owner.version) {
        await load();
        if (ownsSave(owner)) setNotice("text", failure);
      }
    } finally { finishSave(owner); }
  }

  const ownsSave = owner => saving === owner && data?.roleId === owner.roleId;
  function finishSave(owner) {
    if (saving !== owner) return;
    saving = null;
    editing?.syncSave?.();
  }

  // ── Correction ──
  function beginEdit(fact) {
    if (saving) return;
    clearFailure();
    editing = { id: fact.id, value: String(fact.edit?.value ?? fact.displayText) };
    renderBody();
    const field = $("memory-edit");
    if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }
  }
  function endEdit(id) {
    if (saving) return;
    clearFailure();
    editing = null;
    renderBody();
    document.querySelector(`.fact[data-id="${id}"] .fix`)?.focus();
  }
  async function saveEdit() {
    const fact = facts().find(item => item.id === editing?.id), value = editing?.value.trim();
    if (saving || !fact || !value) return;
    const owner = saving = { roleId: data.roleId, version: data.version };
    editing.syncSave();
    clearFailure();
    try {
      // Main shows the single native confirmation, backs up the memory file and writes.
      const result = await api.correctMemory({ ...owner, id: fact.id, text: value });
      if (!ownsSave(owner) || data.version !== owner.version) return;
      if (result?.ok !== true) {
        // "cancelled" in the system dialog: keep editing. "changed": the role, session
        // or memory moved under the request, so reload quietly (main logs it). Either
        // way the edit and what was typed stay while the row is there; a gone row closes it.
        if (result?.error === "changed") { await load(); if (ownsSave(owner)) refocusEdit(); }
        return;
      }
      editing = null;
      await load();
      if (ownsSave(owner)) setNotice("ok", "memories.corrected", CORRECTED_MS);
    } catch {
      if (!ownsSave(owner) || data.version !== owner.version) return;
      await load();
      if (ownsSave(owner)) {
        setNotice("text", "memories.save_failed");
        refocusEdit();
      }
    } finally { finishSave(owner); }
  }
  function refocusEdit() {
    const field = $("memory-edit");
    if (field) { field.focus(); field.setSelectionRange(field.value.length, field.value.length); }
  }

  // ── Diary ──
  $("diary").addEventListener("click", async () => {
    const open = $("diary"), serial = token;
    if (!data?.latestDiaryId || open.disabled) return;
    open.disabled = true; clearFailure();
    try {
      const result = await api.openMemoryDiary({ roleId: data.roleId, version: data.version, id: data.latestDiaryId });
      // "changed": the role, session or diary list moved; reload quietly, nothing to show.
      if (serial === token && result?.ok === false) {
        if (result.error === "changed") await load();
        else setNotice("text", "memories.diary_failed");
      }
    } catch { if (serial === token) setNotice("text", "memories.diary_failed"); }
    finally { open.disabled = false; }
  });

  // ── Loading and backfill of role-voice sentences for older memories ──
  async function load({ fill = true } = {}) {
    const serial = ++token;
    try {
      const next = await api.getMemories();
      if (serial !== token) return;
      if (data?.roleId !== next?.roleId) {
        historyOpen = false;
        schedule = null;
        recentlyDeletedOpen = false;
      }
      data = next && typeof next === "object" ? next : null;
      if (notice?.key === "memories.load_failed") notice = null;
      render();
      if (fill) backfill(serial);
      void loadSchedule();
    } catch {
      if (serial === token) setNotice("text", "memories.load_failed");
    }
  }
  async function backfill(serial) {
    if (backfilling || !data?.roleId || !modelReady() || !facts().some(fact => !fact.voiced)) return;
    backfilling = true; renderStatus();
    const owner = { roleId: data.roleId, version: data.version };
    let wrote = false;
    try {
      for (let round = 0; round < BACKFILL_ROUNDS && serial === token; round++) {
        const result = await api.backfillMemoryDisplay(owner);
        // busy / stale / unavailable / retry stay silent: the plain rows remain readable.
        if (result?.status !== "ready" || !result.written) break;
        wrote = true;
        if (!(result.remaining > 0)) break;
      }
    } catch { /* silent, as above */ }
    backfilling = false;
    // Reload once to show the new sentences; it does not start another round, so a
    // cache that never turns rows voiced cannot loop. A newer load gets its own round.
    if (serial !== token) backfill(token);
    else if (wrote) await load({ fill: false });
    else renderStatus();
  }

  // ── Wiring ──
  function reload() { setNotice(null); editing = null; saving = null; load(); }
  api.onPackChanged?.(roleId => {
    ++scheduleLoad;
    schedule = null;
    if ((roleId ?? null) !== (data?.roleId ?? null)) {
      data = null;
      render();
    } else renderBody();
    reload();
  });
  api.onScheduleChanged?.(({ roleId } = {}) => { if (data?.roleId === roleId) void loadSchedule(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && !editing) load(); });
  let localeRevision = 0;
  const relabel = () => { PetI18n.applyDom(); if (data) render(); };
  PetI18n.applyDom();
  api.getLocale?.().then(snapshot => { if (localeRevision) return; PetI18n.loadSnapshot(snapshot); relabel(); }).catch(() => {});
  api.onLanguageChanged?.(snapshot => { ++localeRevision; PetI18n.loadSnapshot(snapshot); relabel(); load({ fill: false }); });
  $("diary").querySelector("i[data-icon]").append(svg("book-open"));
  load();
})();
