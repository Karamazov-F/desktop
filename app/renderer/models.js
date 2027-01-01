const { $, api, saved, save, load, showStatus, subpage, onBeforeFlush, onLocaleChanged, t } = window.PetSettings;
const { renderStatus: paintStatus, statusText: statusCopy, modelTestFallback: testFallback, modelUsageLabels: usageLabels } = window.PetUserErrors;
const providers = window.PetProviders;
const providerSelect = $("modelProvider");
const textModels = window.PetDropdown.createEditable($("deepseekModel"), "deepseekModel-label");
const visionModels = window.PetDropdown.createEditable($("visionModel"), "visionModel-label");
const keyPage = $("provider-key-page");
const apiProviders = providers.PROVIDERS.filter(({ id }) => providers.uiState(id).auth !== "oauth");
const protocolNames = { "chat-completions": "Chat Completions", responses: "Responses", messages: "Messages", interactions: "Interactions" };
const moreFields = {
  modelProtocol: "protocol", customBaseUrl: "baseUrl", modelToolCapability: "tools",
  modelWorkspaceId: "workspaceId", modelOrganization: "organization", modelProject: "project", modelAppId: "appId",
};
const optionalKeys = { modelWorkspaceId: "workspaceId", modelOrganization: "organization", modelProject: "project", modelAppId: "appId" };
const fields = { deepseekModel: "model", visionModel: "visionModel", modelRegion: "region", ...moreFields };
let selected = "";
const drafts = new Map();
const testResults = new Map();
let writing = false;
let testing = false;
let testGeneration = 0;

function options(node, list, value) {
  const signature = JSON.stringify(list.map(item => item.id));
  if (node.dataset.options !== signature) {
    node.replaceChildren(...list.map(item => new Option(item.label, item.id)));
    node.dataset.options = signature;
  }
  node.value = value || "";
}
function repaintOptions(node, list) {
  const labels = new Map(list.map(item => [item.id, item.label]));
  for (const option of node.options || node.children) {
    const text = labels.get(option.value);
    if (text !== undefined && option.textContent !== text) option.textContent = text;
  }
}
options(providerSelect, apiProviders.map(({ id, label }) => ({ id, label })));
const audio = window.PetAudioSettings.mount({ document, navigator, window, save });
subpage("connection", "connection-open");
function profile() { return saved.modelConnections?.[selected] || {}; }
function draft() { return drafts.get(selected) || {}; }
function dirty() { return Object.keys(draft()).length > 0; }
function changedSlot() {
  const current = profile();
  const ui = providers.uiState(selected);
  const priorRegion = current.region || ui.regions[0]?.id || "";
  const region = draft().modelRegion ?? priorRegion;
  return region !== priorRegion || (selected === "qwen" && ui.regions.find(item => item.id === region)?.needsWorkspace &&
    String(draft().modelWorkspaceId ?? current.workspaceId ?? "").trim().toLowerCase() !== String(current.workspaceId || "").trim().toLowerCase());
}
function changedCustomOrigin() {
  if (selected !== "custom" || !Object.hasOwn(draft(), "customBaseUrl")) return false;
  return providers.customOrigin(draft().customBaseUrl) !== providers.customOrigin(profile().baseUrl);
}
function customIdentity(patch) {
  const current = profile();
  return providers.customToolIdentity({
    model: patch.deepseekModel ?? current.model,
    protocol: patch.modelProtocol ?? current.protocol,
    baseUrl: patch.customBaseUrl ?? current.baseUrl,
  });
}
function value(key) {
  if (Object.hasOwn(draft(), key)) return draft()[key] ?? "";
  const current = profile();
  if (key === "modelToolCapability" && customIdentity(draft()) !== customIdentity({})) return "";
  if (["deepseekModel", "visionModel"].includes(key) && changedSlot()) return "";
  if ((key === "deepseekModel" && current.textUsesDefault) || (key === "visionModel" && current.visionUsesDefault)) return "";
  return current[fields[key]] || "";
}
function connectionTone(message, explicitTone) {
  if (explicitTone) return explicitTone;
  if (!message) return "";
  if (typeof message?.key === "string") {
    const k = message.key;
    if (["models.status.saved", "models.status.activated", "models.test.success"].includes(k)) return "ok";
    if (k === "models.status.dirty") return "warn";
    if (k.startsWith("errors.") || (k.startsWith("models.test.") && !["models.test.cancelled", "models.test.busy"].includes(k))) return "error";
    return "neutral";
  }
  return "error";
}
function showConnectionStatus(message, explicitTone) {
  const tone = connectionTone(message, explicitTone);
  for (const id of ["connection-status", "connection-details-status"]) {
    const node = $(id);
    if (node?.dataset) node.dataset.tone = tone;
    paintStatus(node, message);
  }
}
function note(key) {
  showConnectionStatus(key ? { key } : "");
}
function testNote(key, params) {
  showConnectionStatus({ key: key || "models.test.unknown", params, fallback: testFallback });
}
function row(key, visible) {
  const node = $(key);
  node.closest('[id$="-row"]').hidden = !visible;
  node.disabled = !visible;
  node.removeAttribute("title");
  node.removeAttribute("data-i18n-title");
}
function paintLabels() {
  if (!selected || !saved.modelConnections) return;
  const current = profile();
  const ui = providers.uiState(selected);
  const active = saved.modelConnections[saved.modelProvider] || {};
  const activeLabel = providers.providerById(saved.modelProvider).label;
  const activeRegion = providers.uiState(saved.modelProvider).regions.find(item => item.id === active.region)?.label;
  const tested = testResults.get(saved.modelProvider);
  const verified = tested?.revision === saved.settingsRevision ? statusCopy(tested.ok ? 'models.status.verified' : 'models.status.test_failed') : statusCopy('models.status.untested');
  const hasActiveKey = Boolean(active.keyStatus && !["unreadable", "none"].includes(active.keyStatus));
  const activeKey = statusCopy(active.keyStatus === "unreadable" ? 'models.status.key_unreadable' : hasActiveKey ? 'models.status.key_saved' : 'models.status.key_missing');
  $("active-model").textContent = [activeLabel, activeRegion, active.model, activeKey, hasActiveKey ? verified : ""].filter(Boolean).join(" · ");
  const badge = $("active-connection-badge");
  if (badge) {
    let badgeTone = "ready", badgeKey = "workspace.model_ready", fallbackKey = "models.status.key_saved";
    if (!saved.deepseekEnabled) { badgeTone = "off"; badgeKey = "workspace.model_disabled"; fallbackKey = ""; }
    else if (saved.modelAvailability === "incomplete-connection") { badgeTone = "error"; badgeKey = "workspace.model_incomplete"; fallbackKey = ""; }
    else if (active.keyStatus === "unreadable") { badgeTone = "error"; badgeKey = "models.status.key_unreadable"; fallbackKey = "models.status.key_unreadable"; }
    else if (!hasActiveKey) { badgeTone = "warn"; badgeKey = "workspace.model_missing"; fallbackKey = "models.status.key_missing"; }
    else if (tested?.revision === saved.settingsRevision && !tested.ok) { badgeTone = "error"; badgeKey = "models.status.test_failed"; fallbackKey = "models.status.test_failed"; }
    else if (tested?.revision === saved.settingsRevision && tested.ok) { badgeTone = "ready"; badgeKey = "models.status.verified"; fallbackKey = "models.status.verified"; }
    badge.textContent = t(badgeKey) || (fallbackKey ? statusCopy(fallbackKey) : "");
    if (badge.dataset) badge.dataset.tone = badgeTone;
    badge.hidden = !badge.textContent;
  }
  repaintOptions(providerSelect, apiProviders.map(({ id, label: provider }) => ({
    id, label: Object.keys(drafts.get(id) || {}).length ? t("models.provider.dirty", { provider }) : provider,
  })));
  repaintOptions($("modelRegion"), ui.regions);
  $("deepseekModel").placeholder = ui.defaultText || t('models.text_placeholder');
  $("visionModel").placeholder = ui.defaultVision || t('models.vision_placeholder');
  const keyStatus = current.keyStatus;
  const keyHint = Object.hasOwn(draft(), "deepseekApiKey")
    ? draft().deepseekApiKey ? 'models.status.draft_key' : 'models.status.draft_clear'
    : changedSlot() ? 'models.status.draft_credential'
    : changedCustomOrigin() ? 'models.status.draft_custom_origin'
    : keyStatus === "unreadable" ? 'models.status.editor_key_unreadable'
    : !keyStatus || keyStatus === "none" ? (selected === "custom" && current.baseUrl
      ? 'models.status.custom_key_missing' : 'models.status.editor_key_missing')
    : 'models.status.editor_key_saved';
  paintStatus($("keyHint"), { key: keyHint });
  const endpoint = providers.resolveProviderConnection(selected, { protocol: value("modelProtocol") || ui.protocols[0], region: value("modelRegion") || ui.regions[0]?.id, workspaceId: value("modelWorkspaceId"), baseUrl: value("customBaseUrl") });
  paintStatus($("connection-endpoint"), endpoint.errorKey
    ? { key: endpoint.errorKey, fallback: () => providers.modelSetupText(endpoint.errorKey) }
    : endpoint.baseUrl || "");
}
function paint() {
  if (!selected || !saved.modelConnections) return;
  const current = profile();
  const ui = providers.uiState(selected);
  $("deepseekEnabled").checked = Boolean(saved.deepseekEnabled);
  providerSelect.value = selected;
  const selectedRegion = value("modelRegion") || ui.regions[0]?.id || "";
  const protocol = value("modelProtocol") || ui.protocols[0] || "";
  options($("modelRegion"), ui.regions, selectedRegion);
  const keyPageUrl = providers.providerKeyPage(selected, selectedRegion);
  keyPage.hidden = !keyPageUrl;
  if (keyPageUrl) keyPage.setAttribute("href", keyPageUrl);
  else keyPage.removeAttribute("href");
  options($("modelProtocol"), ui.protocols.map(id => ({ id, label: protocolNames[id] || id })), protocol);
  row("modelRegion", ui.regions.length > 0);
  row("modelProtocol", ui.protocols.length > 1);
  row("customBaseUrl", ui.showHost);
  row("modelToolCapability", selected === "custom");
  for (const [key, option] of Object.entries(optionalKeys)) row(key, ui.optionalFields.includes(option));
  for (const key of Object.keys(fields)) {
    const node = $(key);
    if (node.type === "checkbox") node.checked = value(key) === "no";
    else if (node.tagName !== "SELECT" && (document.activeElement !== node || !Object.hasOwn(draft(), key))) node.value = value(key);
  }
  textModels.setOptions(ui.textModels);
  visionModels.setOptions(ui.visionModels);
  const key = $("deepseekApiKey");
  if (document.activeElement !== key || !Object.hasOwn(draft(), "deepseekApiKey")) key.value = draft().deepseekApiKey || "";
  const keyStatus = current.keyStatus;
  $("clearApiKey").hidden = changedSlot() || changedCustomOrigin() || !keyStatus || keyStatus === "none";
  paintLabels();
  $("save-model").disabled = $("save-connection-details").disabled = writing || !dirty();
  $("discard-model").hidden = $("discard-connection-details").hidden = !dirty();
  $("discard-model").disabled = $("discard-connection-details").disabled = writing;
  $("activate-model").disabled = writing || testing || dirty() || selected === saved.modelProvider;
  $("test-model").disabled = writing || testing || dirty();
  $("cancel-test-model").hidden = !testing;
}
function cancelTest(message = "models.test.cancelled") {
  if (!testing) return;
  testGeneration++;
  testing = false;
  note(message);
  paint();
  return api.cancelModelConnectionTest().catch(() => {});
}
function change(key, incoming) {
  cancelTest("");
  const patch = { ...draft() };
  const original = profile();
  const baseline = key === "deepseekApiKey" || (key === "deepseekModel" && (original.textUsesDefault || changedSlot())) ||
    (key === "visionModel" && (original.visionUsesDefault || changedSlot())) ||
    (key === "modelToolCapability" && customIdentity(patch) !== customIdentity({})) ? "" : original[fields[key]] || "";
  if (incoming === baseline || key === "deepseekApiKey" && incoming === "") delete patch[key];
  else patch[key] = incoming;
  if (key === "modelRegion" || key === "modelWorkspaceId" && selected === "qwen") {
    for (const field of ["deepseekApiKey", "deepseekModel", "visionModel"]) delete patch[field];
  }
  if (selected === "custom" && key === "customBaseUrl" && patch.deepseekApiKey === null &&
      providers.customOrigin(incoming) !== providers.customOrigin(original.baseUrl)) {
    delete patch.deepseekApiKey;
  }
  if (selected === "custom" && customIdentity(patch) !== customIdentity(draft())) delete patch.modelToolCapability;
  drafts.set(selected, patch);
  note(dirty() ? "models.status.dirty" : "");
  paint();
}
function selectProvider(id) {
  cancelTest("");
  selected = id;
  note(dirty() ? "models.status.dirty" : "");
  paint();
}
providerSelect.addEventListener("change", () => selectProvider(providerSelect.value));
// An external setup link concerns the active connection. Keep the provider
// being browsed in drafts, including its masked key, before moving focus.
window.PetSettings.onBeforeLocate(field => {
  if (field !== "modelProvider" && field !== "deepseekApiKey" &&
      field !== "deepseekEnabled" && !Object.hasOwn(fields, field)) return;
  if (selected === saved.modelProvider || !apiProviders.some(item => item.id === saved.modelProvider)) return;
  document.activeElement?.blur?.();
  selectProvider(saved.modelProvider);
});
keyPage.addEventListener("click", async event => {
  event.preventDefault();
  if (keyPage.hidden) return;
  const providerId = selected;
  const regionId = $("modelRegion").value;
  try {
    await api.openProviderKeyPage(providerId, regionId);
  } catch {
    if (selected === providerId && $("modelRegion").value === regionId) note("workspace.action_failed");
  }
});
for (const key of [...Object.keys(fields), "deepseekApiKey"]) {
  const node = $(key);
  const checkbox = node.type === "checkbox";
  node.addEventListener(node.tagName === "SELECT" || checkbox ? "change" : "input", () => {
    change(key, checkbox ? (node.checked ? "no" : "") : node.value);
  });
}
$("clearApiKey").addEventListener("click", () => {
  if (window.confirm(statusCopy('models.status.confirm_remove_key'))) change("deepseekApiKey", null);
});
async function persistConnection(id, patch) {
  await save({ modelConnectionProvider: id, ...patch });
  if (drafts.get(id) === patch) drafts.delete(id);
}
async function saveSelected() {
  if (writing || !dirty()) return;
  const id = selected;
  writing = true;
  note("models.status.saving");
  paint();
  try {
    await persistConnection(id, draft());
    if (id === selected) note(dirty() ? "models.status.dirty" : "models.status.saved");
  } catch (error) { if (id === selected) showConnectionStatus(error); }
  finally { writing = false; paint(); }
}
$("save-model").addEventListener("click", saveSelected);
$("save-connection-details").addEventListener("click", saveSelected);
for (const id of ["discard-model", "discard-connection-details"]) {
  $(id).addEventListener("click", () => {
    drafts.delete(selected);
    note("models.status.discarded");
    paint();
  });
}
$("activate-model").addEventListener("click", async () => {
  if (writing || dirty()) return;
  const id = selected;
  writing = true;
  paint();
  try {
    await save({ modelProvider: id });
    if (id === selected) note("models.status.activated");
  } catch (error) { if (id === selected) showConnectionStatus(error); }
  finally { writing = false; paint(); }
});
$("deepseekEnabled").addEventListener("change", async () => {
  try { await save({ deepseekEnabled: $("deepseekEnabled").checked }); showStatus({ key: 'models.status.toggle_saved' }); }
  catch (error) { paint(); showStatus(error); }
});
$("test-model").addEventListener("click", async () => {
  if (testing || writing || dirty()) return;
  const generation = ++testGeneration;
  testing = true;
  note("models.status.testing");
  paint();
  try {
    const providerId = selected;
    const revision = saved.settingsRevision;
    const result = await api.testModelConnection(providerId);
    if (generation === testGeneration) {
      if (revision === saved.settingsRevision && !["cancelled", "stale", "busy"].includes(result.status)) {
        testResults.set(providerId, { revision, ok: result.ok });
      }
      if (!result.textKey && result.text) {
        showConnectionStatus(result.text, result.ok ? "ok" : "error");
      } else {
        testNote(result.textKey, result.params);
      }
    }
  } catch (_) { if (generation === testGeneration) testNote("models.status.test_unavailable"); }
  finally {
    if (generation === testGeneration) { testing = false; paint(); }
  }
});
$("cancel-test-model").addEventListener("click", () => cancelTest());
$("vision-permission").addEventListener("click", () => api.workspaceNavigate("habits", "visionEnabled").catch(showStatus));
$("voice-shortcut").addEventListener("click", () => api.workspaceNavigate("habits", "voiceHotkey").catch(showStatus));
api.onWorkspacePageHidden?.(() => { audio.stop(""); cancelTest(); });
onBeforeFlush(async () => {
  audio.stop("");
  await cancelTest();
  const unsaved = [...drafts].filter(([, patch]) => Object.keys(patch).length);
  if (unsaved.length) {
    showStatus({ key: 'models.status.close_unsaved' });
    throw new Error("UNSAVED_CONNECTION");
  }
});
let usageGeneration = 0;
let usageData;
let usageReady = false;
function paintUsage(data) {
  const totals = data.totals || {};
  $("usage-summary").textContent = statusCopy("models.usage.summary", {
    role: data.roleName || statusCopy("models.usage.role"), requests: totals.requests ?? 0,
    input: totals.inputTokens ?? 0, output: totals.outputTokens ?? 0, unknown: totals.unknownUsage ?? 0,
  });
  if (!usageReady) return;
  const groups = Object.entries(data.groups || {}).map(([key, count]) => statusCopy("models.usage.group_count", {
    label: statusCopy(Object.hasOwn(usageLabels, key) ? usageLabels[key] : usageLabels.other), count,
  }));
  const scope = data.scopeKey ? statusCopy(data.scopeKey) : data.scope;
  paintStatus($("usage-status"), [scope, groups.join(" · ")].filter(Boolean).join("\n"));
}
async function refreshUsage() {
  const generation = ++usageGeneration;
  const status = $("usage-status");
  usageReady = false;
  paintStatus(status, { key: "models.usage.loading" });
  try {
    const data = await api.getConversationDiagnostics();
    if (generation !== usageGeneration) return;
    usageData = data;
    usageReady = true;
    paintUsage(data);
  } catch (_) { if (generation === usageGeneration) paintStatus(status, { key: "models.usage.failed" }); }
}
onLocaleChanged(() => { paintLabels(); if (usageData) paintUsage(usageData); });
$("usage-refresh").addEventListener("click", refreshUsage);
api.onPackChanged?.(refreshUsage);
load(next => {
  if (!selected) selected = apiProviders.find(({ id }) => id === next.modelProvider)?.id || "deepseek";
  audio.sync(next.audioInputDeviceId || "");
  paint();
});
refreshUsage();
