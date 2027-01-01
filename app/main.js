/**
 * Electron entry. Window, voice, tray, and IPC live under ./main/.
 */
if (process.argv.includes("--pet-screen-grab-helper")) require("./main/screen-grab-helper").start();
else require("./main/protected-start").startProtected().catch(error => {
  console.error("protected startup failed", require("./lib/user-errors").safeErrorDetails(error));
  const { startupErrorTitle, operationErrorMessage } = require("./lib/operation-error");
  require("electron").dialog.showErrorBox(startupErrorTitle(), operationErrorMessage(error));
  require("electron").app.quit();
});
