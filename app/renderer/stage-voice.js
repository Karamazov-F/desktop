(function () {
  "use strict";
  const { t } = window.PetI18n;
  /**
   * Hold-to-talk recording for the stage: the page the pet is drawn in records
   * the microphone when main asks (hotkey, quick mic button) and sends the audio
   * for recognition, as the old pet page does. Problems are said through the
   * same notice path as every other short notice (float-text → dialogue layer).
   * A dot by the pet's feet shows that it is listening.
   */
  const api = window.petApi, mic = window.PetMicSession.create();
  const dot = document.getElementById("stage-listen-dot");
  const currentLayout = () => typeof layout !== "undefined" ? layout : null;
  let follow = 0, present = true, spaceEpoch = -1;

  function placeDot() {
    const box = currentLayout();
    if (!box) return;
    dot.style.left = `${Math.round(box.left + box.width * 0.75)}px`;
    dot.style.top = `${Math.round(box.top + box.height - 12)}px`;
  }
  function setListening(on) {
    on = on && present;
    dot.classList.toggle("on", on);
    cancelAnimationFrame(follow);
    follow = 0;
    if (!on) return;
    const tick = () => { placeDot(); follow = requestAnimationFrame(tick); };
    tick();
  }
  const say = text => api.floatText(text);
  const recordOf = payload => (payload && typeof payload === "object" ? { cmd: payload.cmd, sessionId: payload.sessionId } : { cmd: payload, sessionId: undefined });

  async function discard(sessionId) {
    const rec = mic.markCancel(sessionId);
    if (rec === undefined) return;
    setListening(false);
    if (rec) { try { await rec.stop(false); } catch (_) {} }
  }

  async function start(sessionId) {
    const mine = mic.begin(sessionId);
    const rec = window.PetPcm.create(() => {
      if (!mic.isCurrent(mine)) return;
      api.voiceStop(sessionId, true).catch(async error => {
        await discard(sessionId);
        await problem(error, sessionId, "errors.voice.process_failed");
      });
    });
    try { await rec.start(); }
    catch (error) { try { await rec.stop(false); } catch (_) {} throw error; }
    if (!mic.accept(mine, rec)) {
      try { await rec.stop(false); } catch (_) {}
      try { await api.voiceCancel?.(sessionId); } catch (_) {}
      return;
    }
    let ready;
    try { ready = await api.voiceReady?.(sessionId); }
    catch (error) { await discard(sessionId); throw error; }
    if (!mic.isCurrent(mine)) return;
    if (ready?.ok === false) { await discard(sessionId); return; }
    setListening(true);
  }

  async function stopAndSend(sessionId) {
    const rec = mic.markStop(sessionId);
    if (rec === undefined) return;
    setListening(false);
    const cancel = async () => { try { await api.voiceCancel?.(sessionId); } catch (_) {} };
    if (!rec) { await cancel(); say(t("errors.mic.slow")); return; }
    let audio;
    try { audio = await rec.stop(true); }
    catch (error) { console.error(error); await cancel(); say(t("errors.voice.process_failed")); return; }
    let result;
    try { result = await api.transcribeAudio(audio, "audio/wav", false, sessionId); }
    catch (error) { console.error(error); await cancel(); say(t("errors.voice.process_failed")); return; }
    if (result && result.ok === false && result.error === "too-short") say(t("errors.voice.too_early"));
  }

  async function problem(error, sessionId, fallback) {
    console.error(error);
    Promise.resolve(api.reportVoiceError?.(`${error?.name || "Error"}: ${error?.message || error}`)).catch(console.error);
    let ignored = false;
    try { ignored = Boolean((await api.voiceCancel?.(sessionId))?.ignored); } catch (cancelError) { console.error(cancelError); }
    if (ignored) return;
    say(window.PetUserErrors?.micFailureMessage?.(error) || t(fallback));
  }

  api.onVoiceRecord?.(async payload => {
    const { cmd, sessionId } = recordOf(payload);
    try {
      if (cmd === "start") await start(sessionId);
      if (cmd === "stop") await stopAndSend(sessionId);
      if (cmd === "cancel") await discard(sessionId);
    } catch (error) {
      await discard(sessionId);
      await problem(error, sessionId, "errors.mic.open");
    }
  });
  api.onVoiceState?.(state => {
    window.PetVoicePresent.presentVoiceState(state, { setListenDot: setListening, floatText: say });
  });
  // A hidden stage is not listening: the dot goes with it (the recording itself is main's to cancel).
  api.onStageVisibility?.(visible => { if (!visible) setListening(false); });
  api.onPetSpaceChanged?.(next => {
    if (!Number.isSafeInteger(next?.epoch) || next.epoch < spaceEpoch || typeof next.presence !== "boolean") return;
    spaceEpoch = next.epoch; present = next.presence;
    if (!present) setListening(false);
  });
})();
