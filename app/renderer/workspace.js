(() => {
  const pages = new Set(["chat", "characters", "memories", "habits", "models", "settings"]);
  const t = (key, params) => PetI18n.t(key, params);
  let lastState = {};
  function applyLocale(snapshot) {
    if (snapshot) PetI18n.loadSnapshot(snapshot);
    PetI18n.applyDom();
    paint(lastState);
  }
  const $ = id => document.getElementById(id);
  const error = $("workspace-error");
  const fold = $("workspace-fold");
  const auto = $("workspace-autonomy");
  const model = $("workspace-model-link");
  let railCollapsed = false;
  let autonomyEnabled = false;

  function paint(state) {
    if (!state) return;
    lastState = { ...lastState, ...state };
    if (lastState.independent) {
      const button = document.querySelector('[data-page="characters"]');
      const label = t("independent.about", { name: lastState.independent.names[PetI18n.getLanguage()] });
      button.querySelector("span").textContent = label;
      button.title = label;
    }
    if (state.error) showError(state.localizedError || state.error);
    if (state.modelStateKey) {
      const label = t(state.modelStateKey);
      $("workspace-model").textContent = label;
      model.title = [label, state.modelName].filter(Boolean).join(" · ");
      model.setAttribute("aria-label", t("workspace.model_label", { status: model.title }));
      model.classList.toggle("configured", state.modelConfigured === true);
    }
    if (pages.has(state.activePage)) {
      document.querySelectorAll("[data-page]").forEach(button => {
        if (button.dataset.page === state.activePage) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
      });
    }
    if (typeof state.railCollapsed === "boolean") {
      railCollapsed = state.railCollapsed;
      document.body.classList.toggle("rail-collapsed", railCollapsed);
      const label = railCollapsed ? t("workspace.unfold") : t("workspace.fold");
      fold.setAttribute("aria-pressed", String(railCollapsed));
      fold.setAttribute("aria-label", label);
      fold.title = label;
      fold.querySelector("span").textContent = label;
      fold.querySelector("img").src = "compose-icons/chevron-" + (railCollapsed ? "right" : "left") + ".svg";
    }
    auto.hidden = lastState.modelConfigured !== true || !lastState.settings;
    if (!auto.hidden) {
      autonomyEnabled = lastState.settings.autonomyEnabled === true;
      const action = autonomyEnabled ? t("workspace.autonomy_pause") : t("workspace.autonomy_start");
      auto.title = action;
      auto.setAttribute("aria-label", action);
      auto.setAttribute("aria-pressed", String(autonomyEnabled));
      auto.querySelector("span").textContent = autonomyEnabled ? t("workspace.autonomy_on") : t("workspace.autonomy_off");
      auto.querySelector("img").src = "compose-icons/play.svg";
    }
  }

  function showError(message) {
    PetUserErrors.renderStatus(error, message);
    error.hidden = false;
  }
  async function perform(operation) {
    error.hidden = true;
    delete lastState.error;
    delete lastState.localizedError;
    try {
      const state = await operation();
      if (state?.ok === false) throw new Error(state.error);
      paint(state);
    } catch (e) { showError(e.message || t("workspace.action_failed")); }
  }
  document.querySelectorAll("[data-page]").forEach(button =>
    button.addEventListener("click", () => perform(() => window.petApi.workspaceNavigate(button.dataset.page))));
  model.addEventListener("click", () => perform(async () => {
    // Resolve the missing field at click time, even if the sidebar has not repainted yet.
    const result = await window.petApi.openModelSetup();
    if (result.ready) return window.petApi.workspaceNavigate("models");
    return result;
  }));
  fold.addEventListener("click", () => perform(() => window.petApi.workspaceRail(!railCollapsed)));
  auto.addEventListener("click", () => perform(() => window.petApi.workspaceAutonomy(!autonomyEnabled, lastState.currentRole?.id ?? null)));
  window.petApi.onWorkspaceState?.(paint);
  let localeRevision = 0;
  window.petApi.onLanguageChanged?.(snapshot => { ++localeRevision; applyLocale(snapshot); });
  applyLocale();
  const localeToken = localeRevision;
  const localeReady = window.petApi.getLocale?.();
  Promise.resolve(localeReady).then(snapshot => { if (localeToken === localeRevision) applyLocale(snapshot); }).catch(() => {});
  perform(() => window.petApi.workspaceBootstrap());
})();
