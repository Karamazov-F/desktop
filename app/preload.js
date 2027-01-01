const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("petApi", {
  initialAppearance: typeof process !== "undefined" && process.argv?.find(arg => arg.startsWith("--pet-appearance="))?.slice("--pet-appearance=".length),
  getAppearance: () => ipcRenderer.invoke("get-appearance"),
  onAppearanceChanged: callback => ipcRenderer.on("appearance-changed", (_event, value) => callback(value)),
  setAppearance: value => ipcRenderer.invoke("set-appearance", value),
  getHandbook: () => ipcRenderer.invoke("get-handbook"),
  getHandbookReplay: id => ipcRenderer.invoke("get-handbook-replay", id),
  setHandbookFavorite: (id, favorite) => ipcRenderer.invoke("set-handbook-favorite", id, favorite),
  confirmScriptExpression: token => ipcRenderer.send("script-expression-painted", token),
  onHandbookChanged: cb => {
    const listener = () => cb();
    ipcRenderer.on("handbook-changed", listener);
    return () => ipcRenderer.removeListener("handbook-changed", listener);
  },
  getPetDisplayNotice: () => ipcRenderer.invoke("pet-display-notice"),
  onPetDisplayNotice: cb => {
    const listener = (_event, value) => cb(value);
    ipcRenderer.on("pet-display-notice", listener);
    return () => ipcRenderer.removeListener("pet-display-notice", listener);
  },
  onControlPrepare: cb => ipcRenderer.on("control-prepare", (_event, id) => cb(id)),
  reportControlPanels: boxes => ipcRenderer.send("control-panels", boxes),
  controlPainted: id => ipcRenderer.send("control-painted", id),
  reportBehavior: payload => ipcRenderer.invoke("report-behavior", payload),
  reportBodyProgress: payload => ipcRenderer.invoke("report-body-progress", payload),
  reportPetTreeEvent: payload => ipcRenderer.invoke("pet-tree-event", payload),
  playEvent: payload => ipcRenderer.invoke("pet-play", payload),
  onPlayState: cb => ipcRenderer.on("play-state", (_event, data) => cb(data)),
  foodWorldEvent: payload => ipcRenderer.invoke("food-world-event", payload),
  getFoodBag: () => ipcRenderer.invoke("get-food-bag"),
  onStageFood: cb => ipcRenderer.on("stage-food", (_event, value) => cb(value)),
  onStageFoodEaten: cb => ipcRenderer.on("stage-food-eaten", (_event, value) => cb(value)),
  onFoodBag: cb => ipcRenderer.on("food-bag", (_event, value) => cb(value)),
  confirmPetSpaceHidden: payload => ipcRenderer.invoke("confirm-pet-space-hidden", payload),
  onPetPositionStop: cb => ipcRenderer.on("pet-position-stop", (_event, value) => cb(value)),
  reportPetPositionEnd: result => ipcRenderer.send("pet-position-ended", result),
  onWindowPerch: cb => ipcRenderer.on("pet-window-perch", (_event, command) => cb(command)),
  reportWindowPerch: result => ipcRenderer.send("pet-window-perch-progress", result),
  onPetExpression: cb => ipcRenderer.on("pet-expression", (_event, value) => cb(value)),
  onPetSpaceTravel: cb => ipcRenderer.on("pet-space-travel", (_event, travel) => cb(travel)),
  onWallpaperGrab: cb => ipcRenderer.on("wallpaper-grab", (_event, sample) => cb(sample)),
  onWallpaperDesktopPress: cb => ipcRenderer.on("wallpaper-desktop-press", (_event, press) => cb(press)),
  reportPetSpaceTravel: report => ipcRenderer.send("pet-space-travel-report", report),
  onPetSpaceChanged: cb => {
    const listener = (_event, value) => cb(value);
    ipcRenderer.on("pet-space-changed", listener);
    return () => ipcRenderer.removeListener("pet-space-changed", listener);
  },
  onPetClipHint: cb => ipcRenderer.on("pet-clip-hint", (_event, value) => cb(value)),
  onPetLifeSnapshot: cb => ipcRenderer.on("pet-life-snapshot", (_event, value) => cb(value)),
  windowMin: () => ipcRenderer.invoke("win-min"),
  windowClose: () => ipcRenderer.invoke("win-close"),
  getModelAvailability: () => ipcRenderer.invoke("get-model-availability"),
  openModelSetup: () => ipcRenderer.invoke("open-model-setup"),
  onWorkspaceFlushRequest: cb => ipcRenderer.on("workspace-flush-request", (_event, value) => cb(value)),
  workspaceFlushResult: result => ipcRenderer.invoke("workspace-flush-result", result),
  onWorkspaceFlushRelease: cb => ipcRenderer.on("workspace-flush-release", () => cb()),
  onWorkspaceSaveError: cb => ipcRenderer.on("workspace-save-error", (_event, text, localized) => cb(text, localized)),
  workspaceBootstrap: () => ipcRenderer.invoke("workspace-bootstrap"),
  workspaceRail: collapsed => ipcRenderer.invoke("workspace-rail", collapsed),
  workspaceAutonomy: (enabled, roleId) => ipcRenderer.invoke("workspace-autonomy", enabled, roleId),
  workspaceNavigate: (page, field) => ipcRenderer.invoke("workspace-navigate", page, field),
  onWorkspaceLocate: cb => ipcRenderer.on("workspace-locate", (_event, field) => cb(field)),
  onWorkspacePageHidden: cb => ipcRenderer.on("workspace-page-hidden", () => cb()),
  testModelConnection: id => ipcRenderer.invoke("model-connection:test", id),
  openProviderKeyPage: (id, regionId) => ipcRenderer.invoke("model-connection:open-key-page", id, regionId),
  cancelModelConnectionTest: () => ipcRenderer.invoke("model-connection:cancel-test"),
  openPrivacy: () => ipcRenderer.invoke("open-privacy"),
  openHelpDirectory: () => ipcRenderer.invoke("open-help-directory"),
  openPetDisplayNoticeDetails: () => ipcRenderer.invoke("pet-display-notice-details"),
  exportDiagnostic: () => ipcRenderer.invoke("export-diagnostic"),
  getDiagnosticStatus: () => ipcRenderer.invoke("diagnostic-status"),
  openDiagnosticFolder: () => ipcRenderer.invoke("open-diagnostic-folder"),
  onWorkspaceState: cb => ipcRenderer.on("workspace-state", (_event, value) => cb(value)),
  holdChatPresentation: proof => ipcRenderer.invoke("chat-presentation-hold", proof),
  playChatPresentationCue: (proof, ref) => ipcRenderer.invoke("chat-presentation-cue", proof, ref),
  acknowledgeChatPresentation: proof => ipcRenderer.invoke("chat-presentation-ack", proof),
  acknowledgeScriptSpeech: payload => ipcRenderer.send("script-speech-ack", payload),
  onDailyCard: cb => ipcRenderer.on("daily-card", (_event, value) => cb(value)),
  closeDailyCard: () => ipcRenderer.invoke("daily-card-close"),
  resizeDailyCard: payload => ipcRenderer.invoke("daily-card-size", payload),
  onChatReplyDisplay: cb => ipcRenderer.on("chat-reply-display", (_event, value) => cb(value)),
  cancelChat: () => ipcRenderer.invoke("cancel-chat"),
  copyText: text => ipcRenderer.invoke("copy-text", text),
  openChatWithDraft: request => ipcRenderer.invoke("open-chat-with-draft", request),
  approveChatDraft: id => ipcRenderer.invoke("approve-chat-draft", id),
  completeChatDraft: (id, applied) => ipcRenderer.send("complete-chat-draft", id, applied),
  onChatDraft: cb => ipcRenderer.on("chat-draft", (_event, value) => cb(value)),
  getCompanionStatus: () => ipcRenderer.invoke("companion-status"),
  getMemories: () => ipcRenderer.invoke("get-memories"),
  getSchedule: () => ipcRenderer.invoke("schedule-list"),
  deleteSchedule: request => ipcRenderer.invoke("schedule-delete", request),
  restoreSchedule: request => ipcRenderer.invoke("schedule-restore", request),
  onScheduleChanged: cb => ipcRenderer.on("schedule-changed", (_event, value) => cb(value)),
  backfillMemoryDisplay: request => ipcRenderer.invoke("backfill-memory-display", request),
  correctMemory: request => ipcRenderer.invoke("correct-memory", request),
  removeMemory: request => ipcRenderer.invoke("remove-memory", request),
  resolveOldMemories: request => ipcRenderer.invoke("resolve-old-memories", request),
  undoMemory: request => ipcRenderer.invoke("undo-memory", request),
  openMemoryDiary: request => ipcRenderer.invoke("open-memory-diary", request),
  getConversationDiagnostics: () => ipcRenderer.invoke("conversation-diagnostics"),
  beginPetDrag: payload => ipcRenderer.invoke("begin-pet-drag", payload),
  endPetDrag: payload => ipcRenderer.invoke("end-pet-drag", payload),
  reportPetGround: payload => ipcRenderer.invoke("report-pet-ground", payload),
  reportPetFacing: direction => ipcRenderer.send("report-pet-facing", direction),
  getBootstrap: () => ipcRenderer.invoke("get-bootstrap"),
  diaryBootstrap: () => ipcRenderer.invoke("diary-bootstrap"),
  diaryReadPages: (request) => ipcRenderer.invoke("diary-read-pages", request),
  diaryClose: () => ipcRenderer.invoke("diary-close"),
  diaryPassThrough: pass => ipcRenderer.invoke("diary-pass-through", pass === true),
  setPack: (packId) => ipcRenderer.invoke("set-pack", packId),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  updateStatus: () => ipcRenderer.invoke("update-status"),
  updateCheck: () => ipcRenderer.invoke("update-check"),
  updateVersions: () => ipcRenderer.invoke("update-versions"),
  updateDownload: (version) => ipcRenderer.invoke("update-download", version),
  updateInstall: () => ipcRenderer.invoke("update-install"),
  updateCancelDownload: () => ipcRenderer.invoke("update-cancel-download"),
  updateAutoDownload: (enabled) => ipcRenderer.invoke("update-auto-download", enabled),
  updateRollback: () => ipcRenderer.invoke("update-rollback"),
  updateIgnoreAvailable: (version) => ipcRenderer.invoke("update-ignore-available", version),
  updateOpenRelease: (version) => ipcRenderer.invoke("update-open-release", version),
  updateOpenReleases: () => ipcRenderer.invoke("update-open-release"),
  updateResetIgnored: () => ipcRenderer.invoke("update-reset-ignored"),
  updateOpenBackups: () => ipcRenderer.invoke("update-open-backups"),
  updateDeleteBackups: () => ipcRenderer.invoke("update-delete-backups"),
  onUpdateStatus: (cb) => {
    const listener = (_event, status) => cb(status);
    ipcRenderer.on("update-status-changed", listener);
    return () => ipcRenderer.removeListener("update-status-changed", listener);
  },
  getCurrentPack: () => ipcRenderer.invoke("get-current-pack"),
  onWallpaperScene: cb => ipcRenderer.on("wallpaper-scene", (_e, scene) => cb(scene)),
  onWallpaperIntent: cb => ipcRenderer.on("wallpaper-intent", (_e, intent) => cb(intent)),
  onWallpaperPause: cb => ipcRenderer.on("wallpaper-pause", (_e, state) => cb(state)),
  setWallpaperPassthrough: pass => ipcRenderer.send("wallpaper-passthrough", Boolean(pass)),
  reportWallpaperPose: pose => ipcRenderer.send("wallpaper-pose", pose),
  onWallpaperPose: cb => ipcRenderer.on("wallpaper-pose", (_e, pose) => cb(pose)),
  reportWallpaperInputBounds: value => ipcRenderer.send("wallpaper-input-bounds", value),
  reportWallpaperDialogueBounds: value => ipcRenderer.send("wallpaper-dialogue-bounds", value),
  onWallpaperDialogueBounds: cb => ipcRenderer.on("wallpaper-dialogue-bounds", (_event, value) => cb(value)),
  reportWallpaperExpressionSlot: value => ipcRenderer.send("wallpaper-expression-slot", value),
  onWallpaperExpressionSlot: cb => ipcRenderer.on("wallpaper-expression-slot", (_event, value) => cb(value)),
  onWallpaperInputOpen: cb => ipcRenderer.on("wallpaper-input-open", (_event, value) => cb(value)),
  onWallpaperInputOutside: cb => ipcRenderer.on("wallpaper-input-outside", () => cb()),
  setWallpaperEditor: on => ipcRenderer.send("wallpaper-input-editor", on),
  onWallpaperInputConfig: cb => ipcRenderer.on("wallpaper-input-config", (_e, value) => cb(value)),
  onWallpaperInputReset: cb => ipcRenderer.on("wallpaper-input-reset", (_e, value) => cb(value)),
  onWallpaperInputCursor: cb => ipcRenderer.on("wallpaper-input-cursor", (_e, point) => cb(point)),
  onWallpaperTip: cb => ipcRenderer.on("wallpaper-tip", (_e, value) => cb(value)),
  reportVoiceError: (detail) => ipcRenderer.invoke("report-voice-error", String(detail || "").slice(0, 1000)),
  reportRendererError: payload => ipcRenderer.invoke("report-renderer-error", payload),
  onPetMenuRefresh: cb => ipcRenderer.on("pet-menu-refresh", (_event, preserveStatus) => cb(preserveStatus)),
  getLocale: () => ipcRenderer.invoke("get-locale"),
  setLanguage: lang => ipcRenderer.invoke("set-language", lang),
  onLanguageChanged: cb => ipcRenderer.on("language-changed", (_e, snapshot) => cb(snapshot)),
  saveSettings: (partial, roleId) => ipcRenderer.invoke("save-settings", partial, roleId),
  clearMemory: (packId, phrase) => ipcRenderer.invoke("clear-memory", { packId, phrase }),
  clearLastImportDir: () => ipcRenderer.invoke("clear-last-import-dir"),
  importPack: (selectedId) => ipcRenderer.invoke("import-pack", selectedId),
  importPackFolder: () => ipcRenderer.invoke("import-pack-folder"),
  charactersList: () => ipcRenderer.invoke("characters-list"),
  charactersGet: (id) => ipcRenderer.invoke("characters-get", id),
  charactersCreate: (options) => ipcRenderer.invoke("characters-create", options),
  charactersSave: (id, card, resourcePackId) => ipcRenderer.invoke("characters-save", id, card, resourcePackId),
  charactersDelete: (id) => ipcRenderer.invoke("characters-delete", id),
  charactersRestore: (id) => ipcRenderer.invoke("characters-restore", id),
  charactersReset: (id) => ipcRenderer.invoke("characters-reset", id),
  charactersPackAnimation: (packId) => ipcRenderer.invoke("characters-pack-animation", packId),
  onCharactersChanged: (cb) => ipcRenderer.on("characters-changed", () => cb()),
  resizeToPack: (size) => ipcRenderer.invoke("resize-to-pack", size),
  chat: (text, draftOwner, epoch) => ipcRenderer.invoke("chat", text, draftOwner, epoch),
  onComposeSpaceEpoch: cb => ipcRenderer.on("compose-space-epoch", (_event, epoch) => cb(epoch)),
  answerChoice: request => ipcRenderer.invoke("answer-choice", request),
  onReplyChoicesInvalidated: cb => ipcRenderer.on("reply-choices-invalidated", (_event, value) => cb(value)),
  onLlmFailure: cb => ipcRenderer.on("llm-failure", (_event, value) => cb(value)),
  openChat: () => ipcRenderer.invoke("open-chat"),
  openTarot: proposal => ipcRenderer.invoke("tarot-open", proposal),
  setMousePassthrough: (pass) => ipcRenderer.send("mouse-passthrough", pass),
  onPetPointer: cb => ipcRenderer.on("pet-pointer", (_event, point) => cb(point)),
  setComposeOpen: (open) => ipcRenderer.invoke("set-compose-open", open),
  setComposeHover: (hovered) => ipcRenderer.send("compose-hover", Boolean(hovered)),
  setPetComposeHover: (hovered, dismissLauncher) => ipcRenderer.send("pet-compose-hover", Boolean(hovered), Boolean(dismissLauncher)),
  setComposeExpanded: (expanded) => ipcRenderer.send("compose-expanded", Boolean(expanded)),
  setComposeFieldHeight: (height) => ipcRenderer.send("compose-field-height", height),
  setComposeHintText: (text, source) => ipcRenderer.send("compose-hint-text", String(text || "").slice(0, 4096), source === "note" ? "note" : "other"),
  floatText: (text) => ipcRenderer.send("float-text", String(text || "")),
  setComposeHold: (on) => ipcRenderer.send("compose-hold", Boolean(on)),
  onComposeLayout: (cb) => ipcRenderer.on("compose-layout", (_e, layout) => cb(layout || {})),
  onComposeExpand: (cb) => ipcRenderer.on("compose-expand", () => cb()),
  onComposeExpandedSync: (cb) => ipcRenderer.on("compose-expanded-sync", (_e, payload) => cb(Boolean(payload && payload.expanded))),
  openPetMenu: (pt) => ipcRenderer.invoke("open-pet-menu", pt),
  getPetMenu: () => ipcRenderer.invoke("get-pet-menu"),
  petMenuCommand: (cmd) => ipcRenderer.invoke("pet-menu-command", cmd),
  dragBy: (delta) => ipcRenderer.send("pet-drag-by", delta),
  nudgeBy: (delta) => ipcRenderer.send("pet-nudge-by", delta),
  getWorkArea: () => ipcRenderer.invoke("get-work-area"),
  voiceStart: (source) => ipcRenderer.invoke("voice-start", source || "hotkey"),
  voiceReady: (sessionId) => ipcRenderer.invoke("voice-ready", sessionId),
  voiceStop: (sessionId, limitReached = false) => ipcRenderer.invoke("voice-stop", sessionId, limitReached),
  voiceCancel: (sessionId) => ipcRenderer.invoke("voice-cancel", sessionId),
  transcribeAudio: (bytes, mime, autoSend, sessionId) =>
    ipcRenderer.invoke("transcribe-audio", {
      data: bytes,
      mime,
      autoSend,
      sessionId,
    }),
  getChatLog: (request) => ipcRenderer.invoke("get-chat-log", request),
  stageHold: (on) => ipcRenderer.send("stage-hold", on === true),
  beginStagePetPress: (serial, type) => ipcRenderer.send("stage-pet-press", serial, type),
  endStagePetPress: serial => ipcRenderer.send("stage-pet-press", serial, null),
  onStagePetPressLost: cb => ipcRenderer.on("stage-pet-press-lost", (_event, serial) => cb(serial)),
  stageDialogueHold: on => ipcRenderer.send("stage-dialogue-hold", on === true),
  reportStagePetLayout: report => ipcRenderer.send("stage-pet-layout", report),
  reportStageMotionEnd: report => ipcRenderer.send("stage-motion-end", report),
  onStageLayoutContext: cb => ipcRenderer.on("stage-layout-context", (_e, context) => cb(context)),
  onComposeVisibility: cb => ipcRenderer.on("compose-visibility", (_e, visible) => cb(visible === true)),
  reportStagePetRect: (rect, context) => ipcRenderer.send("stage-pet-rect", rect, context),
  onStageChatTurn: cb => ipcRenderer.on("stage-chat-turn", (_e, turn) => cb(turn)),
  onStageComposeBox: cb => ipcRenderer.on("stage-compose-box", (_e, rect) => cb(rect)),
  onStageCursor: cb => ipcRenderer.on("stage-cursor", (_event, point) => cb(point)),
  onStageNest: cb => ipcRenderer.on("stage-nest", (_event, target) => cb(target)),
  onNestReturnHint: cb => ipcRenderer.on("nest-return-hint", (_event, hint) => cb(hint)),
  nestPointer: payload => ipcRenderer.send("nest-pointer", payload),
  onNestFrameClock: cb => ipcRenderer.on("nest-frame-clock", (_event, on) => cb(on)),
  onStageVisibility: (cb) => {
    ipcRenderer.on("stage-visibility", (_e, visible) => cb(visible === true));
  },
  onPackChanged: (cb) => {
    ipcRenderer.on("pack-changed", (_e, id) => cb(id));
  },
  onSettingsChanged: (cb) => {
    ipcRenderer.on("settings-changed", (_e, s) => cb(s));
  },
  onPetScaleGeometryChanged: (cb) => {
    ipcRenderer.on("pet-scale-geometry", (_e, geometry) => cb(geometry || {}));
  },
  onPlayAction: (cb) => {
    ipcRenderer.on("play-action", (_e, name) => cb(name));
  },
  onShowBubble: (cb) => {
    ipcRenderer.on("show-bubble", (_e, text) => cb(text));
  },
  onFacing: (cb) => {
    ipcRenderer.on("facing", (_e, dir) => cb(dir));
  },
  onVoiceRecord: (cb) => {
    ipcRenderer.on("voice-record", (_e, cmd) => cb(cmd));
  },
  onVoiceState: (cb) => {
    ipcRenderer.on("voice-state", (_e, s) => cb(s));
  },
  onVoiceTranscript: (cb) => {
    ipcRenderer.on("voice-transcript", (_e, s) => cb(s));
  },
  onOpenCompose: (cb) => {
    ipcRenderer.on("open-compose", (_e, extra) => cb(extra || {}));
  },
  onComposeFlag: (cb) => {
    ipcRenderer.on("compose-flag", (_e, on) => cb(Boolean(on)));
  },
  onComposeHint: (cb) => {
    ipcRenderer.on("compose-hint", (_e, text) => cb(text || ""));
  },
  onComposeNote: (cb) => {
    ipcRenderer.on("compose-note", (_e, payload) => cb(payload || {}));
  },
  onFloatText: (cb) => {
    ipcRenderer.on("float-text", (_e, text) => cb(text || ""));
  },
  onChatStage: cb => ipcRenderer.on("chat-stage", (_event, value) => cb(value)),
  onChatToolConfirmation: cb => ipcRenderer.on("chat-tool-confirmation", (_event, value) => cb(value)),
  answerChatToolConfirmation: (id, approved) => ipcRenderer.invoke("answer-chat-tool-confirmation", id, approved),
  onThinking: (cb) => {
    ipcRenderer.on("chat-thinking", (_e, on) => cb(on));
  },
  onChatTurn: (cb) => {
    ipcRenderer.on("chat-turn", (_e, payload) => cb(payload || {}));
  },
  onChatSessionRenewed: cb => ipcRenderer.on("chat-session-renewed", (_event, draft) => cb(draft)),
  onChatCleared: (cb) => {
    ipcRenderer.on("chat-cleared", () => cb());
  },
  listPromptHotEdit: () => ipcRenderer.invoke("prompt-hot-edit-list"),
  readPromptHotEdit: (id) => ipcRenderer.invoke("prompt-hot-edit-read", id),
  savePromptHotEdit: (id, text) => ipcRenderer.invoke("prompt-hot-edit-save", id, text),
  resetPromptHotEdit: (id) => ipcRenderer.invoke("prompt-hot-edit-reset", id),
  cancelPromptHotEdit: () => ipcRenderer.invoke("prompt-hot-edit-cancel"),
  onPromptHotEditOpen: (cb) => {
    ipcRenderer.on("prompt-hot-edit-open", (_event, id) => cb(id));
  },
  onAutonomyDisplay: (cb) => {
    ipcRenderer.on("autonomy-display", (_e, payload) => cb(payload || {}));
  },
  onAutonomyDisplayCancel: (cb) => {
    ipcRenderer.on("autonomy-display-cancel", (_e, payload) => cb(payload || {}));
  },
  autonomyDisplayAck: (payload) => ipcRenderer.invoke("autonomy-display-ack", payload || {}),
  autonomySetBusy: (name, on) => ipcRenderer.invoke("autonomy-set-busy", { name, on: Boolean(on) }),
  autonomyActivity: (kind) => ipcRenderer.invoke("autonomy-activity", { kind: String(kind || "") }),
});
