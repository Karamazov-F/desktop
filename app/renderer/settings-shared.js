"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const api = window.petApi;
  const page = document.body.dataset.settingsPage;
  const search = $("settings-search");
  const results = $("settings-search-results");
  const I18n = window.PetI18n;
  const t = (key, params) => I18n.tOr(key, params, "");
  const status = $("status");
  const tarotAvailable = () => localeSnapshot?.tarotAvailable === true;
  function showStatus(message) {
    window.PetUserErrors.renderStatus(status, message);
    status.hidden = !status.textContent;
  }
  const fields = () => [
    ["habits", "petIdleActivity", t('settings.search_fields.idle_activity'), t('settings.search_terms.idle_activity')],
    ["habits", "autonomyEnabled", t('settings.field.autonomy'), t('settings.search_terms.autonomy')],
    ...(tarotAvailable() ? [["habits", "dailyTarotEnabled", t('settings.field.daily_tarot'), t('settings.search_terms.tarot')]] : []),
    ["habits", "petDisplayEnabled", t('menu.show'), t('settings.search_terms.pet_display')],
    ["habits", "wallpaperEnabled", t('settings.search_fields.wallpaper'), t('settings.search_terms.wallpaper')],
    ["habits", "wallpaperDisplayId", t('settings.search_fields.wallpaper_display'), t('settings.search_terms.wallpaper_display')],
    ["habits", "alwaysOnTop", t('settings.search_fields.on_top'), t('settings.search_terms.on_top')],
    ["habits", "hideOnFullscreen", t('settings.field.hide_on_fullscreen'), t('settings.search_terms.fullscreen')],
    ["habits", "petScale", t('settings.search_fields.scale'), t('settings.search_terms.scale')],
    ["habits", "visionEnabled", t('settings.field.vision'), t('settings.search_terms.screen')],
    ["habits", "hideHotkey", t('settings.search_fields.hide_hotkey'), t('settings.search_terms.hide_hotkey')],
    ["habits", "voiceHotkey", t('settings.search_fields.voice_hotkey'), t('settings.search_terms.voice_hotkey')],
    ["models", "deepseekEnabled", t('models.enabled'), t('settings.search_terms.model_enable')],
    ["models", "modelProvider", t('settings.field.provider'), t('settings.search_terms.provider')],
    ["models", "deepseekApiKey", t('models.key'), t('settings.search_terms.key')],
    ["models", "deepseekModel", t('models.text_model'), t('settings.search_terms.text_model')],
    ["models", "visionModel", t('models.vision_model'), t('settings.search_terms.vision_model')],
    ["models", "modelRegion", t('settings.search_fields.region'), t('settings.search_terms.region')],
    ["models", "modelProtocol", t('models.protocol'), t('settings.search_terms.connection')],
    ["models", "customBaseUrl", t('settings.search_fields.custom_url'), t('settings.search_terms.custom_url')],
    ["models", "modelWorkspaceId", t('models.workspace'), t('settings.search_terms.connection')],
    ["models", "modelOrganization", t('models.organization'), t('settings.search_terms.connection')],
    ["models", "modelProject", t('models.project'), t('settings.search_terms.connection')],
    ["models", "modelAppId", t('models.app_id'), t('settings.search_terms.connection')],
    ["models", "audioInputDeviceId", t('settings.search_fields.audio'), t('settings.search_terms.audio')],
    ["models", "usage-refresh", t('models.usage.title'), t('settings.search_terms.usage')],
    ...(localeSnapshot?.independentUpdates
      ? [["settings", "updates-check", t('settings.update.check'), t('settings.search_terms.updates')]] : []),
    ...(localeSnapshot?.independent
      ? [["settings", "updates-history-open", t("independent.backups"), ""]]
      : [["settings", "updates-check", t('settings.update.check'), t('settings.search_terms.updates')],
        ["settings", "updates-history-open", t('settings.update.history'), t('settings.search_terms.history')]]),
    ["settings", "openPrivacy", t('settings.data.privacy'), t('settings.search_terms.privacy')],
    ["settings", "exportDiagnostic", t('diagnostics.export.title'), t('settings.search_terms.diagnostic')],
    ["settings", "clearMem", t('settings.data.clear_search'), t('settings.search_terms.clear_data')],
  ];
  const labels = { habits: 'workspace.habits', models: 'workspace.models', settings: 'workspace.settings' };
  // Interface language for the settings pages: one subscription here, re-announced on the
  // window as "pet-language" so a page section can relabel itself without reloading the form.
  let localeSnapshot = null, localeRevision = 0;
  function languageChanged(snapshot) {
    localeSnapshot = snapshot;
    for (const row of document.querySelectorAll("[data-requires-tarot]")) row.hidden = !tarotAvailable();
    for (const node of document.querySelectorAll("[data-i18n-with-tarot]")) {
      node.dataset.i18n = tarotAvailable() ? node.dataset.i18nWithTarot : node.dataset.i18nWithoutTarot;
    }
    I18n.loadSnapshot(snapshot);
    I18n.applyDom(document);
    if (search.value && !results.hidden) searchFields();
    window.dispatchEvent(new CustomEvent("pet-language", { detail: snapshot }));
  }
  if (I18n) {
    I18n.applyDom(document);
    api.getLocale?.().then(snapshot => { if (!localeRevision) languageChanged(snapshot); }).catch(() => {});
    api.onLanguageChanged?.(snapshot => { ++localeRevision; languageChanged(snapshot); });
  }
  // The language item is found by its words in every loaded language (zh is always loaded)
  // and by each language's own name, whatever the interface language is.
  function languageField() {
    const terms = Object.values(I18n.snapshot().catalogs || {}).map(table => table?.["settings.language.search_terms"]);
    terms.push(...(localeSnapshot?.languages || I18n.languageList()).map(item => item.name));
    return ["settings", "language", I18n.t("settings.language.label"), terms.filter(term => typeof term === "string").join(" ")];
  }
  function searchable() {
    const rows = fields();
    const at = rows.findIndex(([key]) => key === "settings");
    return [...rows.slice(0, at), languageField(),
      ["settings", "appearance-title", t("settings.appearance.title"),
        [t("settings.appearance.light"), t("settings.appearance.dark"), t("settings.appearance.system"),
          t("settings.appearance.orange"), t("settings.appearance.berry"), t("settings.appearance.mint"), t("settings.appearance.blue")].join(" ")],
      ...rows.slice(at)];
  }
  const saved = { settingsRevision: -1 };
  let queue = Promise.resolve();
  const pending = new Set();
  const listeners = new Set();
  let initial;
  let deferredSettings;
  function accept(next) {
    if ((next.settingsRevision ?? 0) < saved.settingsRevision) return;
    Object.assign(saved, next);
    for (const callback of listeners) callback(saved);
  }
  function save(patch) {
    const roleId = page === "habits" ? saved.activeRoleId : undefined;
    const request = queue.then(() => api.saveSettings(patch, roleId)).then(next => {
      if (next.settingsError) throw next.settingsError;
      accept(next);
      return next;
    });
    queue = request.catch(() => {});
    pending.add(request);
    const settled = () => {
      pending.delete(request);
      if (!pending.size && deferredSettings) {
        const next = deferredSettings;
        deferredSettings = null;
        accept(next);
      }
    };
    request.then(settled, settled);
    return request;
  }
  function load(render) {
    listeners.add(render);
    initial = api.getSettings().then(accept).catch(showStatus);
    return initial;
  }
  api.onSettingsChanged?.(next => {
    if (!pending.size || (page === "habits" && next.activeRoleId !== saved.activeRoleId)) accept(next);
    else if (!deferredSettings || next.settingsRevision >= deferredSettings.settingsRevision) deferredSettings = next;
  });
  let beforeFlush;
  api.onWorkspaceFlushRequest?.(async request => {
    document.body.inert = true;
    try {
      while (pending.size) await Promise.all([...pending]);
      await beforeFlush?.();
      await api.workspaceFlushResult({ id: request.id, ok: true });
    } catch (error) {
      document.body.inert = false;
      const reason = error.message === "UNSAVED_CONNECTION" ? "unsaved-model" : undefined;
      if (!reason) showStatus({ key: 'errors.settings.flush_failed' });
      await api.workspaceFlushResult({ id: request.id, ok: false, reason });
    }
  });
  api.onWorkspaceFlushRelease?.(() => { document.body.inert = false; });
  api.onWorkspaceSaveError?.((text, localized) => showStatus(localized || text));

  let activeSubpage;
  function subpage(id, openId) {
    const panel = $(id), overview = $("settings-overview"), trigger = $(openId);
    function set(open, focus = true) {
      panel.hidden = !open;
      overview.hidden = open;
      activeSubpage = open ? { panel, close: () => set(false) } : null;
      if (focus) {
        // 白纸页里滚动的是 .body，不是 document；子页沿用总览的滚动位置会把“返回”藏到页头下面。
        (panel.closest(".body") || document.scrollingElement)?.scrollTo(0, 0);
        // 打开：焦点给子页标题（已在顶部）；返回：焦点回到打开它的按钮，必要时滚到它。
        if (open) panel.querySelector("h2").focus({ preventScroll: true });
        else trigger.focus();
      }
      panel.dispatchEvent(new Event("settings-subpage"));
    }
    trigger.addEventListener("click", () => set(true));
    $(id + "-back").addEventListener("click", () => set(false));
    return set;
  }
  function locate(field) {
    if (field === "dailyTarotEnabled" && !tarotAvailable()) return;
    const node = $(field);
    if (!node) return;
    const sub = node.closest(".subpage");
    if (sub?.hidden) {
      $(sub.id + "-open").click();
      if (sub.hidden) return;
    } else if (!sub && activeSubpage) activeSubpage.close();
    const row = node.closest('[id$="-row"]');
    if (row?.hidden) {
      row.hidden = false;
      node.disabled = true;
      I18n.label(node, 'models.field_unused', undefined, "title");
    }
    // A hidden or disabled control stands in by its field or group. Pages mark those with data-locate-field
    // and data-locate-group, so a redesign that renames its visual classes keeps locating.
    const visible = node.getClientRects().length;
    const target = !visible
      ? node.closest("[data-locate-group]") || $("modelProvider")
      : node.disabled || node.matches(":disabled") ? node.closest("[data-locate-field], [data-locate-group]") : node;
    target?.scrollIntoView({ block: "center" });
    if (target && !target.matches("input, button, select")) target.tabIndex = -1;
    target?.focus({ preventScroll: true });
  }
  let beforeLocate;
  api.onWorkspaceLocate?.(async field => {
    await initial;
    beforeLocate?.(field);
    locate(field);
  });
  function closeSearch() { results.hidden = true; }
  function searchFields() {
    const query = search.value.trim().toLocaleLowerCase();
    results.replaceChildren();
    if (!query) return closeSearch();
    for (const [key, id, label, aliases] of searchable()) {
      const pageLabel = t(labels[key]);
      if (!query.split(/\s+/).every(word => [label, aliases, pageLabel].join(" ").toLocaleLowerCase().includes(word))) continue;
      const row = document.createElement("li"), button = document.createElement("button"), detail = document.createElement("small");
      button.type = "button";
      button.textContent = label;
      detail.textContent = pageLabel;
      button.append(detail); row.append(button); results.append(row);
      button.addEventListener("click", () => {
        closeSearch();
        if (key === page) locate(id);
        else api.workspaceNavigate(key, id).catch(showStatus);
      });
    }
    if (!results.children.length) {
      const row = document.createElement("li");
      row.className = "no-result";
      window.PetUserErrors.renderStatus(row, { key: 'settings.search_empty' });
      results.append(row);
    }
    results.hidden = false;
  }
  search.addEventListener("input", searchFields);
  search.addEventListener("focus", searchFields);
  search.addEventListener("keydown", event => {
    if (event.key !== "ArrowDown" || results.hidden) return;
    results.querySelector("button")?.focus();
    event.preventDefault();
  });
  results.addEventListener("keydown", event => {
    const buttons = [...results.querySelectorAll("button")];
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const index = buttons.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? buttons[index + 1] : buttons[index - 1] || search;
    next?.focus();
    event.preventDefault();
  });
  document.addEventListener("focusin", event => { if (!event.target.closest(".settings-search")) closeSearch(); });
  window.addEventListener("keydown", event => {
    const modal = $("forget-modal");
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || (modal && !modal.hidden)) return;
    if (event.target?.closest?.('[role="combobox"][aria-expanded="true"], .pet-dd-native:open')) return;
    if (!results.hidden) { closeSearch(); search.focus(); closeSearch(); }
    else if (activeSubpage) activeSubpage.close();
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  window.PetSettings = { $, api, saved, save, load, showStatus, subpage, locate, t, locale: () => localeSnapshot,
    ready: () => initial, onBeforeLocate: callback => { beforeLocate = callback; },
    onLocaleChanged: callback => window.addEventListener("pet-language", callback),
    onBeforeFlush: callback => { beforeFlush = callback; } };
})();
