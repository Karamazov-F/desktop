"use strict";
const { t, tOr } = require("../lib/i18n");
const failures = {
  clear: { key: "display.clear_failed", fallback: "Couldn't clear the pet's previous image. Try again or restart {app}." },
  relocate: { key: "display.relocate_failed", fallback: "Couldn't change the pet's display state. Try again or restart {app}." },
  ready: { key: "display.ready_failed", fallback: "Couldn't load the pet's image. Try again or restart {app}." },
  show: { key: "display.show_failed", fallback: "Couldn't display the pet. Try again or restart {app}." },
};
const statusLabels = {
  clear: { key: "display.status_clear", fallback: "Couldn't clear the previous image (click for details)" },
  relocate: { key: "display.status_relocate", fallback: "Couldn't change display state (click for details)" },
  ready: { key: "display.status_ready", fallback: "Couldn't load the pet (click for details)" },
  show: { key: "display.status_show", fallback: "Couldn't display the pet (click for details)" },
};
const otherStatus = { key: "display.status_other", fallback: "Pet display issue (click for details)" };
const translate = ({ key, fallback }) => tOr(key, undefined, fallback);
const displayNoticeTitle = () => tOr("display.notice_title", undefined, "Pet display notice");
function displayFailure(kind) {
  const message = failures[kind];
  return { text: translate(message), message };
}

// Display failures never enter the settings data-recovery queue.
function createPetDisplayNotice({ getWindows = () => [], isVisible = win => win.isVisible(),
  send = () => {}, balloon = () => {}, setStatusEntry = () => {} } = {}) {
  let owner = null, notice = null, revision = 0;
  const reported = new Set();
  const deliver = (win, event) => { try { send(win, { ...event }); return true; } catch { return false; } };
  const showDetails = () => {
    if (notice) balloon({ title: displayNoticeTitle(), content: notice.message ? translate(notice.message) : notice.text,
      noSound: true, respectQuietTime: true });
  };
  function publish(input) {
    const event = { ...input };
    if (!Number.isSafeInteger(event.epoch) || (owner && event.epoch < owner.epoch)) return;
    if (event.kind === "context") {
      event.revision = ++revision;
      owner = event; notice = null; reported.clear(); setStatusEntry(null);
      for (const win of getWindows()) deliver(win, event);
      return;
    }
    if (!owner || event.packId !== owner.packId || event.epoch !== owner.epoch) return;
    // A successful presentation resolves all display failures in this ownership epoch.
    if (event.resolved) {
      event.revision = ++revision;
      notice = null; reported.clear(); setStatusEntry(null);
      for (const win of getWindows()) deliver(win, event);
      return;
    }
    const key = JSON.stringify([event.packId, event.epoch, event.kind]);
    if (reported.has(key)) return;
    event.revision = ++revision;
    reported.add(key); notice = event;
    setStatusEntry({ get label() { return translate(Object.hasOwn(statusLabels, event.kind) ? statusLabels[event.kind] : otherStatus); },
      click: showDetails });
    for (const win of getWindows()) {
      if (isVisible(win) && deliver(win, event)) return;
    }
    showDetails();
  }
  return { publish, showDetails, snapshot: () => ({ context: owner && { ...owner, revision }, notice: notice && { ...notice } }) };
}
function registerPetDisplayNoticeIpc(ipc, { getPages, getSnapshot, showDetails }) {
  const authorize = event => {
    const own = getPages().some(({ win, page }) => win && !win.isDestroyed() &&
      event?.sender === win.webContents && win.webContents.mainFrame &&
      event.senderFrame === win.webContents.mainFrame && win.webContents.getURL().split(/[?#]/)[0] === page);
    if (!own) throw new Error(t("display.invalid_sender"));
  };
  ipc.handle("pet-display-notice", event => { authorize(event); return getSnapshot(); });
  ipc.handle("pet-display-notice-details", event => { authorize(event); return showDetails?.(); });
}
module.exports = { createPetDisplayNotice, registerPetDisplayNoticeIpc, displayFailure, displayNoticeTitle };
