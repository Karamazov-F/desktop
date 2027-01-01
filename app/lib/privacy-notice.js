(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./i18n"));
  else root.PetPrivacyNotice = factory(root.PetI18n);
})(typeof window === "object" ? window : globalThis, function (i18n) {
  // First start: only what the owner should know before using the app. The privacy page has the rest.
  const summary = ({ t = i18n.t } = {}) => [
    t("privacy.first_run.ai"), t("privacy.first_run.chat"), t("privacy.first_run.screen"), t("privacy.first_run.local"),
  ].join("\n\n");
  // The portable build passes its own data folder; the default text names %APPDATA%.
  const paragraphs = ({ t = i18n.t, dataDir = "%APPDATA%\\desktop-pet", backupDir = "%APPDATA%\\desktop-pet-backups", portable = null } = {}) => [
    t("privacy.dialog.ai", { disclosure: t("support.ai_disclosure") }),
    t("privacy.dialog.text_chat"),
    t("privacy.dialog.screen"),
    t("privacy.dialog.voice"),
    [t("privacy.dialog.local_data"), dataDir, t("privacy.dialog.data_controls")].join("\n"),
    portable ? portable.update : t("privacy.dialog.installer_update"),
    portable ? portable.backup : t("privacy.dialog.installer_backup", { backup: backupDir }),
  ];
  const portableParagraphs = ({ dataDir, backupDir, versioned, offline = false, t = i18n.t }) => paragraphs({ t, dataDir, backupDir, portable: {
    update: offline ? t("independent.offline") : t(versioned ? "privacy.portable_update_versioned" : "privacy.portable_update"),
    backup: t("privacy.portable_backup", { backup: backupDir }),
  } });
  const detail = options => paragraphs(options).join("\n\n");
  const portableDetail = options => portableParagraphs(options).join("\n\n");
  return { get DETAIL() { return detail(); }, summary, paragraphs, portableParagraphs, detail, portableDetail };
});
