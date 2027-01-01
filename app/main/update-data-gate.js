const { t, tOr } = require("../lib/i18n");
const data = require("../lib/update-data");

async function choice(dialog, options) {
  if (!dialog || typeof dialog.showMessageBox !== "function") throw new Error(t("updates.gate.dialog_missing"));
  const result = await dialog.showMessageBox(options);
  return typeof result === "number" ? result : result.response;
}

async function errorBox(dialog, message, location = "") {
  try {
    await choice(dialog, { type: "error", title: tOr("updates.gate.error_title", undefined, "Data protection failed"), message,
      detail: tOr("updates.gate.error_detail", undefined, "The app will leave this data untouched. Check disk permissions and the backup folder, then restart.") +
        (location ? tOr("updates.gate.backup_location", { location }, "\nBackup location: {location}") : ""),
      buttons: [tOr("portable.unwritable.quit", undefined, "Quit")], defaultId: 0, cancelId: 0, noLink: true });
  } catch (error) { console.warn("update data gate dialog unavailable", error.message); }
}

function releasePage(url) {
  if (require("../lib/independent").product) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "github.com" &&
      /^\/Karamazov-F\/desktop\/releases(?:\/|$)/i.test(parsed.pathname) ? parsed.href : null;
  } catch { return null; }
}

async function ensureDataReady({ userData, appVersion, supportedSchema = data.CURRENT_SCHEMA,
  dialog, shell, releaseUrl, stopping = () => false } = {}) {
  if (!userData || !Number.isSafeInteger(supportedSchema) || supportedSchema !== data.CURRENT_SCHEMA) {
    throw new Error(t("updates.gate.config_invalid"));
  }
  try {
    await data.recoverIfNeeded({ userData });
    if (stopping()) return false;
    const version = data.readSchema(userData);
    if (version === supportedSchema) return true;
    if (version === 0) {
      await data.backupForMigration({ userData, appVersion });
      data.writeSchemaOne({ userData, appVersion });
      return true;
    }
    // Schema 0 predates the protected release; restoring it would need another migration.
    const compatible = await data.findCompatibleBackup({ userData, maxSchema: supportedSchema });
    if (stopping()) return false;
    const buttons = compatible ? [t("updates.gate.get_latest"), t("updates.gate.use_previous"), t("portable.unwritable.quit")] :
      [t("updates.gate.get_latest"), t("portable.unwritable.quit")];
    const offline = Boolean(require("../lib/independent").product);
    if (offline) buttons.shift();
    const answer = await choice(dialog, { type: "warning", title: t("updates.gate.future_title"),
      message: t("updates.gate.future_message", { appVersion }),
      detail: compatible ? t("updates.gate.found_backup", { date: compatible.createdAt }) : t("updates.gate.no_backup"),
      buttons, defaultId: offline ? buttons.length - 1 : 0, cancelId: buttons.length - 1, noLink: true });
    if (!offline && answer === 0) {
      const url = releasePage(releaseUrl);
      if (url && shell?.openExternal) await shell.openExternal(url);
      return false;
    }
    if (!compatible || answer !== (offline ? 0 : 1)) return false;
    const confirmed = await choice(dialog, { type: "warning", title: t("updates.gate.restore_title"),
      message: t("updates.gate.restore_message"),
      detail: t("updates.gate.restore_detail", { date: compatible.createdAt, folder: data.backupRoot(userData) }),
      buttons: [t("updates.gate.keep_exit"), t("updates.gate.restore_confirm")], defaultId: 0, cancelId: 0, noLink: true });
    if (confirmed !== 1) return false;
    const restored = await data.restoreInBackground({ userData, backupPath: compatible.path, appVersion, supportedSchema });
    if (stopping()) return false;
    if (restored.cleanupPending) {
      await errorBox(dialog, tOr("updates.gate.cleanup_pending", undefined, "Your older data was restored. Close any apps that may be using the files, then restart Covekin to finish cleanup. Covekin will leave your data untouched until then."));
      return false;
    }
    try {
      const done = await choice(dialog, { type: "info", title: t("updates.gate.restored_title"),
        message: t("updates.gate.restored_message", { date: compatible.createdAt }),
        detail: t("updates.gate.restored_detail", { snapshot: restored.snapshot, exported: restored.exported }) +
          (restored.cleanupPending ? t("updates.gate.cleanup_next") : ""),
        buttons: [t("updates.gate.continue"), t("settings.update.open_backups")], defaultId: 0, cancelId: 0, noLink: true });
      if (done === 1 && shell?.openPath) await shell.openPath(data.backupRoot(userData));
    } catch (error) { console.warn("restore notice unavailable", error.message); }
    return true;
  } catch (error) {
    console.error("data protection failed", require("../lib/user-errors").safeErrorDetails(error));
    if (stopping()) return false;
    await errorBox(dialog, require("../lib/operation-error").operationErrorMessage(error, "data"), data.backupRoot(userData));
    return false;
  }
}

module.exports = { ensureDataReady, releasePage };
