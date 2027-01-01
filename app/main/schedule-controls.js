"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const paths = require("../lib/paths");
const { t } = require("../lib/i18n");
const { createScheduleControls, failure, isMutationRequest } = require("../lib/schedule-controls");

function notifyScheduleChanged(roleId, roleChanged) {
  const win = require("./state").state.memoriesWindow;
  if (!win || win.isDestroyed()) return;
  try {
    if (roleChanged) win.webContents.send("pack-changed", roleId);
    else win.webContents.send("schedule-changed", { roleId });
  }
  catch (error) { console.warn("schedule page refresh failed", error?.name || "Error"); }
}

function currentRoleId() {
  return require("./state").activePack()?.id;
}

function createChatSchedule({ roleId, clock, isTurnCurrent, requestedAt }) {
  const schedules = require("./scheduled-events");
  if (!schedules.getStore()) return undefined;
  const start = requestedAt ?? clock.now().utcMs;
  return (args, delayMs) => {
    const store = schedules.getStore();
    if (!store || require("./state").state.updatePreparing) return { ...failure("storage"), error: t("schedule.error.storage") };
    const due = delayMs === undefined ? undefined : start + delayMs;
    const result = createScheduleControls({ store, currentRoleId, clock }).create(roleId, args, isTurnCurrent, due);
    if (!result.ok) return { ...result, error: t(result.errorKey) };
    const { id, title, at, timezone, yearly } = result;
    return { ok: true, id, yearly, confirmation: t("schedule.create.confirmation", { title, at: at.replace("T", " "), timezone }) };
  };
}

function registerScheduleControlsIpc(ipcMain, { clock, state, dialog, nativeWindowFor, getStore, currentRoleId,
  pendingWithdrawal, cancelReminder }) {
  const page = pathToFileURL(path.join(paths.appDir(), "renderer", "memories.html")).href;
  function ownedWindow(event) {
    const win = state.memoriesWindow;
    if (!win || win.isDestroyed()) return null;
    const contents = win.webContents;
    return event?.sender === contents && contents.mainFrame && event.senderFrame === contents.mainFrame &&
      event.senderFrame.url?.split(/[?#]/, 1)[0] === page ? win : null;
  }

  function assertSender(event) {
    const win = ownedWindow(event);
    if (!win) throw new Error(t("schedule.error.invalid_request"));
    return win;
  }

  function controls() {
    const store = getStore();
    return store && createScheduleControls({ store, currentRoleId, clock });
  }

  ipcMain.handle("schedule-list", (event, request) => {
    assertSender(event);
    if (request !== undefined) return failure("invalid_request");
    return controls()?.list() ?? failure("storage");
  });

  ipcMain.handle("schedule-delete", async (event, request) => {
    const win = assertSender(event);
    if (!isMutationRequest(request)) return failure("invalid_request");
    const { roleId, id } = request;
    if (roleId !== currentRoleId()) return failure("role_changed");
    if (state.updatePreparing) return failure("storage");
    const api = controls();
    if (!api) return failure("storage");
    const list = api.list();
    if (!list.ok) return list;
    if (list.readOnly) return failure("read_only");
    const item = list.events.find(entry => entry.id === id);
    if (!item) return failure("not_found");

    const owner = nativeWindowFor(win);
    if (!owner || owner.isDestroyed()) return failure("invalid_request");
    const result = await dialog.showMessageBox(owner, {
      type: "warning", title: t("schedule.delete.confirm_title"), message: t("schedule.delete.confirm_detail", { title: item.title }),
      buttons: [t("memories.cancel"), t("schedule.delete.confirm_button")], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (result.response !== 1) return { ok: false, cancelled: true };
    if (ownedWindow(event) !== win) return failure("invalid_request");
    if (state.updatePreparing) return failure("storage");
    const outcome = api.delete(request, pendingWithdrawal(roleId, id));
    if (outcome.ok) cancelReminder("event-deleted", roleId, id);
    return outcome;
  });

  ipcMain.handle("schedule-restore", (event, request) => {
    assertSender(event);
    if (!isMutationRequest(request)) return failure("invalid_request");
    if (request.roleId !== currentRoleId()) return failure("role_changed");
    if (state.updatePreparing) return failure("storage");
    return controls()?.restore(request) ?? failure("storage");
  });
}

module.exports = { createChatSchedule, notifyScheduleChanged, registerScheduleControlsIpc };
