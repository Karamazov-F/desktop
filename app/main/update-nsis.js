"use strict";
const { NsisUpdater } = require("electron-updater");

// electron-updater 6.8.9 otherwise persists and sends a staging device UUID.
// We do not use staged rollouts; strip that header and never create the UUID.
class PrivateNsisUpdater extends NsisUpdater {
  async getOrCreateStagingUserId() { return "00000000-0000-0000-0000-000000000000"; }
  computeFinalHeaders(headers) {
    const result = super.computeFinalHeaders(headers);
    delete result["x-user-staging-id"];
    return result;
  }
  quitAndInstall(...args) {
    let failure;
    const onError = error => { failure = error; };
    this.once("error", onError);
    try { super.quitAndInstall(...args); }
    finally { this.removeListener("error", onError); }
    if (failure) throw failure;
  }
}
function createNsisUpdater(url) {
  const updater = new PrivateNsisUpdater({ provider: "generic", url, useMultipleRangeRequest: false });
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  return updater;
}
module.exports = { PrivateNsisUpdater, createNsisUpdater };
