const { $, api, saved, save, load, showStatus, onLocaleChanged, t } = window.PetSettings;
const hotkeys = window.PetHotkeys;
const toggles = ["petDisplayEnabled", "wallpaperEnabled", "alwaysOnTop", "hideOnFullscreen", "autonomyEnabled", "dailyTarotEnabled", "visionEnabled"];
const editing = new Map();
const roleFields = ["petIdleActivity", "petScale", "autonomyEnabled"];
let shownRole, scaleGeometry;
const fieldStatus = new Map();
function noteBeside(key, message, error = false) {
  let status = fieldStatus.get(key);
  if (!status) {
    const input = $(key) || $("screenRulesChoice");
    status = document.createElement("p");
    status.className = "field-status hint";
    status.setAttribute("role", "status");
    const row = input.closest("label") || input;
    row.after(status);
    fieldStatus.set(key, status);
  }
  status.dataset.error = String(error);
  window.PetUserErrors.renderStatus(status, message);
  status.hidden = !status.textContent;
}
function syncScaleProgress() {
  const input = $("petScale");
  const val = Number(input.value) || 100;
  $("petScaleValue").value = `${val}%`;
  const pct = Math.max(0, Math.min(100, ((val - 50) / 150) * 100));
  input.style?.setProperty?.("--habits-range-pct", `${pct.toFixed(2)}%`);
}
function scaleHint(s) {
  scaleGeometry = s;
  const requested = Number(s.requestedScale ?? s.petScale);
  const effective = Number(s.effectiveScale);
  const constrained = s.constrained === true && Number.isFinite(effective) && effective < requested;
  $("petScaleEffectiveHint").hidden = !constrained;
  $("petScaleEffectiveHint").textContent = constrained ? t("habits.display.actual_scale", { scale: Math.round(effective * 100) }) : "";
}
function formatHotkey(input, value) {
  input.dataset.accel = hotkeys.normalize(value);
  input.value = hotkeys.formatDisplay(input.dataset.accel);
  input.placeholder = t("habits.hotkey.placeholder");
}
function render(s, geometry = s) {
  const roleChanged = s.activeRoleId !== shownRole;
  if (roleChanged) {
    shownRole = s.activeRoleId;
    for (const key of roleFields) {
      editing.delete(key);
      if (fieldStatus.has(key)) noteBeside(key, "");
    }
  }
  for (const key of toggles) {
    if (editing.has(key)) continue;
    $(key).checked = key === "petDisplayEnabled" ? !s.hidden : key === "hideOnFullscreen" ? s[key] !== false : Boolean(s[key]);
  }
  $("petOptions").disabled = !$("petDisplayEnabled").checked;
  // A role without wallpaper shows none whatever the switch says. The stored choice is kept for the next role.
  const noWallpaper = s.wallpaperAvailable === false;
  if (noWallpaper) $("wallpaperEnabled").checked = false;
  $("wallpaperOptions").hidden = !$("wallpaperEnabled").checked;
  $("wallpaperEnabled").disabled = noWallpaper;
  $("wallpaperUnavailable").hidden = !noWallpaper;
  if (!editing.has("wallpaperDisplayId") && document.activeElement !== $("wallpaperDisplayId")) {
    const displays = [{ id: "", label: t("habits.display.primary") }, ...(s.wallpaperDisplays || [])];
    $("wallpaperDisplayId").replaceChildren(...displays.map(display => new Option(display.label, display.id)));
    $("wallpaperDisplayId").value = s.wallpaperDisplayId || "";
  }
  if (!editing.has("petIdleActivity")) $("petIdleActivity").value = s.petIdleActivity || "balanced";
  if (!editing.has("petScale") && (roleChanged || document.activeElement !== $("petScale"))) $("petScale").value = String(Math.round((s.petScale || 1) * 100));
  syncScaleProgress();
  scaleHint(geometry);
  for (const key of ["hideHotkey", "voiceHotkey"]) {
    if (!editing.has(key) && document.activeElement !== $(key)) formatHotkey($(key), s[key]);
  }
  const vision = $("visionEnabled").checked, autonomy = $("autonomyEnabled").checked;
  const tarot = $("dailyTarotEnabled").checked && !$("dailyTarotRow").hidden;
  const model = window.PetModelEntry.describe(s.modelAvailability);
  const retained = t("habits.model.inactive");
  const inactive = model.ready ? "" : [model.text, retained].join(" ");
  $("behaviorModel").hidden = model.ready || !(autonomy || tarot);
  $("behaviorModelHint").textContent = inactive;
  $("configureModel").textContent = model.action;
  $("configureModel").onclick = () => model.open().catch(showStatus);
  const visualModel = s.visionModel || s.deepseekModel;
  $("screenRulesChoice").hidden = s.screenRulesPending !== true;
  $("screenModeHint").textContent = !vision ? t("habits.screen_mode.off")
    : !model.ready ? ($("behaviorModel").hidden ? inactive : retained)
    : !visualModel ? t("habits.companion.vision_unset")
    : s.screenRulesPending ? t("habits.screen_mode.pending")
    : autonomy ? t("habits.screen_mode.autonomy")
    : t("habits.screen_mode.manual");
  $("visionReadyHint").textContent = vision && model.ready && visualModel ? t("habits.vision.current_model", { model: visualModel }) : "";
  const needsSetup = vision && !model.ready && $("behaviorModel").hidden;
  $("configureVision").textContent = needsSetup ? model.action : t("habits.vision.configure");
  $("configureVision").onclick = () => (needsSetup ? model.open() : api.workspaceNavigate("models", "visionModel")).catch(showStatus);
}
async function update(key, patch, message = "") {
  const token = Symbol(key);
  editing.set(key, token);
  render(saved);
  noteBeside(key, "");
  let result;
  try {
    result = await save(patch);
    if (editing.get(key) === token) {
      const bind = key === "voiceHotkey" ? result.hotkeyBind?.voice : key === "hideHotkey" ? result.hotkeyBind?.hide : true;
      const bindingFailed = bind === false && Boolean(patch[key]);
      noteBeside(key, bindingFailed ? t("habits.hotkey.bind_failed") : message, bindingFailed);
    }
  } catch (error) {
    if (editing.get(key) === token) noteBeside(key, error, true);
  }
  finally {
    if (editing.get(key) === token) {
      editing.delete(key);
      render(saved);
    }
  }
  return result;
}
for (const key of toggles) {
  $(key).addEventListener("change", () => update(key, key === "petDisplayEnabled" ? { hidden: !$(key).checked } : { [key]: $(key).checked }));
}
$("wallpaperDisplayId").addEventListener("change", () => update("wallpaperDisplayId", { wallpaperDisplayId: $("wallpaperDisplayId").value }));
$("petIdleActivity").addEventListener("change", () => update("petIdleActivity", { petIdleActivity: $("petIdleActivity").value }));
$("petScale").addEventListener("input", syncScaleProgress);
$("petScale").addEventListener("change", () => update("petScale", { petScale: Number($("petScale").value) / 100 }));

for (const [key, other, clear] of [["hideHotkey", "voiceHotkey", "clearHideHotkey"], ["voiceHotkey", "hideHotkey", "clearVoiceHotkey"]]) {
  const input = $(key);
  function change(value) {
    if (value && value === $(other).dataset.accel) return showStatus(t("habits.hotkey.duplicate"));
    if (value === input.dataset.accel) return;
    formatHotkey(input, value);
    update(key, { [key]: value });
  }
  input.addEventListener("focus", () => {
    input.value = "";
    input.placeholder = t("habits.hotkey.recording");
  });
  input.addEventListener("blur", () => {
    input.value = hotkeys.formatDisplay(input.dataset.accel);
    input.placeholder = t("habits.hotkey.placeholder");
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || event.key === "Tab") return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === "Escape") { input.blur(); return; }
    if (["Backspace", "Delete"].includes(event.key)) { change(""); return; }
    const accel = hotkeys.fromKeyboardEvent(event);
    if (accel) { change(accel); input.blur(); }
  });
  $(clear).addEventListener("click", () => change(""));
}
async function chooseScreenRules(manual) {
  if (!saved.screenRulesPending) return;
  const inputs = ["acceptScreenRules", "keepManualScreen", "autonomyEnabled", "visionEnabled"].map($);
  inputs.forEach(input => { input.disabled = true; });
  await update("screenRulesVersion", { screenRulesVersion: 1, ...(manual ? { autonomyEnabled: false } : {}) },
    manual ? t("habits.screen_rules.manual_saved") : t("habits.screen_rules.new_saved"));
  inputs.forEach(input => { input.disabled = false; });
}
$("acceptScreenRules").addEventListener("click", () => chooseScreenRules(false));
$("keepManualScreen").addEventListener("click", () => chooseScreenRules(true));
let companionStatusRequest;
async function refreshCompanionStatus() {
  const request = Symbol();
  companionStatusRequest = request;
  const button = $("companion-status-refresh"), node = $("companion-effective");
  button.disabled = true;
  node.textContent = t("habits.companion.loading");
  try {
    const status = await api.getCompanionStatus();
    if (request !== companionStatusRequest) return;
    const lines = [status.autonomy, status.screen, t("habits.companion.visual_model", { model: status.visualModel }), status.note];
    node.textContent = [...new Set(lines)].join("\n");
  } catch (_) {
    if (request === companionStatusRequest) node.textContent = t("habits.companion.read_failed");
  } finally {
    if (request === companionStatusRequest) button.disabled = false;
  }
}
$("companion-status-refresh").addEventListener("click", refreshCompanionStatus);
api.onPetScaleGeometryChanged?.(scaleHint);
onLocaleChanged(() => {
  if (saved.settingsRevision >= 0) render(saved, scaleGeometry);
  if (companionStatusRequest) void refreshCompanionStatus();
});
load(settings => {
  render(settings);
  if (companionStatusRequest) void refreshCompanionStatus();
});
