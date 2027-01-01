const fs = require("fs");
const path = require("path");
const { ensureDir } = require("./paths");
const durable = require("./durable-json");
const hotkeys = require("./hotkeys");
const { validAppearance } = require("./appearance");
const { escapeRoleIdCase, isSafePackId, isSafeRoleId } = require("./safe-path");
const { SettingsError, statusText } = require("./user-errors");
const providers = require("./model-providers");
const { t } = require("./i18n");

const ROLE_KEYS = new Set(["petIdleActivity", "petScale", "autonomyEnabled", "lifeStream", "modelAutonomy"]);
const ROLE_OVERRIDES = Symbol("roleSettings");
const ROLE_SETTINGS_VERSION = 1;
const SETTINGS_VERSION = 1;
const AUTONOMY_SETTINGS_BACKUP = "pre-autonomy-schedule-v1";
const CUSTOM_CREDENTIALS_VERSION = 1;
const CUSTOM_CREDENTIALS_BACKUP = "pre-custom-credentials-v1";
const CUSTOM_CREDENTIALS_LIMIT = 64;
const validIdleActivity = value => ["active", "balanced", "calm"].includes(value);
const validPetScale = value => typeof value === "number" && Number.isFinite(value) &&
  value >= PET_SCALE_MIN && value <= PET_SCALE_MAX && Number.isInteger(value * 10);
const hasRoleSettings = patch => Object.keys(patch || {}).some(key => ROLE_KEYS.has(key));

const DEFAULT_BASE = "https://api.deepseek.com";
const ALLOWED_API_HOSTS = new Set(["api.deepseek.com"]);
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const MODEL_FIELDS = [["deepseekModel", "text"], ["visionModel", "vision"]];
const CONNECTION_FIELDS = {
  modelProtocol: "protocol",
  modelToolCapability: "tools",
  modelRegion: "region",
  modelOrganization: "organization",
  modelProject: "project",
  modelWorkspaceId: "workspaceId",
  modelAppId: "appId",
};
const SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const HEADER_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const PET_SCALE_MIN = 0.5;
const PET_SCALE_MAX = 2;
const PET_SCALE_DEFAULT = 1;
const LANGUAGE_RE = /^(?:[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?)?$/;

const defaultSettings = {
  packId: "", // No role chosen yet: the first installed role is used.
  alwaysOnTop: true,
  memoryEnabled: true,
  visionEnabled: false,
  screenRulesVersion: 1,
  screenRulesPending: false,
  autonomyScreenEnabled: false,
  deepseekEnabled: false,
  dailyTarotEnabled: true,
  deepseekApiKey: "",
  deepseekBaseUrl: DEFAULT_BASE,
  deepseekModel: "deepseek-flash",
  visionModel: "deepseek-flash",
  hidden: false,
  wallpaperEnabled: true,
  wallpaperDisplayId: "",
  autonomyEnabled: true,
  lifeStream: true,
  petScale: PET_SCALE_DEFAULT,
  nestVisible: false,
  nestPosition: null,
  petIdleActivity: "balanced",
  modelAutonomy: true,
  hideOnFullscreen: true,
  clickThrough: true,
  onboarded: false,
  workspaceRailCollapsed: false,
  privacyAccepted: false,
  portableAutoDownload: false,
  audioInputDeviceId: "",
  voiceHotkey: hotkeys.DEFAULTS.voiceHotkey,
  hideHotkey: hotkeys.DEFAULTS.hideHotkey,
  // 界面语言。空串表示跟随系统；只在用户主动选择后才写进磁盘。
  language: "",
};

const BOOL_KEYS = [
  "nestVisible",
  "alwaysOnTop",
  "visionEnabled",
  "deepseekEnabled",
  "dailyTarotEnabled",
  "hidden",
  "wallpaperEnabled",
  "autonomyEnabled",
  "lifeStream",
  "modelAutonomy",
  "hideOnFullscreen",
  "clickThrough",
  "onboarded",
  "workspaceRailCollapsed",
  "privacyAccepted",
  "portableAutoDownload",
];

// 桌宠飘字。不写磁盘路径。同一次启动只送出一句，窗口还不能显示时先挂起。
const SETTINGS_CORRUPT_NOTE = 'errors.settings.recovered';
const SETTINGS_UNBACKED_NOTE = 'errors.settings.unbacked';
// 走 displaySaveError 的设置框文案，不带系统错误原文和路径。
const SAVE_FAILED = 'errors.settings.save_failed';
const UNBACKED_CORRUPT = 'errors.settings.corrupt_unbacked';
const KEY_MIGRATION_FAILED = 'errors.settings.key_migration_failed';

function settingsPath(userData) {
  return path.join(userData, "settings.json");
}

// One rule for both saving (sanitizePartial) and reading back (applyStored).
function validAudioInputDeviceId(id) {
  return typeof id === "string" && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id);
}

function validNestPosition(value) {
  return value && ["x", "y"].every(key => Number.isSafeInteger(value[key]));
}

/** settings.json 存在，但不是可读的设置对象（坏 JSON、非 UTF-8、空文件、顶层不是对象）。 */
class SettingsCorruptError extends SettingsError {
  constructor(reasonKey, cause) {
    super('errors.settings.format_invalid', { reasonKey }, { cause });
    this.name = "SettingsCorruptError";
    this.code = "SETTINGS_CORRUPT";
    this.reasonKey = reasonKey;
  }
  get reason() { return statusText(this.reasonKey); }
}

function parseStoredBytes(bytes) {
  let text;
  try {
    // 默认的 TextDecoder 会去掉开头的 UTF-8 BOM。
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (err) {
    throw new SettingsCorruptError('errors.settings.not_utf8', err);
  }
  if (!text.trim()) throw new SettingsCorruptError('errors.settings.empty_file');
  let stored;
  try {
    stored = JSON.parse(text);
  } catch (err) {
    throw new SettingsCorruptError('errors.settings.invalid_json', err);
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    throw new SettingsCorruptError('errors.settings.not_object');
  }
  return stored;
}

function canonicalizeDeepseekUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) return DEFAULT_BASE;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new SettingsError('errors.model.url_invalid');
  }
  if (url.protocol !== "https:") throw new SettingsError('errors.model.https_only');
  if (url.username || url.password || url.port) throw new SettingsError('errors.model.url_invalid');
  if (!ALLOWED_API_HOSTS.has(url.hostname)) {
    throw new SettingsError('errors.model.deepseek_host', { host: DEFAULT_BASE });
  }
  return DEFAULT_BASE;
}

function cleanModelInput(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return "";
  if (!MODEL_RE.test(text)) throw new SettingsError('errors.model.name_invalid');
  return text;
}

function cleanModel(raw, fallback) {
  return cleanModelInput(raw) || fallback;
}

function canonicalizeCustomUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (text.length > 300) throw new SettingsError('errors.model.url_long');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new SettingsError('errors.model.url_invalid');
  }
  if (url.protocol !== "https:") throw new SettingsError('errors.model.https_only');
  if (url.username || url.password) throw new SettingsError('errors.model.url_invalid');
  if (url.search || url.hash) throw new SettingsError('errors.model.url_invalid');
  return url.toString().replace(/\/$/, "");
}

function freshBook() {
  const models = {};
  const keys = {};
  const keyEnc = {};
  const retainPlain = {};
  const seal = {};
  const cleared = {};
  const previousPlain = {};
  for (const id of providers.PROVIDER_IDS) {
    models[id] = { text: "", textSet: false, vision: "", visionSet: false };
    keys[id] = "";
    keyEnc[id] = "";
    retainPlain[id] = false;
    seal[id] = false;
    cleared[id] = false;
    previousPlain[id] = "";
  }
  return {
    provider: "deepseek",
    customBaseUrl: "",
    models,
    profiles: {},
    keys,
    keyEnc,
    retainPlain,
    seal,
    cleared,
    previousPlain,
  };
}

function cloneBook(book) {
  const source = book || freshBook();
  const next = freshBook();
  next.provider = providers.isProviderId(source.provider) ? source.provider : "deepseek";
  next.customBaseUrl = source.customBaseUrl || "";
  for (const [id, profile] of Object.entries(source.profiles || {})) next.profiles[id] = { ...profile };
  for (const id of new Set([...providers.PROVIDER_IDS, ...Object.keys(source.models || {}), ...Object.keys(source.keyEnc || {})])) {
    const row = source.models && source.models[id];
    if (row) next.models[id] = { ...row };
    if (source.keys) next.keys[id] = source.keys[id] || "";
    if (source.keyEnc) next.keyEnc[id] = source.keyEnc[id] || "";
    if (source.retainPlain) next.retainPlain[id] = source.retainPlain[id] === true;
    if (source.seal) next.seal[id] = source.seal[id] === true;
    if (source.cleared) next.cleared[id] = source.cleared[id] === true;
    if (source.previousPlain) next.previousPlain[id] = source.previousPlain[id] || "";
  }
  return next;
}

function readStoredModel(value) {
  if (value == null) return null;
  try {
    const text = cleanModelInput(value);
    return text || null;
  } catch {
    return null;
  }
}

function objectRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function validConnectionField(id, field, value) {
  const spec = providers.providerById(id);
  if (field === "tools") return id === "custom" && (value === "" || value === "no");
  if (field === "protocol") return value === "" || (spec.protocols || ["chat-completions"]).includes(value);
  if (field === "region") return value === "" || Boolean(spec.regions?.some(region => region.id === value));
  return Boolean(spec.optionalFields?.includes(field)) &&
    (value === "" || (id === "qwen" ? SCOPE_RE.test(value) : HEADER_ID_RE.test(value)));
}

function profileFor(book, id) {
  const spec = providers.providerById(id);
  return {
    protocol: spec.protocols?.[0] ?? "chat-completions",
    region: spec.regions?.[0]?.id || "",
    ...book.profiles[id],
  };
}

function connectionSlot(id, profile) {
  const regions = providers.providerById(id).regions;
  const region = regions?.find(item => item.id === profile.region);
  if (!region || region === regions[0]) return id;
  if (!region.needsWorkspace) return id + ":" + region.id;
  return SCOPE_RE.test(profile.workspaceId || "") ? id + ":" + region.id + ":" + profile.workspaceId : "";
}

function validConnectionSlot(slot) {
  const [id, region = "", workspaceId, extra] = slot.split(":");
  return !extra && providers.isProviderId(id) && id !== "chatgpt" &&
    connectionSlot(id, { region, workspaceId }) === slot;
}

function credentialSlot(book, id, modelSlot) {
  return id === "custom" ? providers.customOrigin(book.customBaseUrl) : modelSlot;
}

const STORED_MODEL_FIELDS = [
  "providerBook", "modelProvider", "providerModels", "providerKeysEnc", "providerConnections", "customCredentials",
  "deepseekEnabled", "deepseekModel", "visionModel", "deepseekBaseUrl",
  "customBaseUrl", "deepseekApiKey", "deepseekApiKeyEnc",
];

function hasStoredModelConnection(stored) {
  // An explicit off switch or an invalid legacy selection still belongs to an existing setup.
  return STORED_MODEL_FIELDS.some(key => Object.hasOwn(stored, key));
}

function storedCustomAddress(source) {
  try {
    return canonicalizeCustomUrl(source.customBaseUrl);
  } catch {
    return "";
  }
}

function bookFromStored(stored) {
  const book = freshBook();
  const source = stored && typeof stored === "object" ? stored : {};
  if (providers.isProviderId(source.modelProvider) && source.modelProvider !== "chatgpt") {
    book.provider = source.modelProvider;
  }
  const dsText = readStoredModel(source.deepseekModel);
  if (dsText) {
    book.models.deepseek.text = dsText;
    book.models.deepseek.textSet = true;
  }
  const dsVision = readStoredModel(source.visionModel);
  if (dsVision) {
    book.models.deepseek.vision = dsVision;
    book.models.deepseek.visionSet = true;
  }
  const table = source.providerModels;
  if (table && typeof table === "object" && !Array.isArray(table)) {
    for (const [id, row] of Object.entries(table)) {
      if (id === "deepseek" || !validConnectionSlot(id)) continue;
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      book.models[id] ||= { text: "", vision: "", textSet: false, visionSet: false };
      if (Object.prototype.hasOwnProperty.call(row, "text")) {
        const text = readStoredModel(row.text);
        book.models[id].text = text || "";
        book.models[id].textSet = id === "custom" || Boolean(text);
      }
      if (Object.prototype.hasOwnProperty.call(row, "vision")) {
        const vision = readStoredModel(row.vision);
        book.models[id].vision = vision || "";
        book.models[id].visionSet = id === "custom" || Boolean(vision);
      }
    }
  }
  book.customBaseUrl = storedCustomAddress(source);
  const profiles = objectRecord(source.providerConnections);
  for (const id of providers.PROVIDER_IDS) {
    if (id === "chatgpt") continue;
    const profile = {};
    for (const field of Object.values(CONNECTION_FIELDS)) {
      const value = objectRecord(profiles[id])[field];
      if (typeof value === "string" && value && validConnectionField(id, field, value)) profile[field] = value;
    }
    if (id === "claude" && !profile.protocol && !Object.hasOwn(profiles, id) &&
        (source.modelProvider === id || objectRecord(table)[id] || objectRecord(source.providerKeysEnc)[id])) {
      profile.protocol = "chat-completions";
    }
    if (Object.keys(profile).length) book.profiles[id] = profile;
  }
  return book;
}

function attachKeys(book, stored, opts) {
  const source = stored && typeof stored === "object" ? stored : {};
  const plain = typeof source.deepseekApiKey === "string" ? source.deepseekApiKey : "";
  const enc = typeof source.deepseekApiKeyEnc === "string" ? source.deepseekApiKeyEnc : "";
  if (plain) {
    book.keys.deepseek = plain;
    book.retainPlain.deepseek = true;
    book.keyEnc.deepseek = "";
  } else if (enc) {
    book.keyEnc.deepseek = enc;
    if (typeof opts.openKey === "function") {
      try {
        book.keys.deepseek = opts.openKey(enc);
      } catch {
        book.keys.deepseek = "";
      }
    }
  }
  function attachEncrypted(slot, item) {
    if (typeof item !== "string" || !item) return;
    book.keyEnc[slot] = item;
    if (typeof opts.openKey === "function") {
      try {
        book.keys[slot] = opts.openKey(item);
      } catch {
        book.keys[slot] = "";
      }
    }
  }
  const map = objectRecord(source.providerKeysEnc);
  for (const [id, item] of Object.entries(map)) {
    if (id !== "deepseek" && id !== "custom" && validConnectionSlot(id)) attachEncrypted(id, item);
  }
  const activeOrigin = providers.customOrigin(book.customBaseUrl);
  if (!activeOrigin) return;
  if (source.customCredentials?.version === CUSTOM_CREDENTIALS_VERSION) {
    attachEncrypted(activeOrigin, objectRecord(source.customCredentials.keysEnc)[activeOrigin]);
  } else if (!Object.hasOwn(source, "customCredentials")) {
    attachEncrypted(activeOrigin, map.custom);
  }
}

function connectionFromBook(book, id) {
  const spec = providers.providerById(id);
  const profile = profileFor(book, id);
  const slot = connectionSlot(id, profile);
  const row = book.models[slot] || {};
  const keySlot = credentialSlot(book, id, slot);
  const apiKey = id === "chatgpt" ? "" : book.keys[keySlot] || "";
  const encrypted = id !== "chatgpt" && !book.cleared[keySlot] && Boolean(book.keyEnc[keySlot]);
  // Settings snapshots need the validation code, without formatting UI text.
  const { baseUrl, configError = "" } = providers.resolveProviderConnection(id, { ...profile, baseUrl: book.customBaseUrl });
  return {
    providerId: id,
    protocol: spec.auth === "oauth" ? "" : profile.protocol,
    region: profile.region,
    baseUrl: baseUrl || "",
    model: row.textSet ? row.text : spec.defaultText,
    visionModel: row.visionSet ? row.vision : spec.defaultVision,
    textUsesDefault: !row.textSet,
    visionUsesDefault: !row.visionSet,
    workspaceId: profile.workspaceId || "",
    organization: profile.organization || "",
    project: profile.project || "",
    appId: profile.appId || "",
    ...(id === "custom" && profile.tools === "no" ? { tools: "no" } : {}),
    configError,
    keyStatus: apiKey ? (book.retainPlain[keySlot] ? "plaintext" : "encrypted") : encrypted ? "unreadable" : "none",
    apiKey,
  };
}

function savedModelConnection(settings, id = settings.modelProvider || "deepseek") {
  if (!providers.isProviderId(id)) return null;
  return connectionFromBook(settings.providerBook || freshBook(), id);
}

function project(settings, book) {
  const id = book.provider;
  const connection = connectionFromBook(book, id);
  const keySlot = credentialSlot(book, id, connectionSlot(id, profileFor(book, id)));
  settings.modelProvider = id;
  settings.deepseekModel = connection.model;
  settings.visionModel = connection.visionModel;
  settings.customBaseUrl = book.customBaseUrl || "";
  settings.deepseekBaseUrl = connection.baseUrl;
  settings.deepseekApiKey = connection.apiKey;
  settings.deepseekApiKeyEnc = book.cleared[keySlot] ? "" : (book.keyEnc[keySlot] || "");
  settings.retainPlaintextKey = book.retainPlain[keySlot] === true;
  settings.modelConnection = connection;
  settings.providerBook = book;
}

function applyBookPatch(book, patch) {
  if (Object.hasOwn(patch, "modelProvider")) {
    if (patch.modelProvider === "chatgpt") throw new SettingsError('errors.model.oauth_pending');
    book.provider = patch.modelProvider;
  }
  const id = patch.modelConnectionProvider || book.provider;
  if (id === "chatgpt") throw new SettingsError('errors.model.oauth_pending');
  const priorCustomIdentity = id === "custom" && book.profiles.custom?.tools === "no" &&
    !Object.hasOwn(patch, "modelToolCapability")
    ? providers.customToolIdentity(connectionFromBook(book, id)) : null;
  const profile = { ...book.profiles[id] };
  for (const [key, field] of Object.entries(CONNECTION_FIELDS)) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (!validConnectionField(id, field, value)) throw new SettingsError('errors.model.connection_invalid');
    if (value) profile[field] = value;
    else delete profile[field];
  }
  if (Object.keys(profile).length || Object.keys(CONNECTION_FIELDS).some(key => Object.hasOwn(patch, key))) {
    book.profiles[id] = profile;
  }
  const slot = connectionSlot(id, profileFor(book, id));
  for (const [key, field] of MODEL_FIELDS) {
    if (!Object.hasOwn(patch, key)) continue;
    if (!slot) throw new SettingsError('errors.model.workspace_required');
    const row = book.models[slot] ||= { text: "", vision: "", textSet: false, visionSet: false };
    row[field] = patch[key];
    row[field + "Set"] = id === "custom" || Boolean(patch[key]);
  }
  if (id === "custom" && Object.hasOwn(patch, "customBaseUrl")) {
    book.customBaseUrl = patch.customBaseUrl;
  }
  if (priorCustomIdentity && priorCustomIdentity !== providers.customToolIdentity(connectionFromBook(book, id))) {
    delete book.profiles.custom.tools;
  }
  if (Object.hasOwn(patch, "deepseekApiKey")) {
    if (!slot) throw new SettingsError('errors.model.workspace_required');
    const keySlot = credentialSlot(book, id, slot);
    if (!keySlot) {
      if (patch.deepseekApiKey) throw new SettingsError('errors.model.custom_url_required');
      return;
    }
    if (patch.deepseekApiKey === null) {
      book.cleared[keySlot] = true;
      book.keys[keySlot] = "";
      book.keyEnc[keySlot] = "";
      book.retainPlain[keySlot] = false;
      book.seal[keySlot] = false;
      book.previousPlain[keySlot] = "";
    } else if (patch.deepseekApiKey) {
      if (book.retainPlain[keySlot] && book.keys[keySlot]) book.previousPlain[keySlot] = book.keys[keySlot];
      book.keys[keySlot] = patch.deepseekApiKey;
      book.retainPlain[keySlot] = false;
      book.seal[keySlot] = true;
      book.cleared[keySlot] = false;
    }
  }
}

function sanitizePartial(partial) {
  if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
    throw new SettingsError('errors.settings.invalid');
  }
  const out = {};
  if (Object.hasOwn(partial, "screenRulesVersion")) {
    if (partial.screenRulesVersion !== 1) throw new SettingsError('errors.settings.screen_rules_invalid');
    out.screenRulesVersion = 1;
  }
  if (Object.hasOwn(partial, "audioInputDeviceId")) {
    const id = partial.audioInputDeviceId;
    if (!validAudioInputDeviceId(id)) throw new SettingsError('errors.settings.mic_device_invalid');
    out.audioInputDeviceId = id;
  }
  if (Object.hasOwn(partial, "wallpaperDisplayId")) {
    const id = partial.wallpaperDisplayId;
    if (typeof id !== "string" || !/^(?:-?\d{1,16})?$/.test(id)) throw new SettingsError('errors.settings.wallpaper_display_invalid');
    out.wallpaperDisplayId = id;
  }
  if (Object.hasOwn(partial, "appearance")) {
    if (!validAppearance(partial.appearance)) throw new SettingsError("settings.appearance.error");
    out.appearance = { ...partial.appearance };
  }
  if (Object.hasOwn(partial, "language")) {
    if (typeof partial.language !== "string" || !LANGUAGE_RE.test(partial.language)) throw new SettingsError('errors.settings.language_invalid');
    out.language = partial.language;
  }
  if (Object.hasOwn(partial, "wallpaperEnabled") && typeof partial.wallpaperEnabled !== "boolean") {
    throw new SettingsError('errors.settings.wallpaper_enabled_invalid');
  }
  if (Object.hasOwn(partial, "petIdleActivity")) {
    if (partial.petIdleActivity !== null && !validIdleActivity(partial.petIdleActivity)) throw new SettingsError('errors.settings.idle_activity_invalid');
    out.petIdleActivity = partial.petIdleActivity;
  }
  if (Object.hasOwn(partial, "nestPosition")) {
    if (!validNestPosition(partial.nestPosition)) throw new SettingsError("errors.settings.nest_position_invalid");
    const { x, y } = partial.nestPosition;
    out.nestPosition = { x, y };
  }
  if (Object.prototype.hasOwnProperty.call(partial, "petScale")) {
    const scale = partial.petScale;
    if (!validPetScale(scale)) {
      throw new SettingsError('errors.settings.scale_invalid');
    }
    out.petScale = scale;
  }
  if (Object.prototype.hasOwnProperty.call(partial, "autonomyEnabled") &&
      typeof partial.autonomyEnabled !== "boolean") {
    throw new SettingsError('errors.settings.autonomy_enabled_invalid');
  }
  for (const key of BOOL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(partial, key)) out[key] = Boolean(partial[key]);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "packId")) {
    const id = String(partial.packId || "");
    if (!isSafePackId(id)) throw new SettingsError('errors.settings.pack_id_invalid');
    out.packId = id;
  }
  if (Object.prototype.hasOwnProperty.call(partial, "modelProvider")) {
    const id = String(partial.modelProvider || "");
    if (!providers.isProviderId(id)) throw new SettingsError('errors.model.provider_selection_invalid');
    out.modelProvider = id;
  }
  if (Object.hasOwn(partial, "modelConnectionProvider")) {
    if (!providers.isProviderId(partial.modelConnectionProvider)) throw new SettingsError('errors.model.provider_selection_invalid');
    out.modelConnectionProvider = partial.modelConnectionProvider;
  }
  for (const key of Object.keys(CONNECTION_FIELDS)) {
    if (!Object.hasOwn(partial, key)) continue;
    const value = partial[key];
    if (typeof value !== "string" || (value.trim() && !HEADER_ID_RE.test(value.trim()))) {
      throw new SettingsError('errors.model.connection_options_invalid');
    }
    out[key] = value.trim();
  }
  if (Object.prototype.hasOwnProperty.call(partial, "deepseekBaseUrl")) {
    out.deepseekBaseUrl = canonicalizeDeepseekUrl(partial.deepseekBaseUrl);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "customBaseUrl")) {
    out.customBaseUrl = canonicalizeCustomUrl(partial.customBaseUrl);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "deepseekModel")) {
    out.deepseekModel = cleanModelInput(partial.deepseekModel);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "visionModel")) {
    out.visionModel = cleanModelInput(partial.visionModel);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "voiceHotkey")) {
    out.voiceHotkey = hotkeys.normalize(partial.voiceHotkey);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "hideHotkey")) {
    out.hideHotkey = hotkeys.normalize(partial.hideHotkey);
  }
  if (Object.prototype.hasOwnProperty.call(partial, "deepseekApiKey")) {
    if (partial.deepseekApiKey === null) {
      out.deepseekApiKey = null;
    } else {
      const key = String(partial.deepseekApiKey || "");
      if (key.length > 512 || /[\r\n\0]/.test(key)) throw new SettingsError('errors.model.api_key_invalid');
      if (key) out.deepseekApiKey = key;
    }
  }
  return out;
}

// 原样读取：坏文件只抛 SettingsCorruptError，不改名、不改写，也不看本次不可写标记。
// 不可写时拒绝覆盖设置，由 assertSettingsWritable 负责（保存设置、角色卡事务都走它）。
function readStored(userData, io = fs) {
  const file = settingsPath(userData);
  if (!io.existsSync(file)) return {};
  return parseStoredBytes(io.readFileSync(file));
}

// 全进程共用的恢复提示队列，兼容旧飘字回调与独立系统提示出口。
// 每批提示保留至回调返回或异步兑现为 true 才算送达。
let noticeSinks = [], legacySink = null, noticeInFlight = null;
let pendingNotice = null;
let noticeShown = false;
let unbackedWarned = false;
// 本次备份失败时抛出的错误。之后拒绝写入时仍作为 cause，不再重新改名。
let unbackedCause = null;
// 按用户数据目录记住最近一次成功读到的设置。读文件遇到占用或权限错误时退回这里。
const lastGoodSettings = new Map();
const transientReadWarned = new Set();
const recoveryNotices = new Set();

// 复用启动恢复提示队列，覆盖窗口尚未创建前发现的数据恢复事件。
function reportDataRecovery(text) {
  return rememberNotice(text);
}

function rememberNotice(text, key = text) {
  if (recoveryNotices.has(key)) return false;
  recoveryNotices.add(key);
  noticeShown = false;
  pendingNotice = pendingNotice ? `${pendingNotice}\n${text}` : text;
  return flushCorruptNotice();
}

function flushCorruptNotice() {
  const sink = noticeSinks.at(-1);
  if (noticeShown || !pendingNotice || !sink || noticeInFlight) return false;
  const attempt = { text: pendingNotice };
  noticeInFlight = attempt;
  const finish = delivered => {
    if (noticeInFlight !== attempt) return false;
    noticeInFlight = null;
    if (delivered !== true) {
      if (noticeSinks.at(-1) && noticeSinks.at(-1) !== sink) flushCorruptNotice();
      return false;
    }
    pendingNotice = pendingNotice === attempt.text ? null : pendingNotice.slice(attempt.text.length + 1);
    noticeShown = !pendingNotice;
    flushCorruptNotice();
    return true;
  };
  const failed = err => {
    console.warn("settings corrupt notice failed", err);
    return finish(false);
  };
  try {
    const delivered = sink.fn(attempt.text);
    if (delivered && typeof delivered.then === "function") {
      Promise.resolve(delivered).then(finish, failed);
      return false;
    }
    return finish(delivered);
  } catch (err) {
    return failed(err);
  }
}

// 同一时刻仅最后一个登记的提示出口生效；释放后恢复前一个登记方，
// 释放旧登记不会误删当前持有者的回调。
function registerCorruptNotice(fn) {
  if (typeof fn !== "function") throw new TypeError("corrupt notice sink must be a function");
  const sink = { fn };
  noticeSinks.push(sink);
  flushCorruptNotice();
  return () => {
    const wasCurrent = noticeSinks.at(-1) === sink;
    noticeSinks = noticeSinks.filter(entry => entry !== sink);
    if (wasCurrent) flushCorruptNotice();
  };
}

/**
 * 登记桌宠飘字回调，并立刻尝试送出已挂起的提示。
 * 回调返回或异步完成为 true 才算送达；false、抛错或 rejection 保留提示供重试。
 * 只替换旧式登记；独立登记用 registerCorruptNotice，重试用 flushCorruptNotice。
 * 同一句恢复提示每次启动只送达一次；尚未送达的不同提示合并保留。
 */
function setCorruptNotice(fn) {
  noticeSinks = noticeSinks.filter(entry => entry !== legacySink);
  legacySink = typeof fn === "function" ? { fn } : null;
  if (legacySink) noticeSinks.push(legacySink);
  return flushCorruptNotice();
}

function resetCorruptNotice() {
  pendingNotice = null;
  noticeShown = false;
  unbackedWarned = false;
  unbackedCause = null;
  noticeSinks = []; legacySink = null; noticeInFlight = null;
  lastGoodSettings.clear();
  transientReadWarned.clear();
  recoveryNotices.clear();
}

function rememberGood(userData, settings) {
  lastGoodSettings.set(path.resolve(userData), { ...settings });
}

function recallGood(userData) {
  const cached = lastGoodSettings.get(path.resolve(userData));
  if (!cached) return { ...defaultSettings };
  return { ...cached };
}

function noteTransientRead(userData, err) {
  const key = path.resolve(userData);
  if (transientReadWarned.has(key)) return;
  transientReadWarned.add(key);
  console.warn("settings.json could not be read; using the last loaded settings", err && err.code);
}

// 本次运行已因损坏且未能备份而不可写时，拒绝覆盖 settings.json。文案与 saveSettings 相同，不带路径。
function assertSettingsWritable(userData) {
  if (durable.isWriteHeld(settingsPath(userData))) {
    throw new SettingsError(UNBACKED_CORRUPT, undefined, { cause: unbackedCause || undefined });
  }
}

// 坏文件用 durable-json 改名为同目录 settings.json.corrupt-<时间>[-n]，字节不变。
function quarantineCorrupt(userData, err) {
  const dest = durable.quarantine(settingsPath(userData));
  console.warn(`settings.json unreadable (${err.reason}); backed up as ${path.basename(dest)}`);
  rememberNotice(statusText(SETTINGS_CORRUPT_NOTE), SETTINGS_CORRUPT_NOTE);
  return dest;
}

// 启动和日常读取：坏文件先备份，再用默认设置继续。
// 备份也失败时，本次在内存里用默认设置，文件原样保留；之后的写入会拒绝。
// 一旦标成本次不可写，本次运行不再进入 quarantine（boot 约每 3 秒读一次）。
// 文件内容或修改时间变了也不重试；标记只在本进程，重启后重新判断。
function readStoredForLoad(userData) {
  if (durable.isWriteHeld(settingsPath(userData))) return {};
  try {
    return readStored(userData);
  } catch (err) {
    if (!(err instanceof SettingsCorruptError)) throw err;
    try {
      quarantineCorrupt(userData, err);
    } catch (moveErr) {
      unbackedCause = moveErr;
      if (!unbackedWarned) {
        unbackedWarned = true;
        console.warn("settings.json unreadable and could not be backed up", moveErr);
      }
      rememberNotice(statusText(SETTINGS_UNBACKED_NOTE), SETTINGS_UNBACKED_NOTE);
    }
    return {};
  }
}

// 写入前读取：坏文件必须先备份成功，才允许新内容替换它。
// 已经不可写则直接拒绝，不再重试改名，避免把后来补好的文件当成损坏备份走。
function readStoredForWrite(userData) {
  assertSettingsWritable(userData);
  try {
    return readStored(userData);
  } catch (err) {
    if (!(err instanceof SettingsCorruptError)) throw err;
    try {
      quarantineCorrupt(userData, err);
    } catch (moveErr) {
      unbackedCause = moveErr;
      throw new SettingsError(UNBACKED_CORRUPT, undefined, { cause: moveErr });
    }
    return {};
  }
}

// durable-json 原子写。失败时它删掉临时文件、原文件不动，但抛出的系统错误带绝对路径。
// Counts settings.json writes in this process (see state.activeContext).
let settingsWrites = 0;
function writeRevision() {
  return settingsWrites;
}

function writeSettingsFile(userData, text) {
  settingsWrites++;
  try {
    durable.writeAtomic(settingsPath(userData), text);
  } catch (err) {
    console.warn("settings.json write failed", err);
    throw new SettingsError(SAVE_FAILED, undefined, { cause: err });
  }
}

function storedAutonomy(stored) {
  if (typeof stored.autonomyEnabled === "boolean") return stored.autonomyEnabled;
  return stored.lifeStream !== false && stored.modelAutonomy !== false;
}

function migrateSettings(stored) {
  if (Number.isSafeInteger(stored.settingsVersion) && stored.settingsVersion >= SETTINGS_VERSION) return stored;
  const { autonomyEnabled, lifeStream, modelAutonomy, ...next } = stored;
  // Older writers saved the effective global default with unrelated edits.
  // The per-role table is sparse and contains only deliberate changes.
  next.settingsVersion = SETTINGS_VERSION;
  if (next.visionEnabled && next.screenRulesVersion !== 1 && next.autonomyScreenEnabled !== true) {
    next.screenRulesVersion = 0;
  }
  return next;
}

function applyStored(stored) {
  const next = { ...defaultSettings };
  if (validNestPosition(stored.nestPosition)) {
    const { x, y } = stored.nestPosition;
    next.nestPosition = { x, y };
  }
  if (validIdleActivity(stored.petIdleActivity)) next.petIdleActivity = stored.petIdleActivity;
  if (typeof stored.wallpaperDisplayId === "string" && /^(?:-?\d{1,16})?$/.test(stored.wallpaperDisplayId)) {
    next.wallpaperDisplayId = stored.wallpaperDisplayId;
  }
  if (validPetScale(stored.petScale)) next.petScale = stored.petScale;
  if (validAudioInputDeviceId(stored.audioInputDeviceId)) next.audioInputDeviceId = stored.audioInputDeviceId;
  if (validAppearance(stored.appearance)) next.appearance = { ...stored.appearance };
  if (typeof stored.language === "string" && LANGUAGE_RE.test(stored.language)) next.language = stored.language;
  if (stored.personaByPack && typeof stored.personaByPack === "object" && !Array.isArray(stored.personaByPack)) {
    next.personaByPack = stored.personaByPack;
  }
  for (const key of BOOL_KEYS) {
    if (stored[key] !== undefined) next[key] = Boolean(stored[key]);
  }
  next.autonomyEnabled = storedAutonomy(stored);
  // Compatibility aliases have one shared state, never two independent modes.
  next.lifeStream = next.autonomyEnabled;
  next.modelAutonomy = next.autonomyEnabled;
  // Version 0 persists an unresolved legacy refusal through unrelated saves or
  // switch edits. Only the explicit settings-page decision advances it to 1.
  next.screenRulesPending = stored.screenRulesVersion === 0 ||
    (stored.screenRulesVersion !== 1 && next.visionEnabled && next.autonomyEnabled && stored.autonomyScreenEnabled !== true);
  next.screenRulesVersion = next.screenRulesPending ? 0 : 1;
  next.autonomyScreenEnabled = autonomyScreenAllowed(next);
  if (isSafePackId(stored.packId)) next.packId = stored.packId;
  try {
    next.deepseekBaseUrl = canonicalizeDeepseekUrl(stored.deepseekBaseUrl || DEFAULT_BASE);
  } catch {
    next.deepseekBaseUrl = DEFAULT_BASE;
  }
  try {
    next.deepseekModel = cleanModel(stored.deepseekModel, defaultSettings.deepseekModel);
  } catch {
    next.deepseekModel = defaultSettings.deepseekModel;
  }
  try {
    next.visionModel = cleanModel(stored.visionModel, defaultSettings.visionModel);
  } catch {
    next.visionModel = defaultSettings.visionModel;
  }
  next.voiceHotkey = hotkeys.normalize(
    stored.voiceHotkey == null ? defaultSettings.voiceHotkey : stored.voiceHotkey
  );
  next.hideHotkey = hotkeys.normalize(
    stored.hideHotkey == null ? defaultSettings.hideHotkey : stored.hideHotkey
  );
  return next;
}

function roleSettingsTable(section) {
  if (section?.version !== ROLE_SETTINGS_VERSION || !section.roles ||
      typeof section.roles !== "object" || Array.isArray(section.roles)) return null;
  return section.roles;
}

const roleSettingsKey = roleId => `role-${escapeRoleIdCase(roleId)}`;

function roleSettingsRow(settings, roleId) {
  const table = roleSettingsTable(settings[ROLE_OVERRIDES]);
  return objectRecord(table?.[roleSettingsKey(roleId)]);
}

function forRole(settings, roleId) {
  const validId = isSafeRoleId(roleId);
  const row = validId ? roleSettingsRow(settings, roleId) : {};
  const next = { ...settings, activeRoleId: validId ? roleId : null };
  if (validIdleActivity(row.petIdleActivity)) next.petIdleActivity = row.petIdleActivity;
  if (validPetScale(row.petScale)) next.petScale = row.petScale;
  if (typeof row.autonomyEnabled === "boolean") next.autonomyEnabled = row.autonomyEnabled;
  next.lifeStream = next.modelAutonomy = next.autonomyEnabled;
  next.autonomyScreenEnabled = autonomyScreenAllowed(next);
  return next;
}

function backupSettingsSource(source, suffix) {
  const base = `${source}.${suffix}.bak`;
  let original;
  for (let attempt = 1; attempt <= durable.BACKUP_LIMIT; attempt++) {
    const backup = attempt === 1 ? base : `${base}-${attempt}`;
    try {
      fs.copyFileSync(source, backup, fs.constants.COPYFILE_EXCL);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (error.code !== "EEXIST") throw error;
    }
    original ??= fs.readFileSync(source);
    if (original.equals(fs.readFileSync(backup))) return;
  }
  throw new Error("Settings backup limit reached");
}

function updateRoleOverrides(userData, disk, roleId, changes) {
  const section = disk.roleSettings;
  if (Number.isSafeInteger(section?.version) && section.version > ROLE_SETTINGS_VERSION) {
    throw new SettingsError("errors.settings.role_future");
  }
  const table = roleSettingsTable(section);
  let corruptBackup;
  if (!table) {
    const source = settingsPath(userData);
    try {
      if (Object.hasOwn(disk, "roleSettings")) {
        corruptBackup = durable.backupPath(source);
        fs.copyFileSync(source, corruptBackup, fs.constants.COPYFILE_EXCL);
      } else {
        backupSettingsSource(source, "pre-role-state-v1");
      }
    } catch (error) {
      throw new SettingsError(SAVE_FAILED, undefined, { cause: error });
    }
  }
  const key = roleSettingsKey(roleId);
  const roles = { ...table };
  const row = { ...objectRecord(roles[key]), ...changes };
  if (row.petIdleActivity === null) delete row.petIdleActivity;
  if (Object.keys(row).length) roles[key] = row;
  else delete roles[key];
  disk.roleSettings = { version: ROLE_SETTINGS_VERSION, roles };
  return corruptBackup;
}

function autonomyScreenAllowed(settings) {
  const s = settings || {};
  const autonomy = Object.hasOwn(s, "autonomyEnabled") ? s.autonomyEnabled === true : s.modelAutonomy === true;
  return s.visionEnabled === true && autonomy && s.screenRulesPending !== true && s.screenRulesVersion !== 0;
}

function writeProviderKey(disk, book, id, bucket, sealKey) {
  if (book.cleared[id]) return null;
  if (book.retainPlain[id] && book.keys[id]) {
    if (id === "deepseek") disk.deepseekApiKey = book.keys[id];
    return null;
  }
  if (book.seal[id] && book.keys[id]) {
    try {
      if (typeof sealKey !== "function") throw new SettingsError('errors.settings.encryption_unavailable');
      const sealed = sealKey(book.keys[id]);
      if (id === "deepseek") disk.deepseekApiKeyEnc = sealed;
      else bucket[id] = sealed;
      return null;
    } catch (err) {
      const keyError = err instanceof Error ? err : new SettingsError('errors.settings.encryption_unavailable');
      if (book.keyEnc[id]) {
        if (id === "deepseek") disk.deepseekApiKeyEnc = book.keyEnc[id];
        else bucket[id] = book.keyEnc[id];
      } else if (id === "deepseek" && book.previousPlain[id]) {
        disk.deepseekApiKey = book.previousPlain[id];
      }
      return keyError;
    }
  }
  if (book.keyEnc[id]) {
    if (id === "deepseek") disk.deepseekApiKeyEnc = book.keyEnc[id];
    else bucket[id] = book.keyEnc[id];
  }
  return null;
}

function writeCustomCredentials(userData, disk, stored, book, patch, sealKey) {
  const updatesKey = Object.hasOwn(patch, "deepseekApiKey");
  const providerKeys = objectRecord(stored.providerKeysEnc);
  const legacy = !Object.hasOwn(stored, "customCredentials") && typeof providerKeys.custom === "string" && providerKeys.custom;
  if (!legacy && !updatesKey) return null;
  const section = objectRecord(stored.customCredentials);
  if (Object.hasOwn(stored, "customCredentials") && section.version !== CUSTOM_CREDENTIALS_VERSION) {
    throw new SettingsError(SAVE_FAILED);
  }
  const keysEnc = { ...objectRecord(section.keysEnc) };
  const next = { ...section, version: CUSTOM_CREDENTIALS_VERSION, keysEnc };
  if (legacy) {
    try { backupSettingsSource(settingsPath(userData), CUSTOM_CREDENTIALS_BACKUP); }
    catch (error) { throw new SettingsError(SAVE_FAILED, undefined, { cause: error }); }
    const { custom, ...otherKeys } = providerKeys;
    if (Object.keys(otherKeys).length) disk.providerKeysEnc = otherKeys;
    else delete disk.providerKeysEnc;
    const legacyOrigin = providers.customOrigin(storedCustomAddress(stored));
    if (legacyOrigin) keysEnc[legacyOrigin] = custom;
    else next.unboundKeyEnc = custom;
  }
  disk.customCredentials = next;
  const slot = credentialSlot(book, "custom");
  if (!updatesKey || !slot) return null;
  if (patch.deepseekApiKey && !Object.hasOwn(keysEnc, slot) && Object.keys(keysEnc).length >= CUSTOM_CREDENTIALS_LIMIT) {
    throw new SettingsError('errors.model.custom_keys_limit');
  }
  const savedKey = {};
  const keyError = writeProviderKey(disk, book, slot, savedKey, sealKey);
  if (keyError) return keyError;
  if (savedKey[slot]) keysEnc[slot] = savedKey[slot];
  else delete keysEnc[slot];
  return null;
}

function writeDisk(userData, settings, { sealKey, patch = {}, roleId, roleChanges } = {}) {
  const book = settings.providerBook;
  const original = readStoredForWrite(userData);
  const stored = migrateSettings(original);
  if (stored !== original) {
    try { backupSettingsSource(settingsPath(userData), AUTONOMY_SETTINGS_BACKUP); }
    catch (error) { throw new SettingsError(SAVE_FAILED, undefined, { cause: error }); }
  }
  const disk = { ...stored };
  for (const key of Object.keys(patch)) {
    if (!PROVIDER_PATCH_KEYS.has(key) && !(roleId && ROLE_KEYS.has(key))) disk[key] = settings[key];
  }
  if (!roleId && !validIdleActivity(disk.petIdleActivity)) delete disk.petIdleActivity;
  if (!disk.language) delete disk.language;
  const touchesAutonomy = ["autonomyEnabled", "lifeStream", "modelAutonomy"].some(key => Object.hasOwn(patch, key));
  if (!roleId && touchesAutonomy) disk.autonomyEnabled = settings.autonomyEnabled;
  const roleBackup = roleChanges && Object.keys(roleChanges).length
    ? updateRoleOverrides(userData, disk, roleId, roleChanges) : null;
  if (settings.screenRulesPending && (touchesAutonomy || Object.hasOwn(patch, "visionEnabled"))) {
    disk.screenRulesVersion = 0;
  }
  if (roleChanges?.autonomyEnabled === true && disk.visionEnabled && disk.screenRulesVersion !== 1 &&
      disk.autonomyScreenEnabled !== true) disk.screenRulesVersion = 0;

  const id = patch.modelConnectionProvider || book.provider;
  if (Object.hasOwn(patch, "modelProvider")) disk.modelProvider = book.provider;
  if (Object.hasOwn(patch, "deepseekBaseUrl")) disk.deepseekBaseUrl = DEFAULT_BASE;
  if (id === "custom" && Object.hasOwn(patch, "customBaseUrl")) disk.customBaseUrl = book.customBaseUrl;
  const savedProfiles = objectRecord(stored.providerConnections);
  const clearsCustomTools = id === "custom" && savedProfiles.custom?.tools === "no" && book.profiles.custom?.tools !== "no";
  const touchesProfile = clearsCustomTools || Object.keys(CONNECTION_FIELDS).some(key => Object.hasOwn(patch, key));
  const startsClaudeProfile = id === "claude" && !Object.hasOwn(objectRecord(stored.providerConnections), id) &&
    ["modelProvider", "deepseekModel", "visionModel", "deepseekApiKey"].some(key => Object.hasOwn(patch, key));
  if (touchesProfile || startsClaudeProfile) {
    const profiles = { ...savedProfiles };
    const profile = { ...objectRecord(profiles[id]) };
    for (const field of Object.values(CONNECTION_FIELDS)) delete profile[field];
    profiles[id] = { ...profile, ...book.profiles[id] };
    // An explicit empty Claude profile switches existing users to the new native default.
    if (!Object.keys(profiles[id]).length && id !== "claude") delete profiles[id];
    if (Object.keys(profiles).length) disk.providerConnections = profiles;
    else delete disk.providerConnections;
  }
  const modelKeys = MODEL_FIELDS.filter(([key]) => Object.hasOwn(patch, key));
  const slot = connectionSlot(id, profileFor(book, id));
  if (id === "deepseek") {
    for (const [key, field] of modelKeys) {
      if (book.models[id][field + "Set"]) disk[key] = book.models[id][field];
      else delete disk[key];
    }
  } else if (modelKeys.length) {
    const models = { ...objectRecord(stored.providerModels) };
    const row = { ...objectRecord(models[slot]) };
    for (const [, field] of modelKeys) {
      if (book.models[slot][field + "Set"]) row[field] = book.models[slot][field];
      else delete row[field];
    }
    if (Object.keys(row).length) models[slot] = row;
    else delete models[slot];
    if (Object.keys(models).length) disk.providerModels = models;
    else delete disk.providerModels;
  }

  let keyError = null;
  if (id === "custom" && (Object.hasOwn(patch, "deepseekApiKey") || Object.hasOwn(patch, "customBaseUrl"))) {
    keyError = writeCustomCredentials(userData, disk, stored, book, patch, sealKey);
  } else if (Object.hasOwn(patch, "deepseekApiKey") || (!Object.keys(patch).length && book.keyEnc.deepseek && !book.retainPlain.deepseek && stored.deepseekApiKey)) {
    const keySlot = Object.hasOwn(patch, "deepseekApiKey") ? slot : "deepseek";
    const bucket = { ...objectRecord(stored.providerKeysEnc) };
    if (keySlot === "deepseek") {
      delete disk.deepseekApiKey;
      delete disk.deepseekApiKeyEnc;
    } else {
      delete bucket[keySlot];
    }
    keyError = writeProviderKey(disk, book, keySlot, bucket, sealKey);
    if (keySlot !== "deepseek") {
      if (Object.keys(bucket).length) disk.providerKeysEnc = bucket;
      else delete disk.providerKeysEnc;
    }
  }
  if (hasStoredModelConnection(stored) !== hasStoredModelConnection(disk)) {
    // Keep the active provider and switch on the first save or when the last legacy field is removed.
    disk.modelProvider = book.provider;
    disk.deepseekEnabled = settings.deepseekEnabled;
  }
  ensureDir(userData);
  writeSettingsFile(userData, JSON.stringify(disk, null, 2));
  if (roleBackup) reportDataRecovery(t("errors.settings.role_recovered", { backup: roleBackup }));
  return keyError;
}

function loadSettings(userData, opts = {}) {
  if (!opts.readOnly) ensureDir(userData);
  let stored;
  try {
    stored = opts.readOnly ? readStored(userData) : readStoredForLoad(userData);
  } catch (err) {
    // 坏格式走上面的备份。这里只接占用、权限等读错误：不抛、不飘字、不标记，下次再读。
    if (opts.readOnly) throw err;
    noteTransientRead(userData, err);
    return recallGood(userData);
  }
  if (!opts.readOnly) transientReadWarned.delete(path.resolve(userData));
  const original = stored;
  stored = migrateSettings(original);
  const next = applyStored(stored);
  if (Object.hasOwn(stored, "roleSettings")) next[ROLE_OVERRIDES] = stored.roleSettings;
  const book = bookFromStored(stored);
  if (!hasStoredModelConnection(stored)) {
    book.provider = "gemini";
    // Sending still requires a key. Saving the first one should be sufficient to start chatting.
    next.deepseekEnabled = true;
  }
  attachKeys(book, stored, opts);
  let migrated = false;
  if (!opts.readOnly && book.retainPlain.deepseek && book.keys.deepseek && typeof opts.sealKey === "function") {
    try {
      book.keyEnc.deepseek = opts.sealKey(book.keys.deepseek);
      book.retainPlain.deepseek = false;
      migrated = true;
    } catch (_) {
      book.retainPlain.deepseek = true;
      book.keyEnc.deepseek = "";
    }
  }
  project(next, book);
  if (migrated) {
    try { writeDisk(userData, next, opts); }
    catch (error) {
      // Migration is opportunistic: a readable key/settings object remains usable.
      // Publish storage state only after the atomic replacement actually succeeds.
      book.retainPlain.deepseek = true;
      book.keyEnc.deepseek = "";
      project(next, book);
      rememberNotice(statusText(KEY_MIGRATION_FAILED), KEY_MIGRATION_FAILED);
    }
  } else if (!opts.readOnly && stored !== original) {
    const file = settingsPath(userData);
    const hasAutonomyData = ["autonomyEnabled", "lifeStream", "modelAutonomy", "roleSettings"]
      .some(key => Object.hasOwn(original, key)) || original.visionEnabled === true;
    if (hasAutonomyData && !durable.isWriteHeld(file)) {
      try {
        backupSettingsSource(file, AUTONOMY_SETTINGS_BACKUP);
        writeSettingsFile(userData, JSON.stringify(stored, null, 2));
      } catch (error) {
        console.warn("settings.json autonomy migration failed", error);
        rememberNotice(statusText(SAVE_FAILED), SAVE_FAILED);
      }
    }
  }
  if (!opts.readOnly) rememberGood(userData, next);
  return next;
}

const PROVIDER_PATCH_KEYS = new Set([
  "modelProvider",
  "modelConnectionProvider",
  ...Object.keys(CONNECTION_FIELDS),
  "deepseekModel",
  "visionModel",
  "customBaseUrl",
  "deepseekApiKey",
  "deepseekBaseUrl",
]);

function saveSettings(userData, partial, opts = {}) {
  const patch = sanitizePartial(partial || {});
  const loaded = loadSettings(userData, opts);
  const roleId = opts.roleId;
  if (roleId !== undefined && hasRoleSettings(patch) && !isSafeRoleId(roleId)) {
    throw new SettingsError("errors.settings.role_changed");
  }
  const current = roleId ? forRole(loaded, roleId) : loaded;
  if (!Object.keys(patch).length) return current;
  const book = cloneBook(current.providerBook);
  applyBookPatch(book, patch);
  const next = { ...current, providerBook: book };
  for (const key of Object.keys(patch)) {
    if (PROVIDER_PATCH_KEYS.has(key)) continue;
    next[key] = patch[key];
  }
  if (!Object.prototype.hasOwnProperty.call(patch, "autonomyEnabled") &&
      (Object.prototype.hasOwnProperty.call(patch, "lifeStream") ||
       Object.prototype.hasOwnProperty.call(patch, "modelAutonomy"))) {
    next.autonomyEnabled = next.lifeStream === true && next.modelAutonomy === true;
  }
  next.lifeStream = next.autonomyEnabled;
  next.modelAutonomy = next.autonomyEnabled;
  if (patch.screenRulesVersion === 1) {
    next.screenRulesPending = false;
    next.screenRulesVersion = 1;
  }
  next.autonomyScreenEnabled = autonomyScreenAllowed(next);
  project(next, book);
  if (next.voiceHotkey && next.hideHotkey && next.voiceHotkey === next.hideHotkey) {
    throw new SettingsError('errors.settings.hotkey_conflict');
  }
  const changed = Object.keys(patch).filter((key) => key !== "deepseekApiKey" && current[key] !== patch[key]);
  const roleChanges = roleId ? {} : null;
  if (roleChanges) {
    for (const key of ["petIdleActivity", "petScale", "autonomyEnabled"]) {
      const touched = key === "autonomyEnabled"
        ? ["autonomyEnabled", "lifeStream", "modelAutonomy"].some(alias => Object.hasOwn(patch, alias))
        : Object.hasOwn(patch, key);
      if (!touched) continue;
      if (key === "petIdleActivity" && next[key] === null) {
        if (Object.hasOwn(roleSettingsRow(loaded, roleId), key)) roleChanges[key] = null;
      } else if (next[key] !== current[key]) roleChanges[key] = next[key];
    }
    if (!Object.keys(roleChanges).length && Object.keys(patch).every(key => ROLE_KEYS.has(key))) return loaded;
  }
  const keyError = writeDisk(userData, next, { ...opts, patch, roleChanges });
  if (keyError && patch.deepseekApiKey) {
    throw new SettingsError("errors.key_save.no_encryption", { savedKeys: changed });
  }
  return loadSettings(userData, opts);
}

function publicSettings(settings, opts = {}) {
  const s = { ...settings };
  delete s[ROLE_OVERRIDES];
  s.autonomyEnabled = storedAutonomy(settings);
  s.lifeStream = s.autonomyEnabled;
  s.modelAutonomy = s.autonomyEnabled;
  s.autonomyScreenEnabled = autonomyScreenAllowed(s);
  const key = s.deepseekApiKey || "";
  s.hasDeepseekKey = Boolean(key || s.deepseekApiKeyEnc);
  s.deepseekApiKeyMasked = key ? `${key.slice(0, 5)}…${key.slice(-4)}` : "";
  s.keyUnreadable = Boolean(s.deepseekApiKeyEnc && !key);
  if (s.keyUnreadable) s.keyStorage = "unreadable";
  else if (s.retainPlaintextKey && key) s.keyStorage = "plaintext";
  else if (key || s.deepseekApiKeyEnc) s.keyStorage = "encrypted";
  else s.keyStorage = "none";
  if (Object.prototype.hasOwnProperty.call(opts, "encryptionAvailable")) {
    s.encryptionAvailable = Boolean(opts.encryptionAvailable);
  }
  delete s.deepseekApiKey;
  delete s.deepseekApiKeyEnc;
  delete s.retainPlaintextKey;
  delete s.previousPlaintextKey;
  delete s.providerBook;
  delete s.providerKeysEnc;
  delete s.providerModels;
  delete s.modelConnection;
  const book = settings.providerBook || freshBook();
  s.modelConnections = Object.fromEntries(providers.PROVIDER_IDS.map(id => {
    const { apiKey, configError, ...connection } = connectionFromBook(book, id);
    return [id, connection];
  }));
  return s;
}

module.exports = {
  settingsPath,
  readStored,
  defaultSettings,
  loadSettings,
  saveSettings,
  publicSettings,
  savedModelConnection,
  forRole,
  hasRoleSettings,
  sanitizePartial,
  autonomyScreenAllowed,
  canonicalizeDeepseekUrl,
  SettingsCorruptError,
  setCorruptNotice,
  registerCorruptNotice,
  flushCorruptNotice,
  reportDataRecovery,
  resetCorruptNotice,
  assertSettingsWritable,
  writeRevision,
  get SETTINGS_CORRUPT_NOTE() { return statusText(SETTINGS_CORRUPT_NOTE); },
  get SETTINGS_UNBACKED_NOTE() { return statusText(SETTINGS_UNBACKED_NOTE); },
  get SAVE_FAILED() { return statusText(SAVE_FAILED); },
  get UNBACKED_CORRUPT() { return statusText(UNBACKED_CORRUPT); },
};
