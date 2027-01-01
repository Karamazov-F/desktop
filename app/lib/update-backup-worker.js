"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const { task, options, language } = workerData;
require("./i18n").setLanguage(language);
const data = require("./update-data");
function run() {
  switch (task) {
    case "migration":
    case "install":
      data.createBackup({ ...options, reason: task });
      return; // Don't clone the full manifest onto the main thread.
    case "recover": return data.recoverRestore(options);
    case "find": return data.listBackups(options).find(row => row.schemaVersion === options.maxSchema);
    case "restore": return data.restoreBackup(options);
    case "delete": return data.deleteAllBackups(options);
    default: throw new Error("Unknown backup task");
  }
}
try {
  parentPort.postMessage({ task, result: run() });
} catch (error) {
  if (error.code !== "UPDATE_SOURCE_CHANGED") throw error;
  parentPort.postMessage({ task, sourceChanged: true });
}
