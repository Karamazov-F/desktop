"use strict";
// 系统 · 通用 · 界面语言. Switches through set-language (never the generic settings save), so the
// main process saves, applies, tells every window and rebuilds the tray. This section only
// relabels itself on a language change; the rest of the form is left alone (AGENTS 34, 38).
(() => {
  const { $, api, locale } = window.PetSettings;
  const I18n = window.PetI18n;
  const BUSY_AFTER_MS = 300;   // a switch is normally instant; only show progress when it isn't
  const OK_FOR_MS = 4000;      // "✓ changed" stays this long, then fades
  const FADE_MS = 400;
  const section = $("language-label").closest("[data-locate-group]");
  const line = $("language-line"), state = $("language-state"), error = $("language-error"), following = $("language-following");

  let snapshot = locale() || I18n.snapshot();
  // Before the main process answers, whether Windows is being followed is unknown: the note waits, invisible, in its place.
  let known = !!locale();
  // status: "" | "busy" | "ok"; failure: null | { reason, language } (kept until the next action).
  let status = "", failure = null, timers = [], request = 0;

  const dropdown = window.PetDropdown.create(line, { id: "language", labelledBy: "language-label", onSelect: choose });
  line.append(state);

  function nameOf(code) { return snapshot.languages?.find(item => item.code === code)?.name || code; }
  function clearTimers() { timers.forEach(clearTimeout); timers = []; }
  function renderState() {
    state.className = "language-state" + (status === "ok" ? " ok" : "");
    const text = document.createElement("span");
    if (status === "busy") {
      const spin = document.createElement("span");
      spin.className = "language-spin";
      text.textContent = I18n.t("settings.language.switching");
      state.replaceChildren(spin, text);
    } else if (status === "ok") {
      text.textContent = I18n.t("settings.language.changed");
      state.replaceChildren(window.PetDropdown.iconSvg("check"), text);
    } else state.replaceChildren();
  }
  function renderError() {
    error.hidden = !failure;
    error.textContent = !failure ? ""
      : failure.reason === "unavailable" ? I18n.t("settings.language.unavailable", { language: nameOf(failure.language), app: I18n.t("app.name") })
        : I18n.t("settings.language.save_failed");
  }
  function render() {
    I18n.applyDom(section);
    dropdown.setListLabel(I18n.t("settings.language.label"));
    dropdown.setOptions((snapshot.languages || []).map(item => ({
      value: item.code, label: item.name, lang: item.code === "zh" ? "zh-CN" : item.code,
    })), snapshot.language);
    following.classList.toggle("pending", !known);
    following.hidden = known && !snapshot.following;
    renderState();
    renderError();
  }

  async function choose(lang) {
    const previous = snapshot.language;
    // Picking the language already shown is not a switch, and while following it is not a choice either.
    if (lang === previous) { failure = null; renderError(); return; }
    const id = ++request;
    clearTimers();
    status = ""; failure = null;
    renderState(); renderError();
    timers.push(setTimeout(() => {
      if (id !== request) return;
      status = "busy";
      dropdown.setDisabled(true);
      renderState();
    }, BUSY_AFTER_MS));
    let result;
    try { result = await api.setLanguage(lang); }
    catch (_) { result = { ok: false, reason: "save_failed" }; }
    if (id !== request) return;
    clearTimers();
    dropdown.setDisabled(false);
    if (!result?.ok) {
      // Back to what is really in use; the message is in that (old) language.
      status = "";
      failure = { reason: result?.reason === "unavailable" ? "unavailable" : "save_failed", language: lang };
      dropdown.setValue(previous);
      renderState(); renderError();
      return;
    }
    if (!result.changed) {
      // Nothing was broadcast (the language in use did not change): take the main process's word for it.
      try { snapshot = await api.getLocale(); I18n.loadSnapshot(snapshot); known = true; } catch (_) {}
      if (id !== request) return;
      render();
      return;
    }
    status = "ok";
    renderState();
    timers.push(setTimeout(() => state.classList.add("fade"), OK_FOR_MS));
    timers.push(setTimeout(() => { status = ""; renderState(); }, OK_FOR_MS + FADE_MS));
  }

  // The broadcast usually lands before set-language returns; either order ends in the same state.
  window.addEventListener("pet-language", event => {
    snapshot = event.detail;
    known = true;
    const fading = state.classList.contains("fade");
    render();
    if (fading) state.classList.add("fade");
  });
  render();
})();
