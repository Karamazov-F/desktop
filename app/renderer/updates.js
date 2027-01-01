(() => {
  "use strict";
  const api = window.petApi;
  const get = (id) => document.getElementById(`updates-${id}`);
  if (!document.getElementById("updates-panel")) return;
  let state = null, localBusy = false, localMessageKey = "", localError = false, disposed = false;
  let versions = [], versionsLoaded = false, versionsLoading = false, versionsToken = 0;
  let versionsMessageKey = "";
  // Portable build: no download/install; a newer version links its release page instead.
  const manual = () => state?.manualUpdate === true;
  const portable = () => state?.versionedPortable === true;
  const busy = () => localBusy || ["checking", "downloading", "verifying", "installing"].includes(state?.phase);
  const bytes = value => !Number.isFinite(value) ? "" : value > 0 && value < 1024 ? `${value} B` :
    value >= 1024 && value < 1048576 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1048576).toFixed(1)} MB`;
  const publishedDate = value => {
    const date = value ? new Date(value) : null;
    return date && Number.isFinite(date.getTime()) ? PetI18n.formatDate(date) : "";
  };
  let deferredVersion = null;
  let timelineItems = [];
  const selected = () => versions.find((entry) => entry.version === get("versions").value);
  const canSwitch = (entry) => Boolean(entry && state?.installSupported && entry.compatible && entry.canInstall && entry.direction !== "current" && !busy() && state.phase !== "downloaded");
  const PORTABLE_PHASE = { idle: "updates.portable_idle", available: "updates.portable_available" };
  const PHASE_KEYS = {
    idle: "updates.phase.idle", checking: "updates.phase.checking",
    available: "updates.phase.available", "not-available": "updates.phase.not_available",
    downloading: "updates.phase.downloading", downloaded: "updates.phase.downloaded",
    installing: "updates.phase.installing", error: "updates.phase.error",
  };
  const phaseText = () => manual() && PORTABLE_PHASE[state.phase]
    ? PetI18n.t(PORTABLE_PHASE[state.phase])
    : PetI18n.t(PHASE_KEYS[state?.phase] || "updates.phase.loading");

  function syncTimeline() {
    const current = get("versions").value;
    const isBusy = busy();
    for (const item of timelineItems) {
      const active = item.version === current;
      item.el.classList.toggle("is-selected", active);
      item.el.setAttribute("aria-pressed", String(active));
      item.el.disabled = isBusy;
    }
  }

  function renderTimeline() {
    const host = get("timeline");
    if (!host) return;
    timelineItems = [];
    host.hidden = !versions.length;
    if (!versions.length) {
      host.replaceChildren();
      return;
    }
    const items = versions.map((entry) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "updates-timeline-item";
      btn.classList.toggle("is-current", entry.direction === "current");
      btn.classList.toggle("is-blocked", entry.direction !== "current" && (!entry.compatible || !entry.canInstall));
      const ver = document.createElement("span");
      ver.className = "updates-timeline-ver";
      ver.textContent = entry.version;
      const dateSpan = document.createElement("span");
      dateSpan.className = "updates-timeline-date";
      dateSpan.textContent = publishedDate(entry.publishedAt);
      btn.append(ver, dateSpan);
      btn.addEventListener("click", () => {
        get("versions").value = entry.version;
        renderVersion();
      });
      timelineItems.push({ version: entry.version, el: btn, dateSpan, publishedAt: entry.publishedAt });
      return btn;
    });
    host.replaceChildren(...items);
    syncTimeline();
  }

  function renderVersion() {
    const entry = selected();
    get("switch").hidden = manual() || portable();
    get("switch").disabled = !canSwitch(entry);
    PetI18n.label(get("switch"), entry ? "settings.update.switch_version" : "settings.update.switch_release", { version: entry?.version });
    get("notes").textContent = selectReleaseNotes(entry?.notes, PetI18n.getLanguage());
    const date = publishedDate(entry?.publishedAt);
    get("date").textContent = date
      ? PetI18n.t("updates.version.published_at", { date })
      : entry ? PetI18n.t("updates.version.no_date") : "";
    const unsupportedReason = state?.unsupportedReasonKey ? PetI18n.t(state.unsupportedReasonKey) : state?.unsupportedReason;
    const reason = entry?.reasonKey ? PetI18n.t(entry.reasonKey) : entry?.reason;
    get("compatibility").textContent = !entry ? "" : portable() ? PetI18n.t("updates.portable.history")
      : !state?.installSupported ? unsupportedReason || PetI18n.t("updates.compat.unsupported_mode")
      : entry.direction === "current" ? PetI18n.t("updates.compat.current")
        : state?.phase === "downloaded" ? PetI18n.t("updates.compat.pending_install")
        : reason || PetI18n.t(entry.compatible && entry.canInstall ? "updates.compat.ready" : "updates.compat.blocked");
    const detail = get("detail-card");
    if (detail) {
      detail.hidden = !entry;
      detail.classList.toggle("is-current", entry?.direction === "current");
      detail.classList.toggle("is-switchable", canSwitch(entry));
      detail.classList.toggle("is-blocked", Boolean(entry && entry.direction !== "current" && !canSwitch(entry)));
    }
    syncTimeline();
  }

  const canOpenReleases = () => portable() && state.phase === "error" && !state.latestVersion && Boolean(state.latestPageUrl);

  function render() {
    PetI18n.label(get("current"), state?.currentVersion ? "settings.update.current_version" : "settings.update.current_unavailable", { version: state?.currentVersion });
    get("latest").hidden = !state?.latestVersion;
    get("latest").textContent = state?.latestVersion ? PetI18n.t("updates.latest_version", { version: state.latestVersion }) : "";
    get("target").hidden = !state?.targetVersion || !["downloading", "verifying", "downloaded", "installing"].includes(state.phase);
    get("target").textContent = state?.targetVersion ? PetI18n.t("updates.target_version", { version: state.targetVersion }) : "";
    const latestBlocked = state?.phase === "available" && state.latestCanInstall !== true;
    // Portable with a newer version it can't take (no zip, or can't read the data): the status
    // line already says why, and the "download and extract" explanation would mislead.
    const portableBlocked = manual() && state.phase === "available" && !state.latestPageUrl;
    get("support").hidden = portable() || !state || (state.installSupported && !latestBlocked) || portableBlocked;
    get("support").textContent = state?.installSupported
      ? PetI18n.t("updates.support.blocked")
      : (state?.unsupportedReasonKey ? PetI18n.t(state.unsupportedReasonKey) : state?.unsupportedReason) || PetI18n.t("updates.support.source_mode");
    const offer = portable() && state.phase === "available";
    const staged = portable() && state.phase === "downloaded";
    const deferred = staged && deferredVersion === state.targetVersion &&
      ["updates.portable.ready", "updates.portable.rollback_ready"].includes(state.messageI18n?.key);
    get("size").hidden = !offer || !Number.isFinite(state.downloadBytes);
    get("size").textContent = offer ? PetI18n.t(state.raisesSchema ? "updates.portable.size_schema" : "updates.portable.size",
      { size: bytes(state.downloadBytes) }) : "";
    const notes = offer ? selectReleaseNotes(state.releaseNotes, PetI18n.getLanguage()) : "";
    get("release-notes").hidden = !notes;
    get("release-notes").textContent = notes;
    get("auto-row").hidden = !portable();
    get("auto-download").checked = state?.autoDownload === true;
    get("auto-download").disabled = !portable() || busy();
    get("cancel").hidden = !(portable() && ["downloading", "verifying"].includes(state.phase));
    get("later").hidden = !staged || deferred;
    get("later").disabled = busy();
    get("ignore").hidden = !offer || state.ignoredVersion === state.latestVersion;
    get("ignore").disabled = busy();
    get("rollback").hidden = !portable() || !state.previous || state.phase === "installing";
    get("rollback").disabled = busy() && !["downloading", "verifying"].includes(state?.phase);
    if (portable() && state.previous) PetI18n.label(get("rollback"), "updates.portable.rollback_version", { version: state.previous });
    get("check").disabled = busy() || state?.phase === "downloaded";
    PetI18n.label(get("check"), state?.phase === "checking" ? "settings.update.checking" : "settings.update.check");
    get("download").hidden = manual() || state?.phase !== "available";
    get("download").disabled = busy() || !state?.installSupported || state?.latestCanInstall !== true || !state?.latestVersion;
    PetI18n.label(get("download"), state?.latestVersion ? "settings.update.download_version" : "settings.update.download", { version: state?.latestVersion });
    get("install").hidden = manual() || state?.phase !== "downloaded";
    get("install").disabled = busy() || !state?.installSupported;
    PetI18n.label(get("install"), portable() ? (state?.pendingKind === "manual" ? "updates.portable.restart_rollback" : "updates.portable.restart") : state?.targetVersion ? "settings.update.install_version" : "settings.update.install", { version: state?.targetVersion });
    const release = (portable() || (manual() && state.phase === "available")) && state.latestVersion && state.latestPageUrl;
    const releases = canOpenReleases();
    get("open-release").hidden = !release && !releases;
    get("open-release").disabled = busy();
    get("open-release").textContent = releases ? PetI18n.t("updates.portable_open_releases")
      : release ? PetI18n.t("updates.portable_open", { version: state.latestVersion }) : "";
    const backendMessage = state?.messageI18n ? PetI18n.t(state.messageI18n.key, state.messageI18n.params) : state?.message;
    get("message").textContent = (localMessageKey && PetI18n.t(localMessageKey)) || (deferred && PetI18n.t("updates.portable.deferred")) || backendMessage || phaseText();
    get("message").classList.toggle("is-error", localError || state?.phase === "error");
    get("progress-wrap").hidden = state?.phase !== "downloading";
    const percent = state?.progress?.percent;
    if (Number.isFinite(percent)) get("progress").value = Math.min(100, Math.max(0, percent));
    else get("progress").removeAttribute("value");
    const progress = state?.progress || {};
    get("progress-text").textContent = [Number.isFinite(percent) ? `${Math.round(percent)}%` : PetI18n.t("updates.phase.downloading"),
      Number.isFinite(progress.transferred) && Number.isFinite(progress.total) ? `${bytes(progress.transferred)} / ${bytes(progress.total)}` : "",
      Number.isFinite(progress.bytesPerSecond) ? PetI18n.t("updates.progress.speed", { size: bytes(progress.bytesPerSecond) }) : "",
      progress.source === "github" ? PetI18n.t("updates.portable.source_github")
        : progress.source === "bage-ai" ? PetI18n.t("updates.portable.source_primary") : ""].filter(Boolean).join(" · ");
    get("refresh-versions").disabled = versionsLoading || busy();
    get("versions").disabled = !versions.length || busy();
    get("versions-message").textContent = versionsMessageKey ? PetI18n.t(versionsMessageKey) : "";
    get("ignored").textContent = state?.ignoredVersion
      ? PetI18n.t("updates.ignored.version", { version: state.ignoredVersion })
      : PetI18n.t("updates.ignored.none");
    get("reset-ignored").disabled = busy() || !state?.ignoredVersion;
    get("backup-count").textContent = state
      ? PetI18n.t("updates.backup.count", { count: state.backupCount || 0 })
      : PetI18n.t("updates.backup.loading");
    get("open-backups").disabled = busy() || !state;
    get("delete-backups").disabled = busy() || !(state?.backupCount > 0);
    get("check").hidden = !state || Boolean(state.localOnly);
    get("history-open").hidden = !state;
    if (state?.localOnly) {
      for (const id of ["latest", "target", "support", "size", "release-notes", "auto-row", "cancel",
        "later", "ignore", "download", "install", "open-release", "history-card", "ignored", "reset-row"]) {
        get(id).hidden = true;
      }
    }
    if (state?.independent || state?.localOnly) {
      get("history-card").hidden = true;
      PetI18n.label(get("history-open"), "independent.backups");
      PetI18n.label(get("history-title"), "independent.backups");
      if (state.localOnly && !localMessageKey && !backendMessage && state.phase === "idle") {
        get("message").textContent = PetI18n.t("independent.offline");
      }
    }
    renderVersion();
  }

  function applySnapshot(next) {
    if (disposed || !next || !Number.isFinite(next.revision) || (state && next.revision < state.revision)) return;
    state = next;
    localMessageKey = ""; localError = false;
    render();
  }

  async function run(operation, duringDownload = false) {
    if ((!duringDownload && busy()) || disposed) return;
    const revisionAtStart = state?.revision ?? -1;
    localBusy = true; localMessageKey = ""; localError = false; render();
    try {
      const result = await operation();
      if (disposed) return;
      if (result?.canceled) localMessageKey = "updates.op.canceled";
      else applySnapshot(result);
    } catch (_) {
      if (!disposed) {
        localMessageKey = state?.revision > revisionAtStart && state.message ? "" : "updates.op.failed";
        localError = true;
      }
    } finally {
      localBusy = false;
      if (!disposed) render();
    }
  }

  async function loadVersions() {
    if (!state) await initialStatus;
    if (!state || state.independent || state.localOnly || versionsLoading || disposed) return;
    const token = ++versionsToken;
    versionsLoading = true; versionsMessageKey = "updates.versions.loading"; render();
    try {
      const entries = await api.updateVersions();
      if (disposed || token !== versionsToken) return;
      const previous = get("versions").value;
      versions = Array.isArray(entries) ? entries : [];
      versionsLoaded = true;
      get("versions").replaceChildren();
      for (const entry of versions) {
        const option = document.createElement("option");
        option.value = entry.version;
        if (entry.direction === "current") PetI18n.label(option, "updates.versions.current_option", { version: entry.version });
        else option.textContent = entry.version;
        get("versions").append(option);
      }
      get("versions").value = versions.some((entry) => entry.version === previous) ? previous : versions[0]?.version || "";
      versionsMessageKey = versions.length ? "" : "updates.versions.empty";
      renderTimeline();
    } catch (_) {
      if (!disposed && token === versionsToken) versionsMessageKey = "updates.versions.failed";
    } finally {
      versionsLoading = false;
      if (!disposed) render();
    }
  }

  get("check").addEventListener("click", () => run(() => api.updateCheck()));
  get("download").addEventListener("click", () => {
    if (state?.phase === "available" && state.installSupported && state.latestCanInstall === true && state.latestVersion) return run(() => api.updateDownload(state.latestVersion));
  });
  get("open-release").addEventListener("click", () => {
    if (canOpenReleases()) return run(() => api.updateOpenReleases());
    if (state?.latestPageUrl && state?.latestVersion) return run(() => api.updateOpenRelease(state.latestVersion));
  });
  get("install").addEventListener("click", () => {
    if (state?.phase === "downloaded" && state.installSupported) return run(() => api.updateInstall());
  });
  get("cancel").addEventListener("click", () => run(() => api.updateCancelDownload(), true));
  get("later").addEventListener("click", () => { deferredVersion = state?.targetVersion; render(); });
  get("ignore").addEventListener("click", () => run(() => api.updateIgnoreAvailable(state.latestVersion)));
  get("rollback").addEventListener("click", () => run(() => api.updateRollback(), true));
  get("auto-download").addEventListener("change", event => {
    const value = event.target.checked;
    return run(() => api.updateAutoDownload(value));
  });
  get("switch").addEventListener("click", () => {
    const entry = selected();
    if (canSwitch(entry)) return run(() => api.updateDownload(entry.version));
  });
  get("history").addEventListener("settings-subpage", () => {
    if (!get("history").hidden && !versionsLoaded) return loadVersions();
  });
  get("refresh-versions").addEventListener("click", loadVersions);
  get("versions").addEventListener("change", renderVersion);
  get("reset-ignored").addEventListener("click", () => { if (state?.ignoredVersion) return run(() => api.updateResetIgnored()); });
  get("open-backups").addEventListener("click", () => run(() => api.updateOpenBackups()));
  get("delete-backups").addEventListener("click", () => { if (state?.backupCount > 0) return run(() => api.updateDeleteBackups()); });
  const unsubscribe = api.onUpdateStatus(applySnapshot);
  const initialStatus = api.updateStatus().then(applySnapshot).catch(() => {
    if (!disposed) { localMessageKey = "updates.status.failed"; localError = true; render(); }
  });
  window.addEventListener("pet-language", () => {
    if (disposed) return;
    for (const item of timelineItems) item.dateSpan.textContent = publishedDate(item.publishedAt);
    render();
  });
  window.addEventListener("unload", () => { disposed = true; versionsToken++; unsubscribe?.(); }, { once: true });
  render();
})();
