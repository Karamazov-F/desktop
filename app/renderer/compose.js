const { t, label, bindDom } = window.PetI18n;
const inputEl = document.getElementById("input");
const sendBtn = document.getElementById("send");
const hintEl = document.getElementById("hint");
const cardEl = document.getElementById("card");
const openComposeBtn = document.getElementById("open-compose");
const fieldMicBtn = document.getElementById("field-mic");
const modelEntry = window.PetModelEntry;
let modelReady = modelEntry ? null : true;
let voiceDraftOwner = null;
let lastVoiceDraftSession = null;
let draftOwner = null;
let inputEpoch = null;
window.petApi.onComposeSpaceEpoch?.(epoch => { inputEpoch = epoch; });
let transferring = false;
let composing = false;
let sending = false;
let focusRequested = false;
const micHolds = [];
// CSS owns wrapping, including programmatic voice/draft changes. Only an
// actual field-height change needs a native resize; typing at the cap does not.
function reportComposePanels() {
  if (!window.petApi.reportControlPanels) return;
  const expanded = document.body.classList.contains("expanded");
  const elements = expanded ? [hintEl, document.getElementById("field")] : [openComposeBtn];
  window.petApi.reportControlPanels(elements.map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return [x, y, width, height, expanded ? (el === hintEl ? 13 : 18) : width / 2];
  }).filter(b => b[2] && b[3]));
}
let reportedFieldHeight = 0;
if (typeof ResizeObserver === "function") {
  const field = document.getElementById("field");
  const panels = new ResizeObserver(reportComposePanels);
  for (const el of [hintEl, field, openComposeBtn]) panels.observe(el);
  new ResizeObserver(() => {
    if (!document.body.classList.contains("expanded") || window.innerWidth < 200) return;
    const height = Math.ceil(field.offsetHeight);
    if (height === reportedFieldHeight) return;
    reportedFieldHeight = height;
    window.petApi.setComposeFieldHeight?.(height);
  }).observe(field);
}
function focusWhenSized() {
  if (!focusRequested || !modelReady) return;
  requestAnimationFrame(() => {
    if (!focusRequested || !modelReady || !document.body.classList.contains("expanded") || inputEl.getBoundingClientRect().width <= 0) return;
    focusRequested = false;
    inputEl.focus();
  });
}
window.petApi.onComposeVisibility?.(on => document.body.classList.toggle("compose-hidden", !on));
if (typeof ResizeObserver === "function" && window.petApi.reportControlPanels) {
  window.addEventListener("resize", reportComposePanels);
  cardEl.addEventListener("transitionend", reportComposePanels);
  cardEl.addEventListener("animationend", reportComposePanels);
}
window.petApi.onControlPrepare?.(id => {
  reportComposePanels();
  requestAnimationFrame(() => requestAnimationFrame(() => window.petApi.controlPainted(id)));
});
const roleDrafts = new Map();
let ownerBootstrapSerial = 0;
async function refreshDraftOwner(restore = false) {
  const serial = ++ownerBootstrapSerial;
  const data = await window.petApi.getBootstrap?.();
  if (serial !== ownerBootstrapSerial) return;
  draftOwner = data?.draftOwner || null;
  if (Number.isSafeInteger(data?.inputEpoch)) inputEpoch = Math.max(inputEpoch ?? 0, data.inputEpoch);
  if (restore) {
    const saved = draftOwner && roleDrafts.get(draftOwner.roleId);
    inputEl.value = saved?.version === draftOwner?.version ? saved.text : "";
  }
  syncSendReady();
}
refreshDraftOwner().catch(console.error);

function setMicHot(on) {
  fieldMicBtn?.classList.toggle("hot", on);
  fieldMicBtn?.setAttribute("aria-pressed", String(Boolean(on)));
  label(fieldMicBtn, on ? "voice.hold.recording" : "voice.hold.speak", null, "aria-label");
}

function noteComposeInteraction() {
  window.petApi.setComposeExpanded?.(true);
}

function bindMic(btn, options) {
  const interact = Boolean(options && options.interact);
  let voiceStartPromise = null;
  micHolds.push(window.PetHoldTalk.bind(btn, {
    onDown() {
      if (interact && modelReady) noteComposeInteraction();
      // Only an accepted main-process voice session pins the dock open.
      // Rejected starts must not leave an orphan hold flag behind.
    },
    onListen() {
      if (!modelReady) return { ok: false };
      voiceStartPromise = window.petApi.voiceStart("hold");
      Promise.resolve(voiceStartPromise).then(result => {
        if (result?.needsModel) modelEntry?.refresh();
      }).catch(console.error);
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
        if (res?.ok && res.sessionId != null && res.sessionId !== "") {
          return window.petApi.voiceCancel(res.sessionId);
        }
      }).catch(console.error);
    },
  }));
}

let hintSource = "other";
function setHintLabel(key) { setHint("", "other", key); }
function setHint(text, source = "other", key) {
  if (key) label(hintEl, key);
  else {
    hintEl.removeAttribute("data-i18n");
    hintEl.textContent = String(text || "");
  }
  hintSource = source;
  window.petApi.setComposeHintText?.(hintEl.textContent, source);
}

function applyExpandedClass(on) {
  if (!on) focusRequested = false;
  document.body.classList.toggle("expanded", Boolean(on));
  reportComposePanels();
}

function expand() {
  focusRequested = modelReady !== false;
  applyExpandedClass(true);
  window.petApi.setComposeExpanded?.(true);
  focusWhenSized();
}

function syncSendReady() {
  const ready = Boolean(modelReady && draftOwner && inputEl.value.trim());
  sendBtn.classList.toggle("ready", ready && !sending);
  sendBtn.disabled = sending || !ready;
}

async function send() {
  if (sending || !modelReady) return;
  const draft = inputEl.value;
  const text = draft.trim();
  if (!text) return;
  const voiceOwner = voiceDraftOwner;
  const owner = voiceOwner || draftOwner;
  if (!owner) { setHintLabel("chat.compose.role_pending"); return; }
  const ownerSerial = ownerBootstrapSerial;
  const sameDraftOwner = () => ownerSerial === ownerBootstrapSerial &&
    draftOwner?.roleId === owner.roleId && draftOwner?.version === owner.version;
  const restoreDraft = () => {
    if (!sameDraftOwner() || inputEl.value) return;
    inputEl.value = draft;
    voiceDraftOwner = voiceOwner;
  };
  const epoch = inputEpoch;
  sending = true;
  document.body.classList.add("sending");
  sendBtn.setAttribute("aria-busy", "true");
  syncSendReady();
  try {
    if (modelEntry && (!await modelEntry.check() || !modelReady || !sameDraftOwner() ||
        epoch !== inputEpoch || inputEl.value !== draft || transferring)) return;
    roleDrafts.delete(owner.roleId);
    voiceDraftOwner = null;
    inputEl.value = "";
    const res = await window.petApi.chat(text, owner, epoch);
    if (res?.stale) return;
    if (res?.needsModel || res?.retryDraft) {
      if (sameDraftOwner()) {
        restoreDraft();
        if (res.needsModel && modelEntry) await modelEntry.refresh();
        else setHint(res.fallbackNote);
      }
      return;
    }
    if (res && res.fallbackNote) {
      setHint("");
      if (!res.fallbackTipShown) window.petApi.floatText(res.fallbackNote);
    }
    else if (res) setHint("");
  } catch (err) {
    console.error(err);
    if (!sameDraftOwner()) return;
    restoreDraft();
    setHint("");
    window.petApi.floatText(t("errors.reply.none"));
  } finally {
    sending = false;
    document.body.classList.remove("sending");
    sendBtn.setAttribute("aria-busy", "false");
    syncSendReady();
    if (modelReady && document.body.classList.contains("expanded")) inputEl.focus();
  }
}

cardEl.addEventListener("mouseenter", () => window.petApi.setComposeHover?.(true));
cardEl.addEventListener("mouseleave", () => window.petApi.setComposeHover?.(false));
let panelInset = 0;
window.petApi.onComposeLayout?.(({ dockX, placement, tail, breathInset = 0, clipLauncher = false }) => {
  const oldSide = document.body.dataset.tail;
  document.body.classList.toggle("compose-clipped", clipLauncher);
  cardEl.style.setProperty("--breath-inset", `${breathInset}px`);
  if (placement) document.body.dataset.placement = placement;
  // On the stage the box rides over the pet's head: a tail points at it.
  if (tail && (tail.side === "down" || tail.side === "up") && Number.isFinite(tail.x)) {
    document.body.dataset.tail = tail.side;
    cardEl.style.setProperty("--tail-x", `${tail.x}px`);
  } else {
    delete document.body.dataset.tail;
    cardEl.style.removeProperty("--tail-x");
  }
  if (Number.isFinite(dockX)) cardEl.style.setProperty("--dock-x", `${dockX}px`);
  cardEl.style.setProperty("--panel-origin", placement === "left" ? "right center" : "left center");
  // ResizeObserver misses a side flip that moves the field without resizing it.
  if (oldSide !== document.body.dataset.tail || panelInset !== breathInset) {
    panelInset = breathInset;
    reportComposePanels();
  }
  focusWhenSized();
});
// Explicit opens (tray / double-click / menu) skip the pill and open the
// input directly.
window.petApi.onComposeExpand?.(() => {
  expand();
});
openComposeBtn.addEventListener("click", () => {
  expand();
});
sendBtn.addEventListener("pointerdown", (event) => {
  if (event && event.button != null && event.button !== 0) return;
  noteComposeInteraction();
});
sendBtn.addEventListener("click", () => send().catch(console.error));
inputEl.addEventListener("focus", () => window.petApi.setComposeExpanded?.(true));
inputEl.addEventListener("input", () => {
  syncSendReady();
  window.petApi.setComposeExpanded?.(true);
});
inputEl.addEventListener("keydown", (e) => {
  if (composing || e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send().catch(console.error);
  }
  if (e.key === "Escape") window.petApi.windowClose?.();
});

bindMic(fieldMicBtn, { interact: true });

// Color only while actually listening. Transcribing must not leave the
// button hot — release already returned it to the idle look.
window.petApi.onVoiceState?.((s) => {
  if (s?.surface && s.surface !== "compose") return;
  if (s?.cancelled || s?.limitReached) micHolds.forEach(hold => hold?.cancelSession(s.sessionId));
  window.PetVoicePresent.presentVoiceState(s, { setMicHot, setHint });
  label(inputEl, s?.state === "starting" ? "voice.input.opening" :
    s?.state === "listening" ? "voice.input.listening" : s?.state === "transcribing" ? "voice.input.transcribing" : "chat.compose.placeholder", null, "placeholder");
});

window.petApi.onComposeHint?.((text) => setHint(text));
window.petApi.onComposeExpandedSync?.((expanded) => {
  applyExpandedClass(expanded);
});
window.petApi.onComposeNote?.((payload) => {
  applyExpandedClass(true);
  if (payload?.text) setHint(payload.text, "note");
  else if (hintSource === "note" && hintEl.textContent === payload?.expiredNote) setHint("");
});

// Recognition is an editable draft. Only send() reaches the production chat IPC.
window.petApi.onVoiceTranscript?.((payload) => {
  if (!draftOwner || payload?.owner?.roleId !== draftOwner.roleId || payload?.owner?.version !== draftOwner.version ||
      !payload?.draft || payload.surface !== "compose" || !payload.text ||
      payload.sessionId === lastVoiceDraftSession) return;
  lastVoiceDraftSession = payload.sessionId;
  voiceDraftOwner = payload.owner;
  inputEl.value += `${inputEl.value && !/\s$/.test(inputEl.value) ? " " : ""}${payload.text}`;
  if (modelReady) expand();
  syncSendReady();
});
function clearVoiceDraft() {
  if (!voiceDraftOwner) return;
  voiceDraftOwner = null;
  inputEl.value = "";
  syncSendReady();
}
window.petApi.onPackChanged?.(change => {
  if (change?.preserveDraft === true) {
    voiceDraftOwner = null; draftOwner = null; syncSendReady();
    refreshDraftOwner().catch(console.error); return;
  }
  if (draftOwner && !voiceDraftOwner) roleDrafts.set(draftOwner.roleId, { version: draftOwner.version, text: inputEl.value });
  else if (draftOwner) roleDrafts.delete(draftOwner.roleId);
  clearVoiceDraft(); draftOwner = null; syncSendReady();
  refreshDraftOwner(true).catch(console.error);
});
window.petApi.onChatSessionRenewed?.(draft => {
  if (draft?.roleId !== draftOwner?.roleId) return;
  ownerBootstrapSerial++;
  draftOwner = draft;
  voiceDraftOwner = null;
  syncSendReady();
});
window.petApi.onChatCleared?.(() => {
  if (draftOwner) roleDrafts.delete(draftOwner.roleId);
  clearVoiceDraft(); inputEl.value = ""; draftOwner = null;
  refreshDraftOwner().catch(console.error);
});

inputEl.addEventListener("compositionstart", () => { composing = true; });
inputEl.addEventListener("compositionend", () => { composing = false; });
document.getElementById("open-chat")?.addEventListener("click", async () => {
  if (transferring) return;
  transferring = true;
  const text = inputEl.value; const owner = voiceDraftOwner || draftOwner;
  try {
    if (!modelReady) { await window.petApi.openChat(); return; }
    const result = await window.petApi.openChatWithDraft({ text, owner, epoch: inputEpoch });
    if (result?.ok) { if (inputEl.value === text && (voiceDraftOwner || draftOwner)?.roleId === owner?.roleId && (voiceDraftOwner || draftOwner)?.version === owner?.version) { inputEl.value = ""; voiceDraftOwner = null; syncSendReady(); } applyExpandedClass(false); window.petApi.setComposeExpanded?.(false); }
    else if (result?.error) setHint(result.error);
    else setHintLabel("chat.draft.transfer_failed");
  } catch (_) { setHintLabel("chat.draft.open_failed"); }
  finally { transferring = false; }
});

document.getElementById("close-compose")?.addEventListener("click", () => {
  applyExpandedClass(false);
  window.petApi.setComposeExpanded?.(false);
});

bindDom(() => {
  modelEntry?.repaint?.();
  if (hintEl.getAttribute("data-i18n")) window.petApi.setComposeHintText?.(hintEl.textContent, hintSource);
});
window.PetComposeControls?.watch(openComposeBtn, fieldMicBtn, ready => {
  modelReady = ready;
  if (!ready) { focusRequested = false; composing = false; }
  syncSendReady();
  focusWhenSized();
});
