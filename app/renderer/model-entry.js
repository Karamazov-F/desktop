// Only the main process sees credentials or chooses the destination field.
(function (root) {
  "use strict";
  const copy = {
    "missing-key": ["workspace.model_missing", "workspace.connect_model"],
    disabled: ["habits.companion.model_disabled", "models.enabled"],
    "unreadable-key": ["workspace.model_unreadable", "models.entry.reenter"],
    "incomplete-connection": ["workspace.model_incomplete", "models.entry.complete"],
  };
  function createEntry(api, i18n) {
    const listeners = new Set();
    let state, generation = 0, subscribed = false;
    const open = () => api.openModelSetup();
    function describe(status) {
      const keys = Object.hasOwn(copy, status) ? copy[status] : null;
      const ready = status === "ready";
      const actionKey = keys?.[1] || "workspace.connect_model";
      return { status, ready, open,
        text: ready ? "" : i18n.t(keys?.[0] || (status ? "errors.model.setup_hint" : "workspace.model_loading")),
        action: ready ? "" : i18n.t(actionKey) };
    }
    function paint() {
      const entry = describe(state);
      for (const listener of listeners) listener(entry);
    }
    function set(next) {
      if (next === state) return;
      state = next;
      paint();
    }
    async function refresh() {
      const mine = ++generation;
      let next;
      try { next = await api.getModelAvailability(); }
      catch { next = "unavailable"; }
      if (mine === generation) set(next);
      return state === "ready" && next === "ready";
    }
    function watch(listener) {
      listeners.add(listener);
      listener(describe(state));
      if (!subscribed) {
        subscribed = true;
        api.onSettingsChanged?.(settings => {
          if (!settings?.modelAvailability) return;
          generation++;
          set(settings.modelAvailability);
        });
        void refresh();
      }
      return () => listeners.delete(listener);
    }
    return { watch, describe, refresh, repaint: paint, check: refresh };
  }
  if (typeof module === "object" && module.exports) module.exports = { createEntry };
  else root.PetModelEntry = createEntry(root.petApi, root.PetI18n);
})(globalThis);
