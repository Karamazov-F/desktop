"use strict";
const { selectScreenSource } = require("./screen-grab");

// Internal one-shot capture backend. No normal boot, windows, tray, model, user
// settings, history, file-backed images, or network client are loaded here.
function start() {
  const { app, desktopCapturer, BrowserWindow, screen } = require("electron");
  if (!process.env.PET_CAPTURE_PROFILE) { app.exit(1); return; }
  app.setPath("userData", process.env.PET_CAPTURE_PROFILE);
  void (async () => {
    try {
      const argument = process.argv.find(value => value.startsWith("--pet-screen-grab-request="));
      if (!argument || argument.length > 4096) throw Error("invalid capture request");
      const {id, displayId, thumbnailSize} = JSON.parse(Buffer.from(argument.split("=")[1], "base64url").toString("utf8"));
      if (!/^[a-f0-9]{32}$/.test(id) || !Number.isInteger(thumbnailSize?.width) ||
          !Number.isInteger(thumbnailSize?.height) || thumbnailSize.width < 1 ||
          thumbnailSize.height < 1 || thumbnailSize.width > 1280 || thumbnailSize.height > 720) throw Error();
      await app.whenReady();
      const sources = await desktopCapturer.getSources({types: ["screen"], thumbnailSize, fetchWindowIcons: false});
      const match = selectScreenSource(sources, displayId, () => screen.getAllDisplays().length);
      if (!match || match.thumbnail.isEmpty() || BrowserWindow.getAllWindows().length) throw Error();
      const frame = match.thumbnail.toJPEG(70);
      process.stdout.end("PET_SCREEN_FRAME:" + id + ":" + frame.toString("base64"), () => app.exit(0));
    } catch (error) { process.stderr.write(String(error.stack) + "\n"); app.exit(1); }
  })();
  setTimeout(() => app.exit(1), 15_000).unref();
}
module.exports = { start };
