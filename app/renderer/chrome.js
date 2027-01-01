// Embedded pages keep their own mainFrame and preload; only duplicate chrome is hidden.
if (typeof location !== "undefined" && new URLSearchParams(location.search).get("workspace") === "1") {
  document.body.classList.add("workspace-child");
  // Chat manages its own draft, since its empty composer receives focus on open.
  const page = location.pathname?.split("/").pop().replace(/\.html$/, "");
  if (page && page !== "chat") {
    let editing = false;
    function updateEditor(target) {
      const next = Boolean(target && !target.disabled && !target.readOnly &&
        (target.isContentEditable || target.tagName === "TEXTAREA" ||
        (target.tagName === "INPUT" && /^(text|search|url|tel|password|number|email)$/.test(target.type))));
      if (next === editing) return;
      editing = next;
      winApi().autonomySetBusy?.("workspace-editor:" + page, next);
    }
    document.addEventListener("focusin", event => updateEditor(event.target));
    document.addEventListener("focusout", event => updateEditor(event.relatedTarget));
    window.addEventListener("focus", () => updateEditor(document.activeElement));
    window.addEventListener("blur", () => updateEditor(null));
    winApi().onWorkspacePageHidden?.(() => updateEditor(null));
  }
}

function winApi() {
  return window.petApi || {};
}

document.querySelectorAll("[data-win]").forEach((btn) => {
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const act = btn.getAttribute("data-win");
    const api = winApi();
    if (act === "min") api.windowMin?.();
    if (act === "close") api.windowClose?.();
  });
});

window.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape" && !e.target?.closest?.(".pet-dd-native:open")) winApi().windowClose?.();
});
