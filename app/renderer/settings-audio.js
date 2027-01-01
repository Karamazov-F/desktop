/* Microphone setup is opt-in. Device enumeration does not request permission;
 * the short live level test never stores audio or reaches speech/model APIs. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory;
  else root.PetAudioSettings = { mount: factory };
})(typeof window !== "undefined" ? window : this, function mount({ document, navigator, window, save, initial = "" }) {
  const get = id => document.getElementById(id);
  const isModule = typeof module === "object" && module.exports;
  const { label } = isModule ? require("../lib/i18n") : window.PetI18n;
  const { renderStatus } = isModule ? require("../lib/user-errors") : window.PetUserErrors;
  const select = get("audioInputDeviceId"), refresh = get("audio-devices-refresh"), trial = get("audio-test"), meter = get("audio-level"), status = get("audio-status");
  let saved = initial || "", selecting = false, enumerating = false, requesting = false, generation = 0, stream = null, context = null, source = null, frame = null, timer = null;
  let statusKey;
  function setAudioStatus(key) {
    if (statusKey === key) return;
    statusKey = key;
    renderStatus(status, { key });
  }
  function option(value, text, key, params) {
    const node = document.createElement("option"); node.value = value;
    if (key) label(node, key, params);
    else node.textContent = text;
    return node;
  }
  function fill(devices = []) {
    const value = select.value || saved;
    select.replaceChildren(option("", "", "models.audio.default"));
    for (const [index, device] of devices.filter(device => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default").entries()) {
      select.appendChild(option(device.deviceId, device.label, device.label ? null : "models.audio.unnamed", { number: index + 1 }));
    }
    if (value && !devices.some(device => device.kind === "audioinput" && device.deviceId === value)) select.appendChild(option(value, "", "models.audio.unavailable_device"));
    select.value = value;
  }
  function sync(value) {
    if (selecting || document.activeElement === select) return;
    saved = value || "";
    const existing = [...(select.options || [])].some(node => node.value === saved);
    if (saved && !existing) select.appendChild(option(saved, "", "models.audio.unavailable_device"));
    select.value = saved;
  }
  function stop(message = "models.audio.ended") {
    generation++; requesting = false;
    if (timer != null) window.clearTimeout(timer);
    if (frame != null) window.cancelAnimationFrame(frame);
    timer = frame = null;
    if (stream) for (const track of stream.getTracks()) track.stop();
    stream = null;
    if (source) { try { source.disconnect(); } catch (_) {} source = null; }
    if (context) { Promise.resolve(context.close()).catch(() => {}); context = null; }
    meter.value = 0; label(trial, "models.audio.trial"); trial.disabled = false;
    if (message) setAudioStatus(message);
  }
  async function enumerate() {
    if (enumerating) return;
    enumerating = true; refresh.disabled = true;
    try {
      const rows = await navigator.mediaDevices.enumerateDevices(); fill(rows);
      setAudioStatus(rows.some(row => row.kind === "audioinput") ? "models.audio.refreshed" : "models.audio.none");
    } catch (_) { setAudioStatus("models.audio.list_failed"); }
    finally { enumerating = false; refresh.disabled = false; }
  }
  select.addEventListener("change", async () => {
    stop(""); selecting = true; const selected = select.value;
    try { await save({ audioInputDeviceId: selected }); saved = selected; setAudioStatus("models.audio.saved"); }
    catch (_) { if (select.value === selected) select.value = saved; setAudioStatus("models.audio.save_failed"); }
    finally { selecting = false; }
  });
  refresh.addEventListener("click", enumerate);
  trial.addEventListener("click", async () => {
    if (stream) { stop(); return; }
    stop(""); const serial = generation; requesting = true; trial.disabled = true; setAudioStatus("voice.input.opening");
    let opened;
    try {
      opened = await navigator.mediaDevices.getUserMedia({ video: false, audio: { echoCancellation: true, ...(select.value ? { deviceId: { exact: select.value } } : {}) } });
      if (serial !== generation) { opened.getTracks().forEach(track => track.stop()); return; }
      requesting = false; stream = opened;
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) throw new Error("AUDIO_CONTEXT_UNAVAILABLE");
      context = new Audio(); await context.resume();
      if (serial !== generation) return;
      const analyser = context.createAnalyser(); analyser.fftSize = 512;
      source = context.createMediaStreamSource(stream); source.connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      label(trial, "models.audio.stop"); trial.disabled = false;
      function paint() {
        if (serial !== generation) return;
        analyser.getByteTimeDomainData(samples);
        const rms = Math.sqrt(samples.reduce((sum, sample) => sum + ((sample - 128) / 128) ** 2, 0) / samples.length);
        meter.value = Math.min(1, rms * 3);
        // The next sample restores the trial message after a device callback.
        setAudioStatus("models.audio.recording");
        frame = window.requestAnimationFrame(paint);
      }
      paint(); timer = window.setTimeout(() => stop(), 5000);
    } catch (error) {
      if (opened && opened !== stream) opened.getTracks().forEach(track => track.stop());
      if (serial !== generation) return;
      stop("");
      setAudioStatus(error?.name === "NotAllowedError" ? "models.audio.denied"
        : ["NotFoundError", "OverconstrainedError"].includes(error?.name) ? "models.audio.device_unavailable"
        : "models.audio.start_failed");
    }
  });
  window.addEventListener("pagehide", () => stop(""));
  window.addEventListener("blur", () => { if (stream || requesting) stop("models.audio.blurred"); });
  document.addEventListener?.("visibilitychange", () => { if (document.hidden) stop(""); });
  fill(); sync(initial);
  const unsupported = !navigator.mediaDevices?.enumerateDevices || !navigator.mediaDevices?.getUserMedia;
  refresh.disabled = trial.disabled = unsupported;
  setAudioStatus(unsupported ? "models.audio.unsupported" : "models.audio.idle");
  return { sync, stop, enumerate };
});
