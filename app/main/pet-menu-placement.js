"use strict";

const PADDING = 6;
const PANEL_WIDTH = 230;
const MENU_WIDTH = 452, MENU_HEIGHT = 555;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function petMenuSize(work) {
  return { width: Math.min(MENU_WIDTH, work.width), height: Math.min(MENU_HEIGHT, work.height) };
}

function trayAnchor(cursor, bounds) {
  if (!(bounds?.width > 0 && bounds?.height > 0 &&
      cursor.x >= bounds.x - 2 && cursor.x <= bounds.x + bounds.width + 2 &&
      cursor.y >= bounds.y - 2 && cursor.y <= bounds.y + bounds.height + 2)) return cursor;
  return { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) };
}

function positionPetMenu({ point, work, width, height, source }) {
  const right = work.x + work.width, bottom = work.y + work.height;
  let { x, y } = point;
  if (source !== "tray") {
    return { x: clamp(x, work.x, right - width), y: clamp(y, work.y, bottom - height) };
  }

  // Center the visible menu panel at the tray icon. The rest of the window is for the sub-menu.
  const panelWidth = Math.min(PANEL_WIDTH, Math.floor(width * .54));
  const side = x >= work.x + work.width / 2 ? "right" : "left";
  const panelOffset = side === "right" ? width - panelWidth - PADDING : PADDING;
  const verticalTaskbar = x < work.x || x >= right;
  const edge = y >= work.y + work.height / 2 ? "bottom" : "top";
  x = Math.round(x - panelWidth / 2 - panelOffset);
  y = edge === "bottom" ? Math.min(y, bottom) - height : Math.max(y, work.y);
  if (verticalTaskbar) x = side === "right" ? right - width : work.x;
  return { x: clamp(x, work.x, right - width), y: clamp(y, work.y, bottom - height), side, edge };
}

module.exports = { MENU_WIDTH, MENU_HEIGHT, petMenuSize, trayAnchor, positionPetMenu };
