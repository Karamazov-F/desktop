// Keep the same field and input nodes so a configuration change never loses a draft.
window.PetComposeControls = {
  watch(launcher, mic, onChange) {
    const get = id => document.getElementById(id);
    const input = get("input"), send = get("send"), action = get("model-action");
    const render = entry => {
      // The first status read may still be pending when a hotkey opens the field.
      if (Object.hasOwn(entry, "status") && entry.status === undefined) return;
      const ready = entry.ready;
      get("model-entry").hidden = ready;
      get("model-reason").textContent = ready ? "" : entry.text;
      action.textContent = ready ? "" : entry.action;
      action.onclick = ready ? null : () => entry.open().then(result => {
        if (result?.ready) return window.PetModelEntry.refresh();
      }).catch(console.error);
      for (const control of [input, mic, send]) control.hidden = !ready;
      input.disabled = mic.disabled = !ready;
      if (ready) {
        delete launcher.dataset.needsModel;
        for (const attr of ["title", "aria-label"]) window.PetI18n.label(launcher, "chat.compose.open", null, attr);
      } else {
        launcher.dataset.needsModel = "";
        for (const attr of ["title", "aria-label"]) {
          launcher.removeAttribute(`data-i18n-${attr}`);
          launcher.setAttribute(attr, `${entry.text} ${entry.action}`);
        }
      }
      onChange(ready);
    };
    if (!window.PetModelEntry) return;
    input.disabled = mic.disabled = send.disabled = true;
    window.PetModelEntry.watch(render);
  },
};
