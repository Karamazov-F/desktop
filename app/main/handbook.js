"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { t, getLanguage } = require("../lib/i18n");
const { openHandbook } = require("../lib/handbook");
const { readDecoded } = require("../lib/durable-json");

let active = null;
const page = pathToFileURL(path.join(__dirname, "..", "renderer", "characters.html")).href;

function canRead(event, win) {
  return Boolean(win && !win.isDestroyed() && event?.sender && event.sender === win.webContents &&
    event.sender.mainFrame && event.senderFrame === event.sender.mainFrame &&
    event.senderFrame.url?.split(/[?#]/, 1)[0] === page);
}

function registerHandbookIpc(ipcMain) {
  const { product, resourceDir } = require("../lib/independent");
  if (!product?.collection) return;
  const { state, userData, activePack } = require("./state");
  const report = require("../lib/settings").reportDataRecovery;
  try {
    const index = JSON.parse(readDecoded(path.join(resourceDir(), "collection.json"), 256 * 1024).text);
    if (index.schemaVersion !== 1 || index.roleId !== product.roleId) throw new Error("Wrong handbook");
    active = openHandbook({
      index, userData: userData(), report,
      currentRoleId: () => !state.updatePreparing && activePack()?.id,
      changed() {
        const win = state.charactersWindow;
        if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
          try { win.webContents.send("handbook-changed"); } catch { /* The next visit reads from storage. */ }
        }
      },
    });
  } catch {
    active = null;
    report(t("independent.book.unavailable"));
  }

  ipcMain.on("script-expression-painted", (event, token) => require("./pet-expression").confirmPaint(event, token));
  function authorize(event) {
    if (!canRead(event, state.charactersWindow)) throw new Error(t("errors.sender.workspace"));
  }
  ipcMain.handle("get-handbook", (event, ...args) => {
    authorize(event);
    if (args.length) throw new Error("Unexpected handbook arguments");
    return active?.view(getLanguage()) ?? null;
  });
  ipcMain.handle("get-handbook-replay", (event, ...args) => {
    authorize(event);
    const replay = args.length === 1 && active?.replay(args[0], getLanguage());
    if (!replay) throw new Error("Unknown journal entry");
    return replay;
  });
  ipcMain.handle("set-handbook-favorite", (event, ...args) => {
    authorize(event);
    if (args.length !== 2 || !active?.setFavorite(args[0], args[1])) throw new Error("Cannot save journal favorite");
    return true;
  });
}

module.exports = { registerHandbookIpc, getActive: () => active, canRead };
