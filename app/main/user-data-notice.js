const { displaySaveError } = require("../lib/user-errors");
const settings = require("../lib/settings");
const { petHostOf } = require("./pet-host");
const { t } = require("../lib/i18n");

/**
 * 主进程把一条提示送到桌宠飘字。窗口不在时不发送。
 */
function deliverPetFloat(text, deps) {
  const label = String(text || "").trim();
  if (!label) return false;
  const win = petHostOf(deps && deps.state);
  if (!win || (typeof win.isDestroyed === "function" && win.isDestroyed())) return false;
  if (!deps || typeof deps.floatText !== "function") return false;
  deps.floatText(label);
  return true;
}

// Data recovery must be visible even without an available pet presentation.
// A native dialog preserves the full message, including its backup path.
// The fault's own side supplies `key` (a new backup path, or kind + file for a persistent fault
// without a new backup). While a key's dialog is open callers share one Promise, and once
// shown it is not shown again in this process. Without a key nothing is deduplicated.
const shownUserDataNotices = new Map();
function userDataNoticeKey(kind, filePath, backupPath) {
  if (typeof backupPath === "string" && backupPath) return backupPath;
  if (typeof kind === "string" && kind && typeof filePath === "string" && filePath) return `${kind}:${filePath}`;
  return typeof kind === "string" && kind ? kind : null;
}
function reportUserDataNotice(text, { showMessageBox, showErrorBox }, key) {
  const label = String(text || "").trim();
  if (!label) return Promise.resolve(false);
  const id = typeof key === "string" && key ? key : null;
  if (id && shownUserDataNotices.has(id)) return shownUserDataNotices.get(id);
  const shown = Promise.resolve().then(() => showMessageBox({ type: "warning", title: t("errors.user_data.title"),
    message: label, buttons: [t("common.ok")], noLink: true }))
    .then(() => true, () => { showErrorBox(t("errors.user_data.title"), label); return true; })
    .then(done => { if (id) shownUserDataNotices.set(id, Promise.resolve(done)); return done; });
  if (id) shownUserDataNotices.set(id, shown);
  return shown;
}
function resetUserDataNoticesForTest() { shownUserDataNotices.clear(); }

// 设置保存失败的飘字。带路径、盘符或文件名的系统错误改回固定文案。
function settingsSaveNotice(err) {
  const text = displaySaveError(err);
  if (!text || /[\\/]|settings\.json|\.corrupt|[A-Za-z]:/.test(text)) return settings.SAVE_FAILED;
  return text;
}

function reportSettingsSaveFailure(err, deps) {
  const text = settingsSaveNotice(err);
  const cause = err && err.cause;
  // cause 只进日志，方便排查；界面仍只用上面的固定文案。没有 cause 时不额外打印。
  if (cause) console.warn("settings save failed", text, cause);
  else console.warn("settings save failed", text);
  // float: false 时只记日志，由调用方自己决定飘什么字。
  if (deps && deps.float === false) return false;
  return deliverPetFloat(text, deps);
}

// 桌宠窗口不可见时（例如保存「显示」失败、桌宠仍隐藏），飘字没人看得到，改用系统对话框。
// 对话框还开着时再次失败只记日志，不叠出第二个同样的对话框。
let openSaveDialog = null;
function reportSettingsSaveFailureDialog(err, { showMessageBox, detail = "" } = {}) {
  reportSettingsSaveFailure(err, { float: false });
  if (openSaveDialog) return openSaveDialog;
  if (typeof showMessageBox !== "function") return Promise.resolve(false);
  const options = { type: "warning", title: t("errors.settings_save.title"), message: settingsSaveNotice(err), buttons: [t("common.ok")], noLink: true };
  if (detail) options.detail = detail;
  const shown = Promise.resolve()
    .then(() => showMessageBox(options))
    .then(() => true, (error) => { console.warn("settings save notice failed", error); return false; })
    .finally(() => { if (openSaveDialog === shown) openSaveDialog = null; });
  openSaveDialog = shown;
  return shown;
}

module.exports = { deliverPetFloat, userDataNoticeKey, reportUserDataNotice, resetUserDataNoticesForTest, settingsSaveNotice, reportSettingsSaveFailure, reportSettingsSaveFailureDialog };
