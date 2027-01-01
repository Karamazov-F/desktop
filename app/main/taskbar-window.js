"use strict";
const { WINDOW_ICON_PATH } = require("../lib/brand");

function create(BrowserWindow, options) {
  return new BrowserWindow({ ...options, icon: WINDOW_ICON_PATH });
}

module.exports = { create };
