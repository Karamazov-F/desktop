const { t, label, bindDom } = window.PetI18n;
const logEl = document.getElementById("log");
const inputEl = document.getElementById("input");
const sendBtn = document.getElementById("send");
const micBtn = document.getElementById("mic");
const whoEl = document.getElementById("who");
const whoBadgeEl = document.getElementById("who-badge");
const whoStatusEl = document.getElementById("who-status");
const hintEl = document.getElementById("hint");

let voiceHotkey = "Ctrl+Shift+Space";
let chatName;
let chatAvatarUrl = null;
let oldestCursor = null;
let hasOlder = false;
let loadingOlder = false;
let olderFailed = false;
let pageToken = 0;
let voiceDraftOwner = null;
let lastVoiceDraftSession = null;
let voiceSession = null;
let draftOwner = null;
const roleDrafts = new Map();
let restoreRoleDraft = false;
function stashRoleDraft() {
  if (draftOwner && !voiceDraftOwner) roleDrafts.set(draftOwner.roleId, { version: draftOwner.version, text: inputEl.value });
  else if (draftOwner) roleDrafts.delete(draftOwner.roleId);
}
function acceptDraftOwner(owner) {
  draftOwner = owner;
  if (restoreRoleDraft) {
    const saved = owner && roleDrafts.get(owner.roleId);
    setInput(saved?.version === owner?.version ? saved.text : "");
    restoreRoleDraft = false;
  }
}
let requestSerial = 0;
let sending = false;
let lastFailed = null;
let composing = false;
const replyExtrasViews = new Set();
function invalidateChoices(value) { for (const view of replyExtrasViews) view.invalidate(value); }
window.petApi.onReplyChoicesInvalidated?.(invalidateChoices);
window.petApi.onLlmFailure?.(value => { if (value?.text) addRow("meta", value.text); });
const stopBtn = document.getElementById("stop");
const retryBtn = document.getElementById("retry");
const latestBtn = document.getElementById("jump-latest");
const chatStateEl = document.getElementById("chat-state");
function atLatest() { return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80; }
function scrollLatest(force = false) { if (force || atLatest()) logEl.scrollTop = logEl.scrollHeight; else if (latestBtn) latestBtn.hidden = false; }
function stateText(text) {
  if (!chatStateEl) return;
  chatStateEl.removeAttribute?.("data-i18n");
  chatStateEl.textContent = text ?? "";
}
function stateLabel(key) { label(chatStateEl, key); }
const helpStatusEl = document.getElementById("help-directory-status");
document.getElementById("open-help-directory")?.addEventListener("click", async () => {
  try {
    await window.petApi.openHelpDirectory();
    helpStatusEl.removeAttribute("data-i18n");
    helpStatusEl.textContent = "";
  } catch {
    label(helpStatusEl, "support.open_failed");
  }
});
function setSending(on) { sending = on; sendBtn.disabled = on; if (stopBtn) stopBtn.hidden = !on; }
// The text box grows with its lines up to its CSS max-height, so text and buttons stay on one centre line.
let editingDraft = false;
function updateDraftBusy(active = document.activeElement === inputEl && Boolean(inputEl.value)) {
  if (editingDraft === active) return;
  editingDraft = active;
  window.petApi.autonomySetBusy?.("chat-draft", active);
}
function fitInput() {
  updateDraftBusy();
  if (!inputEl.style || typeof inputEl.scrollHeight !== "number") return;
  inputEl.style.height = "auto";
  inputEl.style.height = `${inputEl.scrollHeight}px`;
}
function setInput(value) { inputEl.value = value; fitInput(); }
function updateWhoBadge(name, avatarUrl = chatAvatarUrl) {
  if (!whoBadgeEl) return;
  chatAvatarUrl = avatarUrl || null;
  const labelText = String(name || t("menu.default_name")).trim();
  const initial = Array.from(labelText)[0] || "";
  const applyFallback = () => {
    whoBadgeEl.classList?.toggle?.("has-avatar", false);
    whoBadgeEl.textContent = initial;
  };
  if (chatAvatarUrl && typeof document.createElement === "function" && typeof whoBadgeEl.replaceChildren === "function") {
    const img = document.createElement("img");
    img.className = "chat-peer-avatar";
    img.alt = "";
    img.decoding = "async";
    img.addEventListener?.("error", applyFallback, { once: true });
    img.src = chatAvatarUrl;
    whoBadgeEl.classList?.toggle?.("has-avatar", true);
    whoBadgeEl.replaceChildren(img);
    return;
  }
  applyFallback();
}

function asText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    if (typeof v.text === "string") return v.text;
    if (typeof v.message === "string") return v.message;
  }
  return String(v);
}

function shownCharacterText(text) {
  const raw = asText(text);
  return window.PetControlTags
    ? window.PetControlTags.textForChatRow("bot", raw)
    : raw;
}

function named(name, params = {}) {
  return () => ({ ...params, name: name || t("menu.default_name") });
}
const messageKey = Symbol("chat label");
const localizedMessage = (key, params) => ({ [messageKey]: key, params });
// A user or role message: the body as plain text, the speaker for screen readers only
// (alignment shows it on screen), and a quiet note when the role's line never reached the desktop.
const lineKey = Symbol("chat line");
const chatLine = (body, name = null, unseen = false) => ({ [lineKey]: true, body: asText(body), name, unseen });
function writeLine(node, cls, line) {
  const who = document.createElement("span"); who.className = "row-who";
  if (cls === "user") label(who, "chat.history.user_speaker");
  else label(who, "chat.history.character_speaker", named(line.name));
  const body = document.createElement("span"); body.className = "row-text"; body.textContent = line.body;
  node.appendChild(who); node.appendChild(body);
  if (line.unseen) {
    const note = document.createElement("span"); note.className = "row-note";
    label(note, "chat.history.unseen_note"); node.appendChild(note);
  }
}
function writeRow(node, cls, text) {
  if (text?.[lineKey]) writeLine(node, cls, text);
  else if (text?.[messageKey]) label(node, text[messageKey], text.params);
  else node.textContent = asText(text);
}
function addRow(cls, text) {
  const p = document.createElement("p");
  p.className = `row ${cls}`;
  writeRow(p, cls, text);
  const pinned = atLatest();
  logEl.appendChild(p);
  if (pinned) logEl.scrollTop = logEl.scrollHeight;
  else if (latestBtn) latestBtn.hidden = false;
  return p;
}

let latestExpression = null;
function insertExpression(id, anchor = null) {
  const view = window.PetExpressionView?.chatSprite(id);
  if (!view) return null;
  logEl.insertBefore(view.row, anchor);
  if (!anchor) {
    latestExpression?.activate(false);
    latestExpression = view;
  }
  view.activate(!anchor);
  return view.row;
}

function addReply(reply) {
  if (reply?.error) return reply.fallbackTipShown ? null : addRow("meta", reply.error);
  if (reply?.expressionId && !reply.text && !reply.dailyReading) {
    const pinned = atLatest();
    const row = insertExpression(reply.expressionId);
    if (pinned) scrollLatest(true);
    return row;
  }
  const pinned = atLatest();
  const name = reply?.displayName || chatName;
  const body = shownCharacterText(reply?.text) || (reply?.dailyReading ? "" : "…");
  const system = reply?.source === "llm-error";
  const row = addRow(system ? "meta" : "bot", system ? body : chatLine(body, name));
  const exprRow = reply?.expressionId ? insertExpression(reply.expressionId) : null;
  if (exprRow && (reply?.choices || reply?.tarotCard)) {
    const extrasRow = document.createElement("div");
    extrasRow.className = "row bot reply-extras-row";
    logEl.appendChild(extrasRow);
    appendReplyExtras(extrasRow, reply);
  } else {
    appendReplyExtras(row, reply);
  }
  if (pinned) logEl.scrollTop = logEl.scrollHeight;
  return row;
}
function appendReplyExtras(row, reply, historical = false) {
  if (window.PetReplyExtras && (reply?.choices || reply?.tarotCard)) {
    const host = document.createElement("div"); host.className = "reply-extras"; row.appendChild(host);
    const view = window.PetReplyExtras.create({ container: host,
      answerLocalChoice: window.petApi.answerChoice,
      onLocalNotice: key => addRow("meta", localizedMessage(key)),
      onNeedsModel: () => window.PetModelEntry?.refresh(),
      onAnswer: (option, choices) => send(option.text, { groupId: choices.id, optionId: option.id,
        owner: { roleId: choices.roleId, version: choices.version } }).catch(console.error),
      onDismiss: () => { view.invalidate(); host.hidden = true; },
    });
    if (reply.choices && !historical) { invalidateChoices(); replyExtrasViews.clear(); replyExtrasViews.add(view); }
    view.show(reply, { historical });
  }
}

function historyLine(message, name) {
  const body = window.PetControlTags
    ? window.PetControlTags.textForChatRow(message.role, asText(message.text))
    : asText(message.text);
  if (message.role === "user") return { cls: "user", text: chatLine(body) };
  if (message.role === "bot") return { cls: "bot", text: chatLine(body, name, ["autonomy", "chat", "chatter"].includes(message.source) && message.display_status !== "DISPLAYED") };
  return { cls: message.role === "meta" ? "meta" : "bot", text: body };
}

const scriptIds = new Set();
let loadingScriptRows = null;
const playback = Symbol("script playback");
function insertScriptRow(message, anchor = null) {
  const { role, message_id: id, turn_id: group, text } = message;
  if (!["script", "script-action"].includes(role) || typeof text !== "string" || !text.trim() || (id && scriptIds.has(id))) return;
  if (id) scriptIds.add(id);
  const row = document.createElement("p");
  row[playback] = group;
  if (role === "script") {
    row.className = "row script-line";
    writeLine(row, "bot", chatLine(text, chatName));
  } else {
    row.className = "row script-action";
    row.textContent = text;
  }
  logEl.insertBefore(row, anchor);
  if (group && row.previousElementSibling?.[playback] === group) row.classList.add("same-playback");
  return true;
}

function receiveScriptRow(payload) {
  if (loadingScriptRows) {
    loadingScriptRows.push(payload);
    return;
  }
  if (!draftOwner || payload.roleId !== draftOwner.roleId || payload.version !== draftOwner.version) return;
  const pinned = atLatest();
  if (!insertScriptRow(payload.scriptRow)) return;
  if (pinned) scrollLatest(true);
  else if (latestBtn) latestBtn.hidden = false;
}

// The empty-chat line may show only once the history has loaded and holds nothing: not while it
// loads, not after it failed. The sheet's CSS also hides it as soon as the log has a row.
function markHistoryLoaded(loaded) {
  document.getElementById("wrap")?.classList?.toggle("history-loaded", loaded);
}

function paintHistory(messages, name, prepend) {
  const anchor = prepend ? logEl.firstChild : null;
  const prevHeight = logEl.scrollHeight;
  const prevTop = logEl.scrollTop;
  for (const message of messages) {
    if (message.role === "script" || message.role === "script-action") { insertScriptRow(message, anchor); continue; }
    if (message.role === "expression") { insertExpression(message.expressionId, anchor); continue; }
    const reply = message.role === "bot" && message.tarotCard
      ? window.PetReplyExtras?.fromRecord(asText(message.text), message.tarotCard, message.dailyFormat, message) : null;
    if (reply?.dailyReading) {
      const text = shownCharacterText(reply.dailyReading.text);
      reply.dailyReading = text.trim() ? { ...reply.dailyReading, text } : undefined;
    }
    const line = historyLine(reply ? { ...message, text: reply.text } : message, name);
    const p = document.createElement("p");
    p.className = `row ${line.cls}`;
    writeRow(p, line.cls, line.text);
    if (reply) appendReplyExtras(p, reply, true);
    if (prepend) logEl.insertBefore(p, anchor);
    else {
      logEl.appendChild(p);
    }
  }
  // Only the last row prepended can continue a group across the page boundary.
  if (anchor?.[playback]) anchor.classList.toggle("same-playback", anchor.previousElementSibling?.[playback] === anchor[playback]);
  if (prepend) logEl.scrollTop = prevTop + (logEl.scrollHeight - prevHeight);
  else logEl.scrollTop = logEl.scrollHeight;
}

function clearOlderMiss() {
  const old = logEl.querySelector ? logEl.querySelector(".row.older-miss") : null;
  if (old) old.remove();
}

function noteOlderMiss() {
  clearOlderMiss();
  const p = document.createElement("p");
  p.className = "row meta older-miss";
  label(p, "chat.history.older_failed");
  logEl.insertBefore(p, logEl.firstChild);
}

function pinnedAtTop() {
  return logEl.scrollTop <= 1 && logEl.clientHeight > 0 && logEl.scrollHeight <= logEl.clientHeight;
}

async function loadOlder() {
  if (!hasOlder || loadingOlder || oldestCursor == null) return;
  if (typeof window.petApi.getChatLog !== "function") return;
  loadingOlder = true;
  const token = pageToken;
  const before = oldestCursor;
  try {
    const page = await window.petApi.getChatLog({ before });
    if (token !== pageToken) return;
    clearOlderMiss();
    olderFailed = false;
    const batch = Array.isArray(page?.messages) ? page.messages : [];
    if (!batch.length) {
      hasOlder = false;
      oldestCursor = null;
      return;
    }
    const heightBefore = logEl.scrollHeight;
    paintHistory(batch, chatName, true);
    const nextCursor = page?.cursor == null ? null : page.cursor;
    hasOlder = logEl.scrollHeight > heightBefore &&
      page?.hasMore === true && nextCursor != null && nextCursor !== before;
    oldestCursor = nextCursor;
  } catch (err) {
    console.error(err);
    if (token !== pageToken) return;
    olderFailed = true;
    noteOlderMiss();
  } finally {
    if (token === pageToken) loadingOlder = false;
  }
  if (token === pageToken && hasOlder && !olderFailed && pinnedAtTop()) requestOlder();
}

function requestOlder() {
  if (olderFailed || loadingOlder || !hasOlder) return;
  loadOlder().catch((err) => console.error(err));
}

function addFallbackRow(reply) {
  let note = "";
  if (reply && Object.prototype.hasOwnProperty.call(reply, "fallbackNote")) note = reply.fallbackNote || "";
  else note = window.PetUserErrors?.replyFallbackNote?.(reply) || "";
  if (note && !reply?.error && !reply?.fallbackTipShown) window.petApi.floatText(note);
  if (reply?.usedVision) addRow("meta", localizedMessage("chat.vision.sent"));
}

let hintSettings, modelEntry;
const modelBar = document.getElementById("model-entry");
const modelAction = document.getElementById("model-action");
function renderEntry() {
  if (!modelBar || !modelEntry) return;
  const { ready, status, text, action } = modelEntry;
  const bar = document.getElementById("bar");
  const restoring = bar.hidden && ready;
  bar.hidden = !ready;
  modelBar.hidden = ready;
  modelAction.textContent = action;
  document.getElementById("model-reason").textContent = status === "missing-key"
    ? t("chat.entry.connect", named(chatName)()) : text;
  if (retryBtn) retryBtn.hidden = !ready || !lastFailed;
  if (restoring) fitInput();
}
modelAction?.addEventListener("click", () => modelEntry.open().then(() => window.PetModelEntry.refresh()).catch(console.error));
function applyHint(settings = null) {
  hintSettings = settings;
  renderEntry();
  const active = !modelEntry || modelEntry.ready;
  if (settings?.voiceHotkey) voiceHotkey = settings.voiceHotkey;
  const voiceLabel = String(voiceHotkey || "")
    .replace("CommandOrControl", "Ctrl")
    .replace("Space", t("voice.hotkey.space"))
    .replace(/\+/g, "+");
  label(hintEl, active && settings?.visionEnabled ? "settings.field.vision" : "chat.vision.off");
  hintEl.classList?.toggle("on", Boolean(active && settings?.visionEnabled));
  // The hotkey lives in the mic tooltip; the text box keeps a short placeholder (spec G6).
  micBtn.title = voiceLabel ? t("voice.hold.instructions_hotkey", { hotkey: voiceLabel }) : t("voice.hold.instructions");
  inputEl.placeholder = t("chat.input.placeholder");
  inputEl.setAttribute?.("aria-description", t("chat.input.shortcuts"));
  if (whoStatusEl) {
    const parts = [];
    if (active && settings?.autonomyEnabled === true) parts.push(t("workspace.autonomy_on"));
    else if (active && settings?.autonomyEnabled === false) parts.push(t("workspace.autonomy_off"));
    if (active && settings?.memoryEnabled === true) parts.push(t("settings.field.memory"));
    const summary = parts.join(" · ");
    whoStatusEl.textContent = summary;
    whoStatusEl.hidden = !summary;
  }
}

async function init() {
  window.PetModelEntry?.watch(entry => {
    modelEntry = entry;
    applyHint(hintSettings);
  });
  window.petApi.onSettingsChanged?.((s) => applyHint(s));
  window.petApi.onThinking?.((on) => {
    // The main process sends true only for a turn started outside this page.
    if (on) requestSerial++;
    setSending(Boolean(on));
    if (on) stateLabel("chat.reply.generating");
    else stateText("");
    const old = logEl.querySelector(".row.think");
    if (old) old.remove();
    if (on) {
      const p = addThink();
      p.classList.add("think");
    }
  });
  window.petApi.onChatCleared?.(() => {
    invalidateChoices(); replyExtrasViews.clear();
    if (draftOwner) roleDrafts.delete(draftOwner.roleId);
    setInput(""); restoreRoleDraft = true;
    clearVoiceDraft(); requestSerial++; draftOwner = null;
    setSending(false);
    lastFailed = null; if (retryBtn) retryBtn.hidden = true;
    pageToken += 1;
    oldestCursor = null;
    hasOlder = false;
    loadingOlder = false;
    olderFailed = false;
    markHistoryLoaded(false);
    logEl.replaceChildren();
    reloadRole("chat.history.refresh_failed");
  });
  window.petApi.onChatSessionRenewed?.(draft => {
    if (loadingScriptRows) return reloadRole("chat.history.refresh_failed");
    if (draft?.roleId !== draftOwner?.roleId) return;
    requestSerial++;
    invalidateChoices(); clearVoiceDraft(); setSending(false);
    logEl.querySelector(".row.think")?.remove();
    stateText("");
    lastFailed = null; if (retryBtn) retryBtn.hidden = true;
    acceptDraftOwner(draft);
  });
  window.petApi.onChatTurn?.((payload) => {
    if (payload?.scriptRow) return receiveScriptRow(payload);
    const said = asText(payload?.user);
    if (said) addRow("user", chatLine(said));
    const reply = payload?.reply;
    if (reply?.text || reply?.dailyReading || reply?.error) {
      addReply(reply);
    }
    addFallbackRow(reply);
  });
  window.petApi.onVoiceState?.((s) => {
    if (s?.surface !== "chat") return;
    const reachedLimit = s.limitReached;
    if ((s.state === "idle" && s.cancelled) || reachedLimit) voiceHold?.cancelSession(s.sessionId);
    if (reachedLimit && s.note) addRow("meta", s.note);
    if (s.state === "starting") voiceSession = s.sessionId;
    if (s.state === "idle" && s.sessionId === voiceSession) {
      voiceSession = null;
      if (!s.cancelled && s.note && s.suppressPetFloat && draftOwner &&
          s.owner?.roleId === draftOwner.roleId && s.owner?.version === draftOwner.version) {
        addRow("meta", s.note);
      }
    }
    if (!micBtn) return;
    micBtn.classList.toggle("hot", s.state === "listening");
    label(micBtn, "voice.hold.speak");
  });
  window.petApi.onVoiceTranscript?.((payload) => {
    if (!draftOwner || payload?.owner?.roleId !== draftOwner.roleId || payload?.owner?.version !== draftOwner.version ||
        !payload?.draft || payload.surface !== "chat" || !payload.text ||
        payload.sessionId === lastVoiceDraftSession) return;
    lastVoiceDraftSession = payload.sessionId;
    voiceDraftOwner = payload.owner;
    setInput(inputEl.value + `${inputEl.value && !/\s$/.test(inputEl.value) ? " " : ""}${payload.text}`);
    inputEl.focus();
  });
  window.petApi.onPackChanged?.(() => {
    invalidateChoices(); replyExtrasViews.clear();
    const diagnosticPanel = document.getElementById("chat-diagnostics"); if (diagnosticPanel) diagnosticPanel.hidden = true;
    stashRoleDraft(); restoreRoleDraft = true;
    requestSerial++; pageToken++; setSending(false); clearVoiceDraft(); draftOwner = null;
    chatName = null; chatAvatarUrl = null;
    label(whoEl, "chat.history.with_role", named(null));
    updateWhoBadge(null, null);
    stateText("");
    lastFailed = null; if (retryBtn) retryBtn.hidden = true;
    markHistoryLoaded(false);
    logEl.replaceChildren();
    reloadRole("chat.history.role_failed");
  });
  return reloadRole();
}

function clearVoiceDraft() {
  voiceSession = null;
  if (!voiceDraftOwner) return;
  voiceDraftOwner = null;
  setInput("");
}

async function reloadRole(failureKey) {
  const token = ++pageToken;
  scriptIds.clear();
  loadingScriptRows = [];
  try {
    const data = await window.petApi.getBootstrap();
    if (token !== pageToken) return;
    if (failureKey && !sending) stateText("");
    if (data.voiceHotkey) voiceHotkey = data.voiceHotkey;
    showDiagnostics(data.devHooks === true);
    acceptDraftOwner(data.draftOwner || null);
    applyPendingDraft();
    chatName = data.pack?.persona?.displayName || data.pack?.name || null;
    const avatarUrl = data.pack?.states?.idle?.frames?.[0] || data.pack?.preview?.url || null;
    label(whoEl, "chat.history.with_role", named(chatName)); updateWhoBadge(chatName, avatarUrl); applyHint(data.settings);
    oldestCursor = data.chatLogCursor ?? null; hasOlder = data.chatLogHasMore === true && oldestCursor != null;
    loadingOlder = false; olderFailed = false;
    paintHistory(Array.isArray(data.chatLog) ? data.chatLog : [], chatName, false);
    const pending = loadingScriptRows;
    loadingScriptRows = null;
    for (const payload of pending) receiveScriptRow(payload);
    markHistoryLoaded(true);
    if (pinnedAtTop()) requestOlder();
  } catch {
    if (token !== pageToken) return;
    loadingScriptRows = null;
    if (!failureKey) sendBtn.disabled = true;
    stateLabel(failureKey || "chat.history.load_failed");
  }
}

let acceptPending;
async function send(textOverride, choice) {
  if (sending || (modelEntry && !modelEntry.ready)) return { notAccepted: true };
  if (!draftOwner && !voiceDraftOwner) { stateLabel("chat.input.role_pending"); return { notAccepted: true }; }
  const retry = textOverride != null && !choice;
  const previous = retry ? lastFailed : null;
  const draft = previous?.draft ?? textOverride ?? inputEl.value;
  const text = draft.trim();
  if (!text) return;
  const owner = choice?.owner || (retry && lastFailed ? lastFailed.owner : (voiceDraftOwner || draftOwner));
  const serial = ++requestSerial;
  // A config change can race a click. Never clear the editor or append a row
  // until the main process accepts this turn for the current role.
  let think;
  if (retryBtn) retryBtn.hidden = true;
  sending = true;
  const accept = () => {
    if (serial !== requestSerial || think) return;
    invalidateChoices();
    if (!previous?.shown) {
      if (!choice && inputEl.value === draft) {
        if (owner) roleDrafts.delete(owner.roleId);
        setInput("");
        voiceDraftOwner = null;
      }
      addRow("user", chatLine(text));
    }
    setSending(true); if (retryBtn) retryBtn.hidden = true; lastFailed = null;
    stateLabel("chat.reply.generating");
    think = addThink();
  };
  acceptPending = accept;
  try {
    const res = choice ? await window.petApi.answerChoice({ groupId: choice.groupId, optionId: choice.optionId }) : await window.petApi.chat(text, owner);
    if (serial !== requestSerial) return;
    if (res?.needsModel) {
      await window.PetModelEntry?.refresh();
      return res;
    }
    if (res?.reason === "stale-choices") {
      addRow("meta", localizedMessage("chat.reply.expired"));
      stateText(""); return;
    }
    if (res?.stale) { stateLabel("chat.reply.stale"); return; }
    if (res?.cancelled) { stateLabel("chat.reply.stopped"); return; }
    accept();
    think.remove();
    const replyRow = addReply(res);
    window.PetChatPresentation?.ack(res?.presentation, replyRow, logEl);
    addFallbackRow(res); stateText("");
  } catch (err) {
    console.error(err);
    if (serial !== requestSerial) return;
    if (choice) {
      addRow("meta", localizedMessage("chat.reply.choice_failed"));
      stateText("");
    } else {
      addRow("meta", localizedMessage("chat.reply.send_failed"));
      lastFailed = { text, owner, draft, shown: Boolean(think || previous?.shown) };
      if (retryBtn) retryBtn.hidden = Boolean(modelEntry && !modelEntry.ready);
      stateLabel("chat.reply.retryable");
    }
  } finally {
    if (acceptPending === accept) acceptPending = null;
    think?.remove();
    if (serial === requestSerial) { setSending(false); if (!modelEntry || modelEntry.ready) inputEl.focus(); }
  }
}

function addThink() {
  const previous = logEl.querySelector(".row.think"); if (previous) return previous;
  const p = document.createElement("p");
  p.className = "row meta think";
  label(p, "chat.reply.thinking");
  const pinned = atLatest();
  logEl.appendChild(p);
  if (pinned) logEl.scrollTop = logEl.scrollHeight;
  return p;
}

latestBtn?.addEventListener("click", () => { logEl.scrollTop = logEl.scrollHeight; latestBtn.hidden = true; });
retryBtn?.addEventListener("click", () => { if (lastFailed) send(lastFailed.text).catch(console.error); });
stopBtn?.addEventListener("click", async () => {
  requestSerial++;
  try { await window.petApi.cancelChat(); setSending(false); logEl.querySelector(".row.think")?.remove(); stateLabel("chat.reply.stopped"); }
  catch (_) { stateLabel("chat.reply.stop_failed"); }
});
inputEl.addEventListener("input", fitInput);
inputEl.addEventListener("focus", () => updateDraftBusy());
inputEl.addEventListener("blur", () => updateDraftBusy(false));
window.addEventListener?.("blur", () => updateDraftBusy(false));
window.addEventListener?.("focus", () => updateDraftBusy());
window.petApi.onWorkspacePageHidden?.(() => updateDraftBusy(false));
inputEl.addEventListener("compositionstart", () => { composing = true; });
inputEl.addEventListener("compositionend", () => { composing = false; });
logEl.addEventListener("scroll", () => {
  if (latestBtn && atLatest()) latestBtn.hidden = true;
  if (logEl.scrollTop > 1) {
    olderFailed = false;
    return;
  }
  requestOlder();
});

sendBtn.addEventListener("click", () => send().catch(console.error));
inputEl.addEventListener("keydown", (e) => {
  if (composing || e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !composing) { e.preventDefault?.(); send().catch(console.error); }
});

let voiceStartPromise = null;
const voiceHold = window.PetHoldTalk.bind(micBtn, {
  onListen() {
    voiceStartPromise = window.petApi.voiceStart("hold");
    Promise.resolve(voiceStartPromise).catch(console.error);
    return voiceStartPromise;
  },
  onSend(start) {
    const pending = start ?? voiceStartPromise;
    if (pending === voiceStartPromise) voiceStartPromise = null;
    Promise.resolve(pending)
      .then((res) => {
        if (res && res.ok && res.sessionId !== undefined && res.sessionId !== null && res.sessionId !== "") {
          return window.petApi.voiceStop(res.sessionId);
        }
      })
      .catch(console.error);
  },
  onTooShort(start) {
    const pending = start ?? voiceStartPromise;
    if (pending === voiceStartPromise) voiceStartPromise = null;
    Promise.resolve(pending)
      .then((res) => {
        if (res && res.ok && res.sessionId !== undefined && res.sessionId !== null && res.sessionId !== "") {
          return window.petApi.voiceCancel(res.sessionId);
        }
      })
      .catch(console.error);
    window.petApi.floatText(window.PetHoldTalk.TOO_SHORT);
  },
  onCancel() {
    const pending = voiceStartPromise;
    voiceStartPromise = null;
    Promise.resolve(pending).then((res) => {
      if (res?.ok && res.sessionId != null && res.sessionId !== "") return window.petApi.voiceCancel(res.sessionId);
    }).catch(console.error);
  },
});

let pendingChatDraft = null;
let lastDraftTransfer = null;
async function applyPendingDraft() {
  if (!pendingChatDraft || !draftOwner) return;
  const payload = pendingChatDraft; pendingChatDraft = null;
  const matchesOwner = () => payload.owner?.roleId === draftOwner?.roleId &&
    payload.owner?.version === draftOwner?.version;
  if (!matchesOwner() || payload.transferId != null && payload.transferId === lastDraftTransfer) return;
  if (payload.transferId != null) {
    lastDraftTransfer = payload.transferId;
    try {
      const result = await window.petApi.approveChatDraft(payload.transferId);
      if (!result?.ok) return;
      if (!matchesOwner()) {
        window.petApi.completeChatDraft(payload.transferId, false);
        return;
      }
    } catch (error) {
      console.error(error);
      return;
    }
  }
  const text = payload.text || "";
  const existing = inputEl.value;
  const merged = existing.trim() && text.trim() && existing !== text;
  setInput(merged ? `${existing}\n${text}` : (text || existing));
  voiceDraftOwner = null;
  if (payload.transferId != null) window.petApi.completeChatDraft(payload.transferId, true);
  inputEl.focus(); stateLabel(merged ? "chat.draft.merged" : "chat.draft.transferred");
}
window.petApi.onChatDraft?.(payload => { pendingChatDraft = payload; applyPendingDraft(); });
bindDom(() => {
  window.PetModelEntry?.repaint?.();
  if (hintSettings?.independent && chatName) {
    chatName = hintSettings.independent.names[window.PetI18n.getLanguage()];
    label(whoEl, "chat.history.with_role", named(chatName));
  }
  if (hintSettings !== undefined) applyHint(hintSettings);
  if (chatName !== undefined) updateWhoBadge(chatName);
});
init().catch(error => { console.error(error); sendBtn.disabled = true; stateLabel("chat.history.load_failed"); });

// 查看请求来源 is a developer entry: shown only when the app runs with developer hooks.
const diagnosticsBtn = document.getElementById("diagnostics-toggle");
function showDiagnostics(enabled) {
  if (diagnosticsBtn) diagnosticsBtn.hidden = !(enabled && typeof window.petApi.getConversationDiagnostics === "function");
}
if (diagnosticsBtn && typeof window.petApi.getConversationDiagnostics === "function") {
  diagnosticsBtn.addEventListener("click", async () => {
    const panel = document.getElementById("chat-diagnostics"), body = document.getElementById("chat-diagnostics-body");
    panel.hidden = false; panel.open = true; label(body, "chat.diagnostics.loading");
    const token = pageToken;
    try {
      const data = await window.petApi.getConversationDiagnostics(); if (token !== pageToken) return;
      const requests = Array.isArray(data.requests) ? data.requests : [];
      if (requests.length) label(body, "chat.diagnostics.scope", null, null, scope => JSON.stringify({ role: data.roleName, scope, requests }, null, 2));
      else label(body, "chat.diagnostics.empty");
    } catch (_) { label(body, "chat.diagnostics.failed"); }
  });
}

window.petApi.onChatStage?.(value => {
  if (!sending || value.roleId !== draftOwner?.roleId || value.version !== draftOwner?.version) return;
  if (value.stage === "accepted") { acceptPending?.(); return; }
  stateLabel(value.stage === "executing" ? "chat.reply.executing" : "chat.reply.generating");
});

if (window.PetReplyExtras?.createToolConfirmation) {
  const row = document.createElement("div");
  row.className = "row bot reply-extras-row";
  const host = document.createElement("div");
  host.className = "reply-extras";
  host.hidden = true;
  row.appendChild(host);
  const confirmation = window.PetReplyExtras.createToolConfirmation({ container: host,
    onAnswer: (id, approved) => window.petApi.answerChatToolConfirmation(id, approved),
    onChange: shown => {
      if (!shown) { row.remove(); return; }
      const pinned = atLatest();
      logEl.appendChild(row);
      scrollLatest(pinned);
    },
  });
  window.petApi.onChatToolConfirmation?.(confirmation.update);
}
