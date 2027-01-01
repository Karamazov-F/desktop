"use strict";

const { randomUUID } = require("node:crypto");
const { appendChatRow } = require("../lib/chat-log");
const { t } = require("../lib/i18n");

// One owner and one visual group for the whole playback, including waits.
// The player's applied callback fires at most once per executed step.
function beginScriptTimeline(roleId, api, agent = require("../lib/agent"), notify = require("../lib/settings").reportDataRecovery) {
  const version = agent.sessionVersion(roleId), turnId = randomUUID();
  return (role, text) => {
    if (!["script", "script-action"].includes(role) || typeof text !== "string" || !text.trim()) return;
    let row;
    try {
      if (!agent.isSessionCurrent(roleId, version) || api.activePack()?.id !== roleId) return;
      // Older readers (including 0.1.3) only know this exclusion marker.
      // Keep both kinds of timeline entry out of their context and diary.
      row = appendChatRow(api.userData(), roleId, role, text, {
        messageId: randomUUID(), turnId, source: "local-fallback", display_status: "DISPLAYED",
      });
    } catch (error) {
      console.warn("Script history unavailable", error.code || error.name);
      notify(t("chat.log.script_save_failed"));
      return;
    }
    if (!row) return; // Corrupt, unbacked file. The chat store reports this separately.
    const chat = api.state.chatWindow;
    try {
      if (chat && !chat.isDestroyed()) chat.webContents.send("chat-turn", { roleId, version, scriptRow: row });
    } catch { /* The next bootstrap reads the saved row. */ }
  };
}

module.exports = { beginScriptTimeline };
