"use strict";
const { PRODUCT_NAME } = require("./brand");
const { tOr } = require("./i18n");

// These messages are the last thing a user sees when startup, data protection or an import fails, and the failure
// can be the very one that makes app/locales unreadable (missing install files, no permission). Each key keeps a
// built-in English last-resort fallback here; with a readable locale table, the active language table is used as usual.
const BUILT_IN = {
  "errors.startup.title": "{app} could not start safely",
  "errors.operation.message": "{prefix} {reason}",
  "errors.operation.import_prefix": "Character pack wasn't imported.",
  "errors.operation.data_prefix": "Couldn't protect your data.",
  "errors.operation.startup_prefix": "{app} could not start safely.",
  "errors.operation.permission": "Access denied. Check file and folder permissions and try again.",
  "errors.operation.no_space": "Not enough disk space. Free up space and retry.",
  "errors.operation.busy": "Another app is using a file. Close that app and try again.",
  "errors.operation.import_missing": "A selected file is missing. Choose a complete character pack.",
  "errors.operation.missing": "A required file is missing. Check the installation and data folder, then retry.",
  "errors.operation.import_ratio": "Compression ratio exceeds the limit. Ask the author for a compatible character pack.",
  "errors.operation.import_limit": "Pack size or file count exceeds the limit. Ask the author for a compatible character pack.",
  "errors.operation.import_version": "This pack needs a newer {app} version. Update and try again.",
  "errors.operation.import_action_texts": "The character pack has an invalid action text table or reference. Please obtain a corrected pack from its author.",
  "errors.operation.import_other": "This pack is invalid or missing assets. Get a complete pack from its author and try again.",
  "errors.operation.data_version": "Invalid data version marker. Originals kept. Check the backup folder and reopen {app}.",
  "errors.operation.data_other": "Couldn't verify data or backups. Keep existing files, check the backup folder and permissions, then retry.",
  "errors.operation.startup_other": "Reopen {app}. If it still fails, check app files and data folder permissions.",
};
const text = (key, params) => tOr(key, params, BUILT_IN[key]);

// The title of the startup-failure dialog, which needs the same last resort as its message.
function startupErrorTitle() {
  return text("errors.startup.title", { app: PRODUCT_NAME });
}

function operationErrorMessage(error, operation = "startup") {
  const code = error?.code || error?.cause?.code;
  const raw = String(error?.message || error || "");
  const app = PRODUCT_NAME;
  const prefix = text(operation === "import" ? "errors.operation.import_prefix" : operation === "data" ? "errors.operation.data_prefix" : "errors.operation.startup_prefix", { app });
  // safe-path marks its limit errors; the text patterns catch messages that other files still throw in Chinese.
  const ratio = error?.importLimit === "ratio" || /压缩比/.test(raw); // i18n-keep: 识别 safe-path.js 以外抛出的内部原文
  const limit = code === "DPET_IMPORT_LIMIT" || error?.importLimit === "size" || /上限/.test(raw); // i18n-keep: 识别 dpet.js、dpet-prepare-worker.js 抛出的内部原文
  const packVersion = code === "DPET_IMPORT_VERSION" || /不支持的角色动画资源版本/.test(raw); // i18n-keep: 识别 dpet.js 抛出的内部原文
  const dataVersion = code === "UPDATE_DATA_SCHEMA";
  let key;
  if (operation === "import" && code === "DPET_ACTION_TEXTS") key = "errors.operation.import_action_texts";
  else if (["EACCES", "EPERM"].includes(code)) key = "errors.operation.permission";
  else if (code === "ENOSPC") key = "errors.operation.no_space";
  else if (["EBUSY", "ETXTBSY"].includes(code)) key = "errors.operation.busy";
  else if (code === "ENOENT") key = operation === "import" ? "errors.operation.import_missing" : "errors.operation.missing";
  else if (operation === "import" && ratio) key = "errors.operation.import_ratio";
  else if (operation === "import" && limit) key = "errors.operation.import_limit";
  else if (operation === "import" && packVersion) key = "errors.operation.import_version";
  else if (operation === "import") key = "errors.operation.import_other";
  else if (operation === "data" && dataVersion) key = "errors.operation.data_version";
  else if (operation === "data") key = "errors.operation.data_other";
  else key = "errors.operation.startup_other";
  // One key joins the two sentences so each language picks its own spacing.
  return text("errors.operation.message", { prefix, reason: text(key, { app }) });
}

module.exports = { operationErrorMessage, startupErrorTitle };
