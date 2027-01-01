"use strict";
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const memory = require("../lib/memory"), agent = require("../lib/agent");
const memoryDisplay = require("../lib/memory-display");
const migration = require("../lib/memory-migrate");
const { memoryDir } = require("../lib/paths");
const audit = require("../lib/request-audit");
const { state, userData, currentPack, loadSettings } = require("./state");
const { modelAvailability } = require("../lib/model-availability");
const { petHostOf } = require("./pet-host");
const factId = memoryDisplay.factId;
const { NEUTRAL_TINT } = require("../lib/character-tint");
const { t } = require("../lib/i18n");
const errorLog = require("../lib/error-log");
const { chatSourceStamp } = require("../lib/chat-sources");
const { expandForgetSources } = require("../lib/diary-forget-sources");
// Data on the memories page went out of date under a request (role, session, the
// memory or the diary changed). The page reloads by itself; nothing is shown, only logged.
const changed = reason => Object.assign(new Error("memories changed"), { name: "MemoryChanged", code: reason });
function quietlyChanged(error) {
  if (error?.name !== "MemoryChanged") throw error;
  errorLog.report("memories", error, { level: "warn", context: { reason: error.code } });
  return { ok: false, error: "changed" };
}
function packSummary(pack) {
  const url = pack?.states?.idle?.frames?.[0] || null;
  return { preview: { available: Boolean(url), url, kind: "frame" },
    capabilities: { desktop: Boolean(url), wallpaper: Boolean(pack?.wallpaper), actions: [...(pack?.actions || [])] } };
}
function owner(request) {
  const pack = currentPack();
  if (!request || typeof request !== "object" || Array.isArray(request) || !Number.isSafeInteger(request.version)) throw new Error(t("errors.memories.request_invalid"));
  if (!pack || request.roleId !== pack.id) throw changed("role");
  if (!agent.isSessionCurrent(pack.id, request.version)) throw changed("session");
  return pack;
}
// The page shows each memory in the role's voice, newest first; storage keeps
// its order and format. Sources and dates are not shown (memories page design).
let roleTints;
function roleTile(pack, url) {
  if (!url) return { url: null, color: NEUTRAL_TINT.tile };
  try {
    if (!roleTints) roleTints = require("./character-tint").createPreviewTints({ nativeImage: require("electron").nativeImage });
    roleTints.retain([pack.id]);
    return { url, color: roleTints.get(pack.id, pack.resourcePackId || pack.id, url).tile };
  } catch { return { url, color: NEUTRAL_TINT.tile }; }
}
function roleMemory(dir, roleId) {
  return migration.roleFiles({ memoryDir: memoryDir(dir), roleId });
}

function groupName(file) {
  if (/^\/memories\/profile\.md$/i.test(file)) return t("memories.group_profile");
  const imported = /^\/memories\/imported-(\d+)\.md$/i.exec(file);
  return imported ? t("memories.group_early", { number: Number(imported[1]) })
    : file.replace(/^\/memories\//, "").replace(/\.(md|txt)$/i, "");
}

function recentHistory(role) {
  if (!role) return [];
  try {
    return [...role.store.historyEntries({ strict: false })].map(({ record }) => record)
      .sort((a, b) => b.seq - a.seq).slice(0, 20).map(({ seq, at, path, command }) =>
        ({ id: seq, at, name: groupName(path), command }));
  } catch (error) {
    errorLog.report("memories", error, { level: "warn", context: { reason: "history" } });
    return [];
  }
}

function getMemories() {
  const pack = currentPack();
  const model = modelAvailability(loadSettings());
  if (!pack) return { roleId: null, roleName: "", version: 0, model, tile: null, facts: [], latestDiaryId: null };
  const mem = memory.loadMemory(userData(), pack.id);
  const display = memoryDisplay.readEntries(userData(), pack.id);
  const items = new Map((mem.facts || []).map(text => {
    const id = factId(text);
    return [id, { id, text, voiced: Boolean(display[id]),
      displayText: memoryDisplay.displayText(display, text), edit: memoryDisplay.editForm(text) }];
  }));
  const facts = [...items.values()].reverse();
  const assigned = new Set();
  const groups = mem.memoryFiles?.flatMap(file => {
    const rows = [...file.facts].reverse().flatMap(text => {
      const id = factId(text);
      if (assigned.has(id) || !items.has(id)) return [];
      assigned.add(id);
      return [items.get(id)];
    });
    return rows.length ? [{ name: groupName(file.path), facts: rows }] : [];
  }) || [];
  const role = mem.memoryFiles ? roleMemory(userData(), pack.id) : null;
  const missing = (role?.manifest.legacyMissingIds || []).flatMap(id => items.has(id) ? [items.get(id)] : []);
  const diaries = require("./diary").getRuntime(userData()).storeFor(pack.id).listDirectory();
  return { roleId: pack.id, roleName: pack.name, version: agent.sessionVersion(pack.id), model,
    tile: roleTile(pack, packSummary(pack).preview.url),
    facts, groups, missing, history: recentHistory(role),
    latestDiaryId: diaries.at(-1)?.entry_id || null };
}
async function backfillMemoryDisplay(request) {
  let pack;
  try { pack = owner(request); } catch (error) { quietlyChanged(error); return { status: "stale" }; }
  const dir = userData(), settings = loadSettings();
  const facts = memory.loadMemory(dir, pack.id).facts;
  const isCurrent = () => { try { owner(request); return !state.updatePreparing; } catch { return false; } };
  return memoryDisplay.backfill({ dir, pack, settings, facts, isCurrent,
    memoryStamp: () => require("../lib/durable-json").fileStamp(memory.packMemoryPath(dir, pack.id)),
    complete: require("../lib/deepseek").chatCompletions,
    messages: batch => {
      const { prepareModelPack, cardTextContext } = require("../lib/prompt-assembly");
      const projected = prepareModelPack(pack), context = cardTextContext(projected, settings);
      const data = projected.card?.data || { system_prompt: projected.persona?.systemPrompt, description: projected.persona?.summary };
      const role = { name: context.name };
      for (const key of ["system_prompt", "description", "personality", "scenario", "mes_example", "post_history_instructions"]) {
        if (data[key]) role[key] = context.replace(data[key]);
      }
      return [{ role: "system", content: require("../lib/prompt-config").loadText("memory-display.md") },
        { role: "system", content: JSON.stringify({ role }) }, { role: "user", content: JSON.stringify(batch) }];
    } });
}
const fillFact = () => t("memories.error_fact_length", { max: memoryDisplay.MAX_FACT });
function correctMemory(request, nativeParent) {
  return applyCorrection(request, nativeParent).catch(quietlyChanged);
}
async function applyCorrection(request, nativeParent) {
  const pack = owner(request);
  if (typeof request.id !== "string" || !/^[a-f0-9]{64}$/.test(request.id) ||
      typeof request.text !== "string" || !request.text.trim() || request.text.trim().length > memoryDisplay.MAX_FACT) throw new Error(fillFact());
  const mem = memory.loadMemory(userData(), pack.id);
  const index = mem.facts.findIndex(text => factId(text) === request.id);
  if (index < 0) throw changed("fact");
  // The page edits the short form it shows (editForm); storage keeps its own format.
  const text = memoryDisplay.storedText(mem.facts[index], request.text);
  if (text.length > memoryDisplay.MAX_FACT) throw new Error(fillFact());
  if (mem.facts[index] === text) return { ok: true };
  // Neutral system voice (AGENTS.md 55); both sides shown as the page shows them.
  const shown = value => memoryDisplay.fallbackText(value) || value;
  const answer = await require("electron").dialog.showMessageBox(nativeParent, { type: "question", title: t("memories.confirm_title"),
    message: t("memories.confirm_message"),
    detail: [t("memories.confirm_old", { text: shown(mem.facts[index]) }), t("memories.confirm_new", { text: shown(text) }), "",
      t("memories.confirm_detail")].join("\n"),
    buttons: [t("memories.cancel"), t("memories.confirm_ok")], defaultId: 0, cancelId: 0, noLink: true });
  if (answer.response !== 1) return { ok: false, error: "cancelled" };
  owner(request);
  const live = memory.loadMemory(userData(), pack.id);
  if (JSON.stringify(live) !== JSON.stringify(mem)) throw changed("memory");
  const correction = randomUUID();
  const source = { source_ref: "correction:" + correction, turn_id: correction,
    event_date: require("../lib/clock-service").createClockService().now().localDate };
  memory.saveCorrectedFact(userData(), pack.id, live, request.id, text, {
    source, participate: tx => stageDiaryMemoryChange(tx, userData(), pack.id),
  });
  publishMemoryChange(pack.id, "memory-corrected");
  return { ok: true };
}

function stageDiaryMemoryChange(tx, dir, roleId, refs = []) {
  const diary = require("./diary");
  const { body, state: diaryState, indexDb, indexJson } = require("../lib/diary-store").pathsFor(dir, roleId);
  tx.guard([body, diaryState, indexDb, indexDb + "-wal", indexDb + "-shm", indexJson], () => {
    if (refs.length && diary.revokeSourcesForPack(dir, roleId, refs)?.ok !== true) {
      throw Object.assign(new Error("memory source revoke unconfirmed"), { code: "MEMORY_SOURCE_REVOKE_UNCONFIRMED" });
    }
    diary.bumpWriterMemoryRev(dir, roleId);
  });
}

function publishMemoryChange(roleId, reason) {
  agent.clearSession(roleId, userData(), { preserveCheckpoint: true });
  require("./ipc").invalidateChat(reason);
  require("./autonomy").notifyMemoryChanged(roleId);
  const draft = { roleId, version: agent.sessionVersion(roleId) };
  for (const win of [state.chatWindow, state.composeWindow, state.wallpaperInputWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send("chat-session-renewed", draft);
  }
}

function selectedFacts(mem, ids) {
  const byId = new Map(mem.facts.map(value => [factId(value), value]));
  const values = ids.map(id => byId.get(id));
  if (values.some(value => value === undefined)) throw changed("fact");
  return values;
}

const DELETE_PREVIEW_ROWS = 6, DELETE_PREVIEW_LENGTH = 100;

function removalDetail(values) {
  const shown = value => memoryDisplay.fallbackText(value) || value;
  const rows = values.slice(0, DELETE_PREVIEW_ROWS).map(value => {
    const text = shown(value).replace(/\s+/g, " ");
    const characters = Array.from(text);
    return characters.length > DELETE_PREVIEW_LENGTH ? characters.slice(0, DELETE_PREVIEW_LENGTH).join("") + "…" : text;
  });
  if (values.length > rows.length) rows.push(t("memories.remove_preview_more", { count: values.length - rows.length }));
  return [...rows, "", t("memories.remove_detail")].join("\n");
}

async function removeMemory(request, nativeParent, missing = false) {
  const pack = owner(request);
  const dir = userData();
  const mem = memory.loadMemory(dir, pack.id);
  const role = missing ? roleMemory(dir, pack.id) : null;
  const ids = missing ? [...(role?.manifest.legacyMissingIds || [])]
    : [request.id];
  if (!ids.length || ids.some(id => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) throw changed("fact");
  if (missing && (!Array.isArray(request.ids) || request.ids.some(id => !ids.includes(id)))) throw changed("memory");
  const presentIds = new Set(mem.facts.map(factId));
  const selected = missing ? ids.filter(id => presentIds.has(id)) : ids;
  if (!selected.length || (missing && JSON.stringify(selected) !== JSON.stringify(request.ids))) throw changed("memory");
  const values = selectedFacts(mem, selected);
  const plan = memory.planForgetFacts(dir, pack.id, values);
  const answer = await require("electron").dialog.showMessageBox(nativeParent, { type: "question",
    title: t("memories.remove_title"), message: t(missing ? "memories.remove_old_title" : "memories.remove_question"),
    detail: removalDetail(values),
    buttons: [t("memories.cancel"), t("memories.remove")], defaultId: 0, cancelId: 0, noLink: true });
  owner(request);
  if (answer.response !== 1) return { ok: false, error: "cancelled" };
  const sources = plan.sourceRefs.length ? await expandForgetSources(dir, pack.id, plan.sourceRefs) : null;
  owner(request);
  const live = memory.loadMemory(dir, pack.id);
  if (JSON.stringify(live) !== JSON.stringify(mem)) throw changed("memory");
  if (missing && JSON.stringify(roleMemory(dir, pack.id)?.manifest.legacyMissingIds) !== JSON.stringify(ids)) throw changed("memory");
  if (sources && chatSourceStamp(dir, pack.id) !== sources.sourceStamp) throw changed("chat-sources");
  memory.commitForgetFacts(dir, pack.id, values, {
    expectedPlan: plan, clearActiveContexts: true,
    participate: tx => stageDiaryMemoryChange(tx, dir, pack.id, sources?.sourceRefs),
  });
  publishMemoryChange(pack.id, "memory-removed");
  return { ok: true };
}

function keepOldMemories(request) {
  const pack = owner(request);
  const dir = userData();
  memory.loadMemory(dir, pack.id);
  if (!memory.acknowledgeMissingFacts(dir, pack.id, request.ids)) throw changed("memory");
  return { ok: true };
}

function undoMemory(request) {
  const pack = owner(request);
  const dir = userData();
  try { memory.loadMemory(dir, pack.id); }
  catch (cause) {
    if (cause.code === "PENDING_LEGACY_SYNC") throw new Error("memory undo unconfirmed", { cause });
    throw cause;
  }
  const role = roleMemory(dir, pack.id);
  if (!Number.isSafeInteger(request.id) || !recentHistory(role).some(row => row.id === request.id)) throw changed("history");
  const result = memory.undoMemoryChange(dir, pack.id, request.id, {
    participate: tx => stageDiaryMemoryChange(tx, dir, pack.id),
  });
  if (!result.ok) {
    if (result.code === "UNDO_CONFLICT") return { ok: false, error: "conflict" };
    if (result.code === "HISTORY_NOT_FOUND") throw changed("history");
    throw new Error("memory undo unconfirmed");
  }
  publishMemoryChange(pack.id, "memory-undo");
  return { ok: true };
}

function effectiveStatus() {
  const settings = loadSettings();
  const observation = require("./wallpaper").getActive()?.snapshot();
  const fullscreen = state.hiddenByFullscreen === true || observation?.fullscreen === true;
  const host = petHostOf(state), petVisible = Boolean(!settings.hidden && host && host.isVisible());
  const wallpaperVisible = require("./wallpaper").getActive()?.presentation()?.endpoint === "wallpaper";
  const reasonKey = {
    disabled: "habits.companion.model_disabled",
    "unreadable-key": "workspace.model_unreadable",
    "missing-key": "workspace.model_missing",
    "incomplete-connection": "workspace.model_incomplete",
  }[modelAvailability(settings)];
  const modelReason = reasonKey ? t(reasonKey) : "";
  const reason = fullscreen ? t("habits.companion.fullscreen") : !petVisible && !wallpaperVisible ? t("habits.companion.no_surface") : "";
  const actual = require("./autonomy").getActiveController?.()?.getStatus();
  const notification = actual?.notification;
  const blockers = { busy: t("habits.companion.busy"), lock: t("habits.companion.lock"), fullscreen: t("habits.companion.fullscreen"), "quiet-blocked": t("habits.companion.quiet_blocked"),
    quiet: t("habits.companion.idle_wait"), budget: t("habits.companion.budget"), "lease-held": t("habits.companion.lease_held"), "in-flight": t("habits.companion.in_flight"),
    "display-retry-wait": t("habits.companion.retry_display"), "model-retry-wait": t("habits.companion.retry_model") };
  const actualReason = !actual?.started ? t("habits.companion.not_started") : notification?.queried === false ? t("habits.companion.focus_query")
    : notification?.ok === false ? t("habits.companion.focus_unknown")
      : blockers[actual?.scheduler?.modelBlockReason] || "";
  const busy = [state.chatWindow, state.settingsWindow, state.charactersWindow, state.memoriesWindow, state.habitsWindow, state.modelsWindow].some(win => win && !win.isDestroyed() && win.isFocused?.());
  return {
    at: new Date().toISOString(),
    autonomy: !settings.autonomyEnabled ? t("habits.companion.autonomy_off") : modelReason || reason || actualReason || (busy ? t("habits.companion.main_busy") : t("habits.companion.autonomy_on")),
    screen: !settings.visionEnabled ? t("habits.companion.screen_off") : modelReason || (fullscreen ? t("habits.companion.screen_fullscreen") : "") ||
      (settings.screenRulesPending ? t("habits.companion.screen_pending") : settings.autonomyEnabled ? actualReason || t("habits.companion.screen_idle") : t("habits.companion.screen_manual")),
    visualModel: settings.visionModel || settings.deepseekModel || t("habits.companion.vision_unset"),
    note: t("habits.companion.provider_note"),
  };
}
function register({ ipcMain, workspaceOnly }) {
  audit.configure(path.join(userData(), "diagnostics", "usage"));
  const only = (event, extraPage) => {
    workspaceOnly(event);
    const page = require("./workspace").pageForContents(event.sender);
    if (!["chat", "settings", "memories"].includes(page?.key) && (!extraPage || page?.key !== extraPage)) throw new Error(t("companion.error_wrong_page"));
  };
  ipcMain.handle("conversation-diagnostics", event => {
    only(event, "models");
    const pack = currentPack();
    const roleName = pack?.persona?.displayName || pack?.name;
    if (require("./workspace").pageForContents(event.sender)?.key === "models") {
      const rows = audit.usageRows(pack?.id);
      const groups = Object.create(null);
      for (const row of rows) {
        const source = ["chat", "autonomy", "diary", "context", "context-warm", "vision", "chatter"].includes(row.source) ? row.source : "other";
        groups[source] = (groups[source] || 0) + 1;
      }
      const scopeKey = "models.usage.scope";
      return { roleName, groups, scope: t(scopeKey), scopeKey,
        totals: { requests: rows.length, inputTokens: rows.reduce((sum, row) => sum + (row.inputTokens || 0), 0),
          outputTokens: rows.reduce((sum, row) => sum + (row.outputTokens || 0), 0),
          unknownUsage: rows.filter(row => row.inputTokens === null || row.outputTokens === null).length } };
    }
    return { roleId: pack?.id, roleName, ...audit.snapshot(pack?.id, pack ? agent.sessionVersion(pack.id) : 0) };
  });
  ipcMain.handle("companion-status", event => { only(event, "habits"); return effectiveStatus(); });
  ipcMain.handle("get-memories", event => { only(event); return getMemories(); });
  ipcMain.handle("backfill-memory-display", (event, request) => { only(event); return backfillMemoryDisplay(request); });
  ipcMain.handle("correct-memory", (event, request) => { only(event); return correctMemory(request, require("./workspace").nativeWindowFor(event.sender)); });
  ipcMain.handle("remove-memory", (event, request) => {
    only(event);
    return removeMemory(request, require("./workspace").nativeWindowFor(event.sender)).catch(quietlyChanged);
  });
  ipcMain.handle("resolve-old-memories", (event, request) => {
    only(event);
    return Promise.resolve().then(() => request?.remove === true
      ? removeMemory(request, require("./workspace").nativeWindowFor(event.sender), true) : keepOldMemories(request)).catch(quietlyChanged);
  });
  ipcMain.handle("undo-memory", (event, request) => {
    only(event);
    try { return undoMemory(request); } catch (error) { return quietlyChanged(error); }
  });
  ipcMain.handle("open-memory-diary", (event, request) => {
    only(event);
    try { return openDiary(event, request); } catch (error) { return quietlyChanged(error); }
  });
  function openDiary(event, request) {
    const pack = owner(request);
    if (typeof request.id !== "string" || request.id.length > 256) throw new Error(t("memories.error_diary_id"));
    const rt = require("./diary").getRuntime(userData());
    if (!rt.storeFor(pack.id).listDirectory().some(entry => entry.entry_id === request.id)) throw changed("diary");
    return require("./diary").openDiaryFromTool({ roleId: pack.id, entry_id: request.id,
      canOpen: () => {
        try { owner(request); return !event.sender.isDestroyed(); } catch (_) { return false; }
      } });
  }
}
module.exports = { effectiveStatus, register, packSummary, getMemories, correctMemory, factId, backfillMemoryDisplay };
