/**
 * User-facing copy. Technical detail stays in logs.
 * Loaded from Node (module.exports) and from renderer pages (PetUserErrors).
 */
// Text lives in app/locales/strings.csv; read it on each use so it follows the current language.
function userErrorText(key, params, fallback) {
  const i18n = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
  return i18n ? i18n.tOr(key, params, fallback) : fallback ?? key;
}
function modelTestFallback() {
  return statusText("models.test.unknown");
}
function saveErrorText() {
  return userErrorText("errors.save_failed", undefined, "Couldn't save. Try again.");
}
const modelUsageLabels = {
  chat: "workspace.chat",
  autonomy: "workspace.autonomy",
  diary: "diary.cover_title_unknown",
  context: "models.usage.context",
  "context-warm": "models.usage.context_warm",
  vision: "models.usage.vision",
  chatter: "models.usage.chatter",
  other: "models.usage.other",
};

// Status keys from the pages and their IPC results, independent of the fallback copy.
const settingsStatusKeys = {
  settings: [
    "memories.clear.need_phrase", "memories.clear.no_role",
    "memories.clear.role_changed", "memories.clear.context_failed",
    "memories.clear.diary_failed", "memories.clear.tarot_failed",
    "memories.clear.local_data_failed", "memories.clear.memory_unconfirmed_basic", "memories.clear.schedule_failed_basic",
    "memories.clear.memory_unconfirmed", "memories.clear.chat_failed",
    "chat.log.cleared_backup", "settings.data.clear_failed",
    "settings.data.clear_done", "settings.diagnostic.preparing",
    "settings.diagnostic.cancelled", "settings.diagnostic.partial",
    "settings.diagnostic.saved", "settings.diagnostic.failed",
    "settings.diagnostic.last_partial", "settings.diagnostic.last_saved",
  ],
  models: [
    "models.status.verified", "models.status.test_failed",
    "models.status.untested", "models.status.key_unreadable",
    "models.status.key_missing", "models.status.key_saved",
    "models.status.draft_key", "models.status.draft_clear",
    "models.status.draft_credential", "models.status.draft_custom_origin",
    "models.status.custom_key_missing", "models.status.editor_key_unreadable",
    "models.status.editor_key_missing", "models.status.editor_key_saved",
    "models.status.dirty", "models.status.confirm_remove_key",
    "models.status.saving", "models.status.saved",
    "models.status.discarded", "models.status.activated",
    "models.status.toggle_saved", "models.status.testing",
    "models.status.test_unavailable", "models.status.close_unsaved",
    "models.test.missing_key", "models.test.key_unreadable",
    "models.test.authentication", "models.test.model_permission",
    "models.test.timeout", "models.test.cancelled",
    "models.test.rate_limited", "models.test.quota",
    "models.test.unknown", "models.test.stale",
    "models.test.busy", "models.test.eligibility_pending",
    "models.test.region_workspace", "models.test.address",
    "models.test.model", "models.test.open_page",
    "models.test.success", "models.test.claude_workspace",
    "models.test.cancel_page", "errors.model.provider_invalid",
    "errors.model.oauth_pending", "errors.model.protocol_invalid",
    "errors.model.region_invalid", "errors.model.workspace_invalid",
    "models.usage.loading", "models.usage.role",
    "models.usage.summary", "models.usage.group_count",
    "models.usage.scope", "models.usage.failed",
    ...Object.values(modelUsageLabels),
  ],
  audio: [
    "voice.input.opening", "models.audio.idle",
    "models.audio.ended", "models.audio.refreshed",
    "models.audio.none", "models.audio.list_failed",
    "models.audio.saved", "models.audio.save_failed",
    "models.audio.recording", "models.audio.denied",
    "models.audio.device_unavailable", "models.audio.start_failed",
    "models.audio.blurred", "models.audio.unsupported",
  ],
  shared: [
    "settings.search_empty", "errors.update_preparing",
    "errors.sender.settings_page", "errors.key_save.no_encryption",
    "errors.key_save.nothing_else", "settings.field.other",
    "common.list_separator", "errors.workspace.save_timeout",
    "errors.workspace.model_unsaved", "errors.workspace.save_failed",
    "errors.workspace.save_incomplete", "errors.workspace.editor_closed",
    "errors.workspace.editor_crashed", "errors.settings.recovered",
    "errors.settings.unbacked", "errors.settings.save_failed",
    "errors.settings.corrupt_unbacked", "errors.settings.key_migration_failed",
    "errors.settings.format_invalid", "errors.settings.not_utf8",
    "errors.settings.empty_file", "errors.settings.invalid_json",
    "errors.settings.not_object", "errors.settings.invalid",
    "errors.settings.nest_position_invalid", "errors.settings.screen_rules_invalid",
    "errors.settings.mic_device_invalid", "errors.settings.wallpaper_display_invalid",
    "errors.settings.language_invalid", "errors.settings.wallpaper_enabled_invalid",
    "errors.settings.idle_activity_invalid", "errors.settings.scale_invalid",
    "errors.settings.autonomy_enabled_invalid", "errors.settings.pack_id_invalid",
    "errors.settings.encryption_unavailable", "errors.settings.hotkey_conflict",
    "errors.settings.flush_failed", "errors.model.url_invalid",
    "errors.model.https_only", "errors.model.deepseek_host",
    "errors.model.name_invalid", "errors.model.url_long",
    "errors.model.connection_invalid", "errors.model.workspace_required",
    "errors.model.provider_selection_invalid", "errors.model.connection_options_invalid",
    "errors.model.api_key_invalid",
  ],
};
const settingsNoticeFallbacks = {
  "errors.settings.recovered": "Couldn't read settings. A backup is in the same folder. Defaults restored. Reenter your API Key and shortcuts.",
  "errors.settings.unbacked": "Couldn't read or back up settings. Defaults are in use for now. Changes can't be saved.",
  "errors.settings.save_failed": "Couldn't save settings. Original file kept. Try again later.",
  "errors.settings.corrupt_unbacked": "Couldn't read or back up settings. Changes weren't saved. Close apps that may be using the file and restart {app}.",
  "errors.settings.key_migration_failed": "Couldn't save the encrypted key. Original settings kept. Check data folder permissions, then restart and retry.",
  "errors.settings.format_invalid": "Bad settings format: {reason}",
  "errors.settings.not_utf8": "Not UTF-8 text",
  "errors.settings.empty_file": "Empty file",
  "errors.settings.invalid_json": "Can't parse JSON",
  "errors.settings.not_object": "Expected an object",
  "errors.model.deepseek_host": "Only {host} is allowed",
  "errors.key_save.no_encryption": "System encryption unavailable. Saved: {saved}. API Key wasn't saved.",
  "errors.key_save.nothing_else": "No other changes",
  "settings.field.other": "Other settings",
  "common.list_separator": ", ",
  "models.audio.list_failed": "Couldn't list microphones. Check your devices or try again later.",
  "models.audio.save_failed": "Couldn't save microphone choice. Try again.",
  "models.audio.denied": "Recording was denied. Reopen {app} and try again. If it still fails, export voice diagnostics.",
  "models.audio.device_unavailable": "Selected microphone is unavailable. Refresh or use the system default.",
  "models.audio.start_failed": "Couldn't start the test. Check if another app is using the mic and retry.",
  "models.audio.unsupported": "Audio devices are unavailable here. Reopen Settings.",
  "settings.diagnostic.failed": "Couldn't save the bundle. Check folder permissions and retry.",
  "settings.search_empty": "No settings found. Try “screen,” “voice,” or “updates.”",
  "models.status.confirm_remove_key": "Save to remove this connection's key. Continue?",
  "models.usage.failed": "Couldn't load usage. Refresh and try again.",
  "models.usage.scope": "This character's requests among the app's last 32 since launch. Costs are unknown.",
  "models.usage.summary": "{role} · {requests} requests · {input} input tokens · {output} output tokens · {unknown} with unknown usage",
  "models.usage.role": "This character",
  "models.usage.context": "Context cleanup",
  "models.usage.context_warm": "Context prep",
  "models.usage.vision": "Screen analysis",
  "models.usage.chatter": "Chatter",
  "models.usage.other": "Other",
  "models.usage.group_count": "{label}: {count}",
  "memories.clear.need_phrase": "Enter {phrase}, then confirm.",
  "memories.clear.no_role": "No character to clear.",
  "memories.clear.role_changed": "Character changed. Reopen the confirmation.",
  "memories.clear.context_failed": "Couldn't clear the chat context. Diary, chats, and memories are intact. Check local data and retry.",
  "memories.clear.diary_failed": "Couldn't clear the diary. Chats and memories are intact. Check local data and retry.",
  "memories.clear.tarot_failed": "Diary cleared. Tarot history couldn't be cleared. Chats and memories are intact. Check local data and retry.",
  "memories.clear.local_data_failed": "Diary cleared. Some local records couldn't be cleared. Chats and memories are intact. Check local data and retry.",
  "memories.clear.memory_unconfirmed_basic": "Diary cleared. Memory deletion is unconfirmed, and chats are intact. Back up and check local data.",
  "memories.clear.schedule_failed_basic": "Diary and memories cleared. Reminder removal failed. Chats kept.",
  "memories.clear.memory_unconfirmed": "Diary and tarot history cleared. Memory deletion is unconfirmed, and chats are intact. Back up and check local data.",
  "memories.clear.chat_failed": "Memories cleared. Chats couldn't be cleared. Back up and check your local data.",
  "chat.log.cleared_backup": "Couldn’t read chat history. The original was backed up in the same folder, and this chat was cleared.",
  "settings.data.clear_failed": "Deletion failed.",
  "settings.data.clear_done": "This character's memories and chats were cleared.",
  "settings.diagnostic.preparing": "Preparing diagnostic bundle…",
  "settings.diagnostic.cancelled": "Export canceled.",
  "settings.diagnostic.partial": "Bundle saved. Some data couldn't be collected.",
  "settings.diagnostic.saved": "Diagnostic bundle saved.",
  "settings.diagnostic.last_partial": "Last bundle saved. Some data couldn't be collected.",
  "settings.diagnostic.last_saved": "The last diagnostic bundle was saved.",
  "models.status.verified": "Test passed",
  "models.status.test_failed": "Test failed",
  "models.status.untested": "Not tested",
  "models.status.key_unreadable": "Can't read key",
  "models.status.key_missing": "Save a key",
  "models.status.key_saved": "Key saved",
  "models.status.draft_key": "Key unsaved.",
  "models.status.draft_clear": "Saving clears this connection's key.",
  "models.status.draft_credential": "Region or workspace changed. Save the connection to see its key status.",
  "models.status.draft_custom_origin": "Endpoint URL changed. Save to see the key status.",
  "models.status.custom_key_missing": "No key saved for this endpoint. Enter one.",
  "models.status.editor_key_unreadable": "Can't read the saved key. Enter it again.",
  "models.status.editor_key_missing": "No saved key.",
  "models.status.editor_key_saved": "Key saved.",
  "models.status.dirty": "Unsaved connection changes.",
  "models.status.saving": "Saving connection…",
  "models.status.saved": "Connection saved.",
  "models.status.discarded": "Discarded unsaved changes to the connection.",
  "models.status.activated": "Connection is now active.",
  "models.status.toggle_saved": "Saved.",
  "models.status.testing": "Sending a small test request using the saved connection…",
  "models.status.test_unavailable": "Couldn't complete the connection test. Try again later.",
  "models.status.close_unsaved": "Save or discard your connection changes in Model & Voice before closing.",
  "models.test.missing_key": "Save the model key first.",
  "models.test.key_unreadable": "Can't read the saved key. Enter it again and save.",
  "models.test.authentication": "Credentials rejected. Check your provider, region, and credentials, then retry.",
  "models.test.model_permission": "This model is unavailable. Check the model name and permissions.",
  "models.test.timeout": "Connection timed out. Check your network and API URL.",
  "models.test.cancelled": "Connection test canceled.",
  "models.test.rate_limited": "Too many requests. Try again later.",
  "models.test.quota": "Provider quota reached. Check your account usage.",
  "models.test.unknown": "Couldn't finish the test. Try again later. If it keeps failing, export diagnostics.",
  "models.test.stale": "Config changed. Test the saved configuration again.",
  "models.test.busy": "Testing connection…",
  "models.test.eligibility_pending": "ChatGPT account eligibility pending.",
  "models.test.region_workspace": "Enter workspace details for the selected region.",
  "models.test.address": "Enter a valid endpoint URL.",
  "models.test.model": "Enter a text model name.",
  "models.test.open_page": "Open Model & Voice to test.",
  "models.test.success": "Connected ({elapsedMs} ms).",
  "models.test.claude_workspace": "Enter the Claude workspace ID.",
  "models.test.cancel_page": "Cancel the test from Model & Voice.",
  "errors.model.provider_invalid": "Invalid provider",
  "errors.model.oauth_pending": "ChatGPT sign-in eligibility is still under review",
  "errors.model.protocol_invalid": "Invalid model protocol",
  "errors.model.region_invalid": "Invalid provider region",
  "errors.model.workspace_invalid": "Enter a valid workspace ID",
  "models.usage.loading": "Loading…",
  "voice.input.opening": "Opening microphone…",
  "models.audio.idle": "The test shows live levels without saving audio or transcribing.",
  "models.audio.ended": "Test ended. No audio saved.",
  "models.audio.refreshed": "Devices refreshed. Some names may require permission to show.",
  "models.audio.none": "No microphone found. Connect one and refresh.",
  "models.audio.saved": "Microphone saved.",
  "models.audio.recording": "Testing for up to 5 seconds. Watch the level meter. No audio is saved.",
  "models.audio.blurred": "Test stopped when you left Settings.",
  "errors.update_preparing": "Preparing the update. Please wait.",
  "errors.sender.settings_page": "This page can't save these settings.",
  "errors.workspace.save_timeout": "Still saving. Check Settings or the character editor and retry.",
  "errors.workspace.model_unsaved": "Unsaved model connection. Save or discard changes in Model & voice.",
  "errors.workspace.save_failed": "Save failed. Check Settings or Characters and retry.",
  "errors.workspace.save_incomplete": "Still saving. Try again shortly.",
  "errors.workspace.editor_closed": "Editor closed before save confirmation. Reopen it to check.",
  "errors.workspace.editor_crashed": "Editor stopped before save confirmation. Check other editors and retry.",
  "errors.settings.invalid": "Invalid settings",
  "errors.settings.nest_position_invalid": "Invalid desktop nest position",
  "errors.settings.screen_rules_invalid": "Invalid screen permission rules",
  "errors.settings.mic_device_invalid": "Invalid microphone. Select a device again.",
  "errors.settings.wallpaper_display_invalid": "Invalid display",
  "errors.settings.language_invalid": "Invalid language. Select another.",
  "errors.settings.wallpaper_enabled_invalid": "Wallpaper must be on or off",
  "errors.settings.idle_activity_invalid": "Invalid pet activity. Choose again.",
  "errors.settings.scale_invalid": "Pet size must be a number between 50% and 200%",
  "errors.settings.autonomy_enabled_invalid": "Autonomy must be on or off",
  "errors.settings.pack_id_invalid": "Invalid character pack ID",
  "errors.settings.encryption_unavailable": "System encryption unavailable. Can't save the API Key.",
  "errors.settings.hotkey_conflict": "Hide and voice need different shortcuts",
  "errors.settings.flush_failed": "Settings aren't saved. Check the error before closing.",
  "errors.model.url_invalid": "Invalid endpoint URL",
  "errors.model.https_only": "Endpoint must use HTTPS",
  "errors.model.name_invalid": "Invalid model name",
  "errors.model.url_long": "URL is too long",
  "errors.model.connection_invalid": "Invalid connection for this provider",
  "errors.model.workspace_required": "Enter a workspace ID for the selected region first",
  "errors.model.provider_selection_invalid": "Invalid provider",
  "errors.model.connection_options_invalid": "Invalid connection options",
  "errors.model.api_key_invalid": "Invalid API Key",
  "workspace.chat": "Chat",
  "workspace.autonomy": "Autonomy",
  "diary.cover_title_unknown": "Diary",
};
function statusParams(key, params) {
  if (key === "errors.key_save.no_encryption" && params?.savedKeys) return { saved: savedFieldLabels(params.savedKeys) };
  if (key === "errors.settings.format_invalid" && params?.reasonKey) return { reason: statusText(params.reasonKey) };
  return params;
}
function statusFallback(key, params, fallback) {
  const template = Object.hasOwn(settingsNoticeFallbacks, key) ? settingsNoticeFallbacks[key] : "";
  return (template && userErrorText(key, params, template)) || fallback?.() || saveErrorText();
}
function statusText(key, params, fallback) {
  const values = statusParams(key, params);
  return userErrorText(key, values, "") || statusFallback(key, values, fallback);
}
function renderStatus(node, message) {
  if (typeof message?.key === "string") {
    const { label } = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
    const { key, params, fallback } = message;
    label(node, key, () => statusParams(key, params), null,
      text => text || statusFallback(key, statusParams(key, params), fallback));
  } else {
    node.removeAttribute("data-i18n");
    node.textContent = typeof message === "string" ? message : displaySaveError(message);
  }
}

// Keep the descriptor intact for IPC. In-process callers that read Error.message
// still get the familiar copy in the currently selected language.
class SettingsError extends Error {
  constructor(key, params, options) {
    super(undefined, options);
    this.key = key;
    this.params = params;
  }
  get message() { return statusText(this.key, this.params); }
}
const USER_ERROR_KEYS = {
  TOO_EARLY: "errors.voice.too_early",
  VOICE_PROCESS_FAILED: "errors.voice.process_failed",
  LOCAL_REPLY: "errors.reply.local",
  NO_REPLY: "errors.reply.none",
  MODEL_CONNECTION_FAILED: "errors.model.connection_failed",
  // The model answered, but not with anything usable (empty, cut off, tool loop without a final line).
  REPLY_UNAVAILABLE: "errors.model.reply_unavailable",
  BALANCE_REPLY: "errors.model.balance",
  KEY_INVALID: "errors.model.key_invalid",
  KEY_FORBIDDEN: "errors.model.key_forbidden",
  RATE_LIMIT: "errors.model.rate_limit",
  MISSING_KEY_NOTE: "errors.model.key_missing",
  UNREADABLE_KEY_NOTE: "errors.model.key_unreadable",
};
// Timeouts, network and unknown failures all read as the same connection failure.
USER_ERROR_KEYS.TIMEOUT_REPLY = USER_ERROR_KEYS.NETWORK_REPLY = USER_ERROR_KEYS.UNKNOWN_REPLY = USER_ERROR_KEYS.MODEL_CONNECTION_FAILED;
const appName = () => (typeof module === "object" && module.exports ? require("./brand").PRODUCT_NAME : userErrorText("app.name"));
function userErrorConst(name) {
  const key = USER_ERROR_KEYS[name];
  if (key === USER_ERROR_KEYS.MODEL_CONNECTION_FAILED) {
    return userErrorText("errors.model.connection_failed", undefined, "Can't connect. Check model settings or your network.");
  }
  if (key === USER_ERROR_KEYS.REPLY_UNAVAILABLE) {
    return userErrorText("errors.model.reply_unavailable", undefined, "The model gave no usable reply. Try again.");
  }
  return userErrorText(key);
}
const SAME_NOTE_GAP_MS = 60000;

const FIELD_LABELS = {
  deepseekEnabled: "settings.field.model_chat",
  dailyTarotEnabled: "settings.field.daily_tarot",
  modelProvider: "settings.field.provider",
  customBaseUrl: "settings.field.base_url",
  memoryEnabled: "settings.field.memory",
  visionEnabled: "settings.field.vision",
  alwaysOnTop: "settings.field.always_on_top",
  autonomyEnabled: "settings.field.autonomy",
  lifeStream: "settings.field.autonomy",
  modelAutonomy: "settings.field.autonomy",
  hideOnFullscreen: "settings.field.hide_on_fullscreen",
  clickThrough: "settings.field.click_through",
  onboarded: "settings.field.onboarding",
  privacyAccepted: "settings.field.privacy",
  hidden: "settings.field.hidden",
  packId: "settings.field.character",
  deepseekModel: "settings.field.chat_model",
  visionModel: "settings.field.vision_model",
  hideHotkey: "settings.field.hide_hotkey",
  voiceHotkey: "settings.field.voice_hotkey",
  deepseekApiKey: "settings.field.api_key",
  deepseekBaseUrl: "settings.field.base_url",
};

function fieldLabel(key) {
  return userErrorText(FIELD_LABELS[key] || "settings.field.other");
}

function fieldLabelKeys() {
  return Object.keys(FIELD_LABELS);
}

function userFacingError(err) {
  const raw = String((err && err.message) || err || "");
  const status = Number(err && err.status) || 0;
  const name = (err && err.name) || "";
  if (err && err.code === "EMAXBODY") return userErrorConst("UNKNOWN_REPLY");
  if (err && err.code === "REPLY_UNAVAILABLE") return userErrorConst("REPLY_UNAVAILABLE");
  if (status === 403) return userErrorConst("KEY_FORBIDDEN");
  if (
    status === 401 ||
    /missing api key|invalid api key|unauthorized|authentication fails|invalid_api_key/i.test(raw)
  ) {
    return userErrorConst("KEY_INVALID");
  }
  if (status === 402 || /insufficient[_\s-]?balance|insufficient[_\s-]?quota|exceeded your current quota|billing/i.test(raw)) {
    return userErrorConst("BALANCE_REPLY");
  }
  if (status === 429 || /rate limit|too many requests/i.test(raw)) {
    return userErrorConst("RATE_LIMIT");
  }
  const internalTimeout = /思考时间过长/.test(raw); // i18n-keep: 识别 deepseek.js、model-turn.js 抛出的内部超时原文
  if (name === "AbortError" || status === 408 || internalTimeout || /aborterror|\btimeout\b|timed out|etimedout/i.test(raw)) {
    return userErrorConst("TIMEOUT_REPLY");
  }
  if (
    /enotfound|econnrefused|econnreset|eai_again|fetch failed|getaddrinfo|network unreachable|socket hang up|ehostunreach|enetunreach/i.test(
      raw
    )
  ) {
    return userErrorConst("NETWORK_REPLY");
  }
  if (raw && /^[\u4e00-\u9fff0-9，。！？、：；「」（）()\s]+$/.test(raw)) {
    return raw;
  }
  return userErrorConst("UNKNOWN_REPLY");
}

// Fixed marker in diagnostic logs only, never shown in the UI; kept the same in every language.
const SECRET_MARK = "[已隐藏密钥]"; // i18n-keep: 诊断日志里的固定脱敏标记，不进界面
function safeErrorDetails(err, secrets = []) {
  let text = String(err?.stack || err?.message || err || "");
  for (const secret of secrets.filter(value => typeof value === "string" && value).sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join(SECRET_MARK);
    text = text.split(encodeURIComponent(secret)).join(SECRET_MARK);
  }
  return text.replace(/\bBearer\s+[^\s,;"'<>]+/gi, "Bearer " + SECRET_MARK)
    .replace(/\b(?:sk-[a-zA-Z0-9_-]+|gh[pousr]_[a-zA-Z0-9_]+|github_pat_[a-zA-Z0-9_]+|AIza[a-zA-Z0-9_-]+)/g, SECRET_MARK);
}

function micFailureDescriptor(err) {
  const name = String((err && err.name) || "");
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return { key: "errors.mic.denied", params: { app: appName() } };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return { key: "errors.mic.not_found" };
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return { key: "errors.mic.busy" };
  }
  return null;
}

function micFailureMessage(err) {
  const message = micFailureDescriptor(err);
  return message && userErrorText(message.key, message.params);
}

function sttFailureMessage(err) {
  const raw = String((err && err.message) || err || "");
  const namesRuntime =
    /语音组件未随安装包提供|model\.int8\.onnx|tokens\.txt|sherpa-stt-worker\.js|[/\\]node\.exe/i.test(raw); // i18n-keep: 识别 stt.js 抛出的内部原文
  const missingFile = /未随安装包提供/.test(raw); // i18n-keep: 识别 stt.js 抛出的内部原文
  if (namesRuntime && (missingFile || /\bENOENT\b|no such file|not found/i.test(raw))) {
    return userErrorText("errors.stt.runtime_broken", { app: appName() });
  }
  if (/超时|timed out|etimedout|\btimeout\b/i.test(raw)) { // i18n-keep: 识别 stt.js 抛出的内部超时原文
    return userErrorText("errors.stt.timeout");
  }
  return userErrorText("errors.stt.failed");
}

function keyHintText(settings) {
  const s = settings || {};
  const masked = s.deepseekApiKeyMasked || "";
  if (s.keyStorage === "unreadable" || s.keyUnreadable) {
    return userErrorText("errors.key_hint.unreadable");
  }
  if (s.keyStorage === "plaintext") {
    return userErrorText(masked ? "errors.key_hint.plaintext_saved" : "errors.key_hint.plaintext", { masked });
  }
  if (s.keyStorage === "encrypted" || (s.hasDeepseekKey && !s.keyStorage)) {
    return userErrorText("errors.key_hint.saved", { masked });
  }
  if (s.encryptionAvailable === false) {
    return userErrorText("errors.key_hint.no_encryption");
  }
  return userErrorText("errors.key_hint.not_saved");
}

function savedFieldLabels(savedKeys) {
  const labels = [];
  for (const key of savedKeys || []) {
    if (key === "deepseekApiKey") continue;
    const label = userErrorText(FIELD_LABELS[key] || "settings.field.other", undefined, "") || statusText("settings.field.other");
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.length ? labels.join(statusText("common.list_separator")) : statusText("errors.key_save.nothing_else");
}

function formatKeySaveError(savedKeys) {
  return statusText("errors.key_save.no_encryption", { savedKeys });
}

let missingKeyNoted = false;
let unreadableKeyNoted = false;

function replyFallbackNote(reply) {
  if (!reply || !reply.source || reply.source === "deepseek") return "";
  if (reply.reason === "missing-key") {
    if (missingKeyNoted) return "";
    missingKeyNoted = true;
    return userErrorConst("MISSING_KEY_NOTE");
  }
  if (reply.reason === "unreadable-key") {
    if (unreadableKeyNoted) return "";
    unreadableKeyNoted = true;
    return userErrorConst("UNREADABLE_KEY_NOTE");
  }
  if (!reply.error) return "";
  const known = ["KEY_INVALID", "KEY_FORBIDDEN", "BALANCE_REPLY", "RATE_LIMIT", "MODEL_CONNECTION_FAILED", "REPLY_UNAVAILABLE"].map(userErrorConst);
  return known.includes(reply.error) ? reply.error : userFacingError(reply.error);
}

// Mark before broadcasting so chat, compose and voice cannot repeat the same tip.
function presentReplyNotice(reply, floatText) {
  if (!reply || reply.fallbackTipShown) return "";
  const note = noteFromReply(reply);
  if (!note) return "";
  floatText(note);
  reply.fallbackTipShown = true;
  return note;
}

function annotateReply(reply) {
  if (!reply || typeof reply !== "object") return reply;
  reply.fallbackNote = replyFallbackNote(reply);
  return reply;
}

function noteFromReply(reply) {
  if (!reply) return "";
  if (Object.prototype.hasOwnProperty.call(reply, "fallbackNote")) return reply.fallbackNote || "";
  return replyFallbackNote(reply);
}

function createNoteGate(gapMs = SAME_NOTE_GAP_MS) {
  const seen = new Map();
  function noteIfFresh(note, now = Date.now()) {
    const text = String(note || "");
    if (!text) return "";
    if (seen.has(text) && now - seen.get(text) < gapMs) return "";
    seen.set(text, now);
    return text;
  }
  noteIfFresh.reset = () => seen.clear();
  return noteIfFresh;
}

const chatterNoteIfFresh = createNoteGate();

function resetReplyNotices() {
  missingKeyNoted = false;
  unreadableKeyNoted = false;
  chatterNoteIfFresh.reset();
}

function displaySaveError(err) {
  if (typeof err?.key === "string") return statusText(err.key, err.params);
  let text = String((err && err.message) || err || "");
  text = text.replace(/^Error invoking remote method '[^']*':\s*/i, "");
  text = text.replace(/^Error:\s*/i, "");
  return text.trim() || saveErrorText();
}

const userErrorsApi = {
  SAME_NOTE_GAP_MS,
  fieldLabel,
  fieldLabelKeys,
  userFacingError,
  safeErrorDetails,
  micFailureMessage,
  micFailureDescriptor,
  sttFailureMessage,
  keyHintText,
  formatKeySaveError,
  replyFallbackNote,
  annotateReply,
  noteFromReply,
  presentReplyNotice,
  createNoteGate,
  chatterNoteIfFresh,
  resetReplyNotices,
  displaySaveError,
  modelTestFallback,
  saveErrorText,
  renderStatus,
  statusText,
  SettingsError,
  settingsNoticeFallbacks,
  settingsStatusKeys,
  modelUsageLabels,
};

// Each constant reads its text at use time, so it follows a language switch.
for (const name of Object.keys(USER_ERROR_KEYS)) {
  Object.defineProperty(userErrorsApi, name, { enumerable: true, get: () => userErrorConst(name) });
}

if (typeof module === "object" && module.exports) {
  module.exports = userErrorsApi;
} else {
  globalThis.PetUserErrors = userErrorsApi;
}
