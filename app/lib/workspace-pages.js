"use strict";
/* Workspace sub-pages: page key -> the state slot that holds its view.
   Each key loads app/renderer/<key>.html inside the workspace window.
   Kept free of Electron so scripts/ui-page-inventory.js can read it. */
const WORKSPACE_PAGES = Object.freeze({ chat: "chatWindow", characters: "charactersWindow", memories: "memoriesWindow", habits: "habitsWindow", models: "modelsWindow", settings: "settingsWindow" });
module.exports = { WORKSPACE_PAGES };
