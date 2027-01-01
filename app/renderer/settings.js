const { $, showStatus, subpage, t } = window.PetSettings;
const { label } = window.PetI18n;
const { renderStatus: paintStatus } = window.PetUserErrors;
subpage("updates-history", "updates-history-open");

const loginStartupSwitch = $("loginStartupEnabled");
function showLoginStartup(state) {
  $("login-startup-row").hidden = !state?.available;
  loginStartupSwitch.checked = state?.enabled === true;
  loginStartupSwitch.disabled = !state?.available;
}
let loginStartupRequest = 0;
let savingLoginStartup = false;
let loginReadError = false;
async function readLoginStartup() {
  const request = ++loginStartupRequest;
  try {
    const settings = await window.petApi.getSettings();
    if (request !== loginStartupRequest) return;
    showLoginStartup(settings.loginStartup);
    if (loginReadError && $("status").textContent === t("workspace.action_failed")) showStatus("");
    loginReadError = false;
  } catch (_) {
    if (request !== loginStartupRequest) return;
    loginStartupSwitch.disabled = true;
    if (!savingLoginStartup) {
      loginReadError = true;
      showStatus({ key: "workspace.action_failed" });
    }
  }
}
readLoginStartup();
// Another copy may have taken ownership while this page was in the background.
window.addEventListener("focus", () => {
  if (!savingLoginStartup) readLoginStartup();
});
loginStartupSwitch.addEventListener("change", async () => {
  loginStartupRequest++;
  savingLoginStartup = true;
  loginStartupSwitch.disabled = true;
  try {
    const result = await window.petApi.saveSettings({ loginStartupEnabled: loginStartupSwitch.checked });
    if (result?.loginStartup) showLoginStartup(result.loginStartup);
    else {
      loginStartupSwitch.checked = !loginStartupSwitch.checked;
      showStatus(result?.settingsError || { key: "settings.login_startup.failed" });
      await readLoginStartup();
    }
  } catch (_) {
    loginStartupSwitch.checked = !loginStartupSwitch.checked;
    showStatus({ key: "settings.login_startup.failed" });
    await readLoginStartup();
  } finally {
    savingLoginStartup = false;
  }
});

const forgetModal = $("forget-modal");
const forgetPhrase = $("forget-phrase");
const forgetConfirm = $("forget-confirm");
forgetModal.role = "dialog";
forgetModal.ariaModal = "true";
let forgetPending = false;
let forgetPackId = null;
let forgetOpenId = 0;
let forgetOpener = null;

function forgetPhraseAccepted(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "goodbye";
}

function forgetTabStops() {
  return [forgetPhrase, $("forget-cancel"), forgetConfirm].filter((el) => el && !el.disabled);
}

function clearForgetStatus() {
  paintStatus($("forget-status"), "");
}

function closeForget() {
  const opener = forgetOpener;
  forgetOpenId += 1;
  forgetPackId = null;
  forgetOpener = null;
  forgetModal.hidden = true;
  forgetPhrase.value = "";
  forgetConfirm.disabled = true;
  clearForgetStatus();
  opener?.focus();
}

$("clearMem").addEventListener("click", async () => {
  const openId = ++forgetOpenId;
  try {
    const pack = await window.petApi.getCurrentPack();
    if (openId !== forgetOpenId) return;
    if (!pack?.id) {
      showStatus({ key: 'memories.clear.no_role' });
      return;
    }
    forgetPackId = pack.id;
    label($("forget-pack"), 'settings.data.current_role', () => ({ name: pack.name || t('menu.default_name') }));
    clearForgetStatus();
    forgetPhrase.value = "";
    forgetConfirm.disabled = true;
    forgetOpener = $("clearMem");
    forgetModal.hidden = false;
    forgetPhrase.focus();
  } catch (err) {
    showStatus(String(err?.message || err));
  }
});
$("forget-cancel").addEventListener("click", closeForget);
// 用按下而不是 click：在框内按下再松手到遮罩上时，click 会落在遮罩上，不应因此关闭。
forgetModal.addEventListener("mousedown", (e) => {
  if (e.target === forgetModal) closeForget();
});
forgetPhrase.addEventListener("input", () => {
  forgetConfirm.disabled = !forgetPhraseAccepted(forgetPhrase.value);
});
// chrome.js 在冒泡阶段把 Esc 映射成关闭窗口。捕获阶段先处理，弹窗开着时只关弹窗。
// 组字中的 Esc 留给输入法取消组字：不 preventDefault、不关弹窗，只拦住冒泡，避免关掉设置窗口。
window.addEventListener("keydown", (e) => {
  if (forgetModal.hidden) return;
  if (e.key === "Escape") {
    if (e.isComposing === true || e.keyCode === 229) {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    closeForget();
    return;
  }
  if (e.key !== "Tab") return;
  const stops = forgetTabStops();
  if (!stops.length) return;
  e.preventDefault();
  e.stopPropagation();
  const current = stops.indexOf(document.activeElement);
  const next = current < 0
    ? stops[e.shiftKey ? stops.length - 1 : 0]
    : stops[(current + (e.shiftKey ? -1 : 1) + stops.length) % stops.length];
  next.focus();
}, true);
$("forget-card").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (forgetPending || !forgetPackId || !forgetPhraseAccepted(forgetPhrase.value)) return;
  forgetPending = true;
  forgetConfirm.disabled = true;
  try {
    const result = await window.petApi.clearMemory(forgetPackId, forgetPhrase.value);
    if (!result?.ok) {
      if (!result?.errorKey && result?.error) throw new Error(result.error);
      const key = result?.errorKey || 'settings.data.clear_failed';
      const message = { key, params: result?.errorParams, fallback: () => result?.error !== key && result?.error };
      showStatus(message);
      paintStatus($("forget-status"), message);
      forgetConfirm.disabled = false;
      return;
    }
    closeForget();
    const notice = typeof result.notice === "string" && result.notice.trim() ? result.notice : "";
    showStatus(result.noticeKey ? { key: result.noticeKey, fallback: () => notice } : notice || { key: 'settings.data.clear_done' });
  } catch (err) {
    const message = String(err?.message || err);
    showStatus(message);
    paintStatus($("forget-status"), message);
    forgetConfirm.disabled = false;
  } finally {
    forgetPending = false;
  }
});


$("openPrivacy").addEventListener("click", () => window.petApi.openPrivacy().catch(error => showStatus(error)));
$("open-help-directory")?.addEventListener("click", async () => {
  const status = $("help-directory-status");
  paintStatus(status, "");
  try {
    await window.petApi.openHelpDirectory();
  } catch {
    paintStatus(status, { key: "support.open_failed" });
    if (status.hasAttribute("data-reveal-error") && document.activeElement === $("open-help-directory")) {
      status.scrollIntoView({ block: "nearest", behavior: "instant" });
    }
  }
});
$("exportDiagnostic").addEventListener("click", async () => {
  const button = $("exportDiagnostic");
  const status = $("diagnostic-status");
  button.disabled = true;
  paintStatus(status, { key: 'settings.diagnostic.preparing' });
  $("openDiagnosticFolder").hidden = true;
  try {
    const result = await window.petApi.exportDiagnostic();
    paintStatus(status, { key: result.cancelled ? 'settings.diagnostic.cancelled' : result.partial ? 'settings.diagnostic.partial' : 'settings.diagnostic.saved' });
    $("openDiagnosticFolder").hidden = !result.ok;
  } catch (_) {
    paintStatus(status, { key: 'settings.diagnostic.failed' });
  }
  finally { button.disabled = false; }
});
window.petApi.getDiagnosticStatus().then(last => {
  const status = $("diagnostic-status");
  if (!last || status.textContent) return;
  paintStatus(status, { key: last.partial ? 'settings.diagnostic.last_partial' : 'settings.diagnostic.last_saved' });
  $("openDiagnosticFolder").hidden = false;
}).catch(() => {});
$("openDiagnosticFolder").addEventListener("click", () => window.petApi.openDiagnosticFolder().catch(error => showStatus(error)));
