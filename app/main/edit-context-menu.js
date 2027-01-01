const { t } = require("../lib/i18n");

const openMenus = new WeakMap();

function editMenuItems({ isEditable, editFlags = {}, selectionText = "" } = {}) {
  const copy = { action: "copy", labelKey: "edit_menu.copy", enabled: Boolean(editFlags.canCopy) };
  if (!isEditable) return selectionText ? [copy] : [];
  return [
    { action: "cut", labelKey: "edit_menu.cut", enabled: Boolean(editFlags.canCut) },
    copy,
    { action: "paste", labelKey: "edit_menu.paste", enabled: Boolean(editFlags.canPaste) },
    { action: "selectAll", labelKey: "edit_menu.select_all", enabled: Boolean(editFlags.canSelectAll) },
  ];
}

function isEditContextMenuOpen(win) {
  return openMenus.has(win);
}

function deferUntilEditContextMenuCloses(win, callback) {
  const popup = openMenus.get(win);
  if (!popup) return false;
  popup.afterClose = callback;
  return true;
}

function popupEditContextMenu(win, params, { Menu } = require("electron")) {
  if (win.isDestroyed() || isEditContextMenuOpen(win)) return;
  const items = editMenuItems(params);
  if (!items.length) return;
  const contents = win.webContents;
  const popup = { afterClose: null, actionSelected: false };
  openMenus.set(win, popup);
  try {
    const menu = Menu.buildFromTemplate(items.map(({ action, labelKey, enabled }) => ({
      label: t(labelKey), enabled,
      click() {
        popup.actionSelected = true;
        if (!contents.isDestroyed()) contents[action]();
      },
    })));
    menu.popup({ window: win.nativeWindow || win, frame: params.frame, sourceType: params.menuSourceType, callback() {
      if (openMenus.get(win) !== popup) return;
      openMenus.delete(win);
      if (!popup.actionSelected && !win.isDestroyed()) popup.afterClose?.();
    } });
  } catch (error) {
    if (openMenus.get(win) === popup) openMenus.delete(win);
    console.warn("Edit context menu popup failed:", error);
  }
}

module.exports = { editMenuItems, isEditContextMenuOpen, deferUntilEditContextMenuCloses, popupEditContextMenu };
