const { app, safeStorage } = require("electron");
const path = require("path");
const paths = require("../lib/paths");
const settingsLib = require("../lib/settings");
const { t, getLanguage } = require("../lib/i18n");
const { SettingsError } = require("../lib/user-errors");
const { listPacksFromDirs, packListRevision } = require("../lib/packs");
const characters = require("../lib/character-cards");
const { product, resourceDir } = require("../lib/independent");

const BUBBLE_SLOT = 380;
const BUNDLED_PACKS = product ? path.join(resourceDir(), "packs") : paths.bundledPacksDir();

const state = {
  petWindow: null,
  chatWindow: null,
  workspaceWindow: null,
  memoriesWindow: null,
  lastChatBounds: null,
  composeWindow: null,
  petMenuWindow: null,
  settingsWindow: null,
  habitsWindow: null,
  modelsWindow: null,
  privacyWindow: null,
  charactersWindow: null,
  diaryWindow: null,
  promptHotEditWindow: null,
  tray: null,
  voiceBusy: false,
  captureInProgress: false,
  voiceHotkeyArmed: false,
  voicePhase: "idle",
  voiceSource: "hotkey",
  composeOpen: false,
  petComposeHover: false,
  composerHover: false,
  composeHoverCloseTimer: null,
  composeNoteHoldTimer: null,
  composeNoteText: "",
  composeHintText: "",
  composeHintIsNote: false,
  composeNoteKeepOpen: false,
  composeNoteUntilLeave: false,
  composeExpanded: false,
  composeFieldHeight: 52,
  composeVoicePin: false,
  hiddenByFullscreen: false,
  nudgePos: null,
  petOuterSize: null,
  appliedPetContent: null,
  composeBlurArmed: false,
};

function appFile(...parts) {
  return path.join(paths.appDir(), ...parts);
}

function userData() {
  return paths.userDataDir(app);
}

function importedDir() {
  return paths.ensureDir(paths.importedPacksDir(userData()));
}

function cacheDir() {
  // Only the imported archive is durable. Keep unpacked playback frames with
  // the other disposable session files, outside full update snapshots.
  return paths.ensureDir(paths.packCacheDir(app.getPath?.("sessionData") || userData()));
}

function packDirs() {
  return product ? [BUNDLED_PACKS] : [BUNDLED_PACKS, importedDir()];
}

function keyOpts() {
  let available = false;
  try {
    available = safeStorage.isEncryptionAvailable();
  } catch (_) {
    available = false;
  }
  if (!available) {
    return {
      encryptionAvailable: false,
      sealKey() {
        throw new Error(t("errors.settings.encryption_unavailable"));
      },
      openKey() {
        throw new Error(t("errors.settings.decryption_unavailable"));
      },
    };
  }
  return {
    encryptionAvailable: true,
    sealKey(plain) {
      return safeStorage.encryptString(String(plain)).toString("base64");
    },
    openKey(enc) {
      return safeStorage.decryptString(Buffer.from(String(enc), "base64"));
    },
  };
}

// Process-only ordering metadata; never persisted in settings.json.
let settingsRevision = 0;
// The latest settings read or written in this process.
let preparedSettings = null;
// The chatter hot path: the role of the last resolution (see activeContext)
// and the latest settings, as they are. It never resolves or reads a file, so
// a click or chatter tick cannot rescan a pack's thousands of files, and it
// holds no older role after a resolution replaced it.
function chatterContext() {
  return { pack: preparedActive ? preparedActive.pack : null, settings: preparedSettings };
}
function presentSettings(settings) {
  const opts = keyOpts();
  return { ...settingsLib.publicSettings(settings, { encryptionAvailable: opts.encryptionAvailable }),
    ...(product ? { independent: product } : {}),
    modelAvailability: require("../lib/model-availability").modelAvailability(settings), settingsRevision };
}

function loadSettings() {
  return prepareSettings(settingsLib.loadSettings(userData(), keyOpts())).settings;
}

function readSettings() {
  return prepareSettings(settingsLib.loadSettings(userData(), { ...keyOpts(), readOnly: true })).settings;
}

function modelConnectionSnapshot(providerId) {
  const settings = readSettings();
  return { settingsRevision, connection: settingsLib.savedModelConnection(settings, providerId) };
}

function saveSettings(partial, expectedRoleId) {
  return saveSettingsChange(partial, expectedRoleId).saved;
}

// Saves and returns the settings before and after, for callers that compare
// them without a second read.
function saveSettingsChange(partial, expectedRoleId) {
  if (product && Object.hasOwn(partial || {}, "packId")) require("./fixed-role").assertEditable();
  const prev = loadSettings();
  if (state.updatePreparing) throw new Error(t("errors.settings.save_during_update"));
  const scoped = settingsLib.hasRoleSettings(partial);
  if (scoped && expectedRoleId !== undefined && expectedRoleId !== prev.activeRoleId) {
    throw new SettingsError("errors.settings.role_changed");
  }
  const options = { ...keyOpts(), ...(scoped ? { roleId: prev.activeRoleId } : {}) };
  const schedules = partial?.packId ? require("./scheduled-events") : null;
  // Retract an undelivered reminder while the outgoing role still owns its file.
  schedules?.beforeRoleChange(partial.packId);
  const { settings: saved, pack } = prepareSettings(settingsLib.saveSettings(userData(), partial, options));
  settingsRevision++;
  schedules?.roleChanged();
  if (partial && partial.packId) {
    try { require("./tarot").invalidateChangedOwner(); }
    catch (error) { require("./tarot").reportOpenError(error); }
  }
  try {
    require("./autonomy").notifySettingsSaved(prev, saved);
  } catch (_) {
    /* autonomy not loaded */
  }
  require("./pet-space-runtime").reconcileCurrent(saved, partial?.packId ? "role-switch" : "settings", false, pack);
  if (prev.wallpaperEnabled !== saved.wallpaperEnabled || prev.wallpaperDisplayId !== saved.wallpaperDisplayId || prev.packId !== saved.packId) {
    require("./stage-window").fitStage();
  }
  require("./wallpaper").notifySettingsSaved();
  return { previous: prev, saved };
}

// The pack scan is memoized in lib/packs (explicit invalidation by its writers
// plus directory stamps); every call returns fresh copies. Cards and settings
// are small and are still read on each call, so role switches and card edits
// show up immediately.
function rawPacks() {
  if (product) return [require("./fixed-role").fixedRole(BUNDLED_PACKS, cacheDir())];
  return listPacksFromDirs(packDirs(), { cacheDir: cacheDir(), reuseValidated: true, memo: true });
}

function allPacks() {
  return packsWithCards(settingsLib.loadSettings(userData(), keyOpts()));
}

function packsWithCards(settings) {
  const packs = rawPacks();
  if (product) return packs;
  const visualById = new Map(packs.map((pack) => [pack.id, pack]));
  const fallback = packs[0];
  const fallbackResourceId = typeof characters.defaultAnimationResourceId === "function"
    ? characters.defaultAnimationResourceId(packs)
    : (fallback?.id || null);
  const resolveBoundPackForTraits = require("../lib/personality-traits")?.resolveBoundPackForTraits;
  return characters.listCards(userData(), packs, settings).map((row) => {
    const visual = visualById.get(row.resourcePackId) || fallback;
    if (!visual) return null;
    const traitPack = resolveBoundPackForTraits
      ? resolveBoundPackForTraits(row, packs, fallbackResourceId)
      : (row.resourcePackId ? (visualById.get(row.resourcePackId) || null) : (visualById.get(fallbackResourceId) || fallback || null));
    const data = row.card.data;
    const persona = {
      ...(visual.persona || {}), displayName: data.name || t("characters.unnamed"),
      greeting: data.first_mes, systemPrompt: data.system_prompt, summary: data.description,
    };
    const behaviorTree = visual.behaviorTree ?? require("../lib/generic-scripts").defaultBehavior;
    return { ...visual, behaviorTree, id: row.id, cardId: row.id, resourcePackId: row.resourcePackId,
      behaviors: visualById.get(row.resourcePackId)?.behaviors,
      emotions: visualById.get(row.resourcePackId)?.emotions,
      personalityTraitPool: traitPack?.personalityTraitPool,
      card: row.card, name: persona.displayName, persona };
  }).filter(Boolean);
}

// One fresh resolution: the settings read, every role, and the active one.
// It refreshes the prepared context below.
function resolveActive() {
  return prepareSettings(settingsLib.loadSettings(userData(), keyOpts()), true);
}

function prepareSettings(globalSettings, force = false) {
  if (product) globalSettings = { ...globalSettings, packId: product.roleId };
  const stamp = activeStamp();
  const reuse = !force && preparedActive?.stamp === stamp && preparedActive.settings.packId === globalSettings.packId;
  const packs = reuse ? null : packsWithCards(globalSettings);
  const pack = reuse ? preparedActive.pack : packs.find((row) => row.id === globalSettings.packId) || packs[0] || null;
  if (preparedActive && preparedActive.pack?.id !== pack?.id) settingsRevision++;
  const settings = Object.freeze(settingsLib.forRole(globalSettings, pack?.id));
  preparedSettings = settings;
  // Freeze the wrapper and settings snapshot; `pack` keeps its identity with currentPack().
  preparedActive = Object.freeze({ stamp, pack, settings });
  return { pack, packs, settings };
}

function currentPack() {
  return resolveActive().pack;
}

// What the active role depends on, as in-process write counters: pack roots
// (lib/packs writers), the card index and settings.json (their lib writers).
// The locale also supplies the fallback display name for unnamed roles.
// Reading them touches no file.
function activeStamp() {
  return `${getLanguage()}:${packListRevision()}:${characters.storeRevision()}:${settingsLib.writeRevision()}`;
}

// The one prepared role context: the active role and the settings it was
// resolved with, from the last resolveActive(). Per-gesture and per-turn checks
// (drag, ground reports, chat liveness, the reply hold, autonomy ticks) use it
// and read no file. Every in-process write to packs, cards or settings changes
// the stamp, so the next call resolves again; a settings reload elsewhere that
// shows another packId (an outside edit) also resolves again. chatterContext()
// reads the same record without resolving. Read-only: callers must not mutate it.
let preparedActive = null;
function activeContext() {
  if (!preparedActive || preparedActive.stamp !== activeStamp()) resolveActive();
  return { pack: preparedActive.pack, settings: preparedActive.settings };
}

function activePack() {
  return activeContext().pack;
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

module.exports = {
  state,
  BUBBLE_SLOT,
  BUNDLED_PACKS,
  appFile,
  userData,
  importedDir,
  cacheDir,
  packDirs,
  loadSettings,
  saveSettings,
  saveSettingsChange,
  presentSettings,
  readSettings,
  modelConnectionSnapshot,
  allPacks,
  rawPacks,
  currentPack,
  resolveActive,
  activePack,
  activeContext,
  chatterContext,
  clamp,
};
