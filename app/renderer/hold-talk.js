/* Hold-to-talk. Listening starts on press. A release shorter than MIN_MS
   cancels; it does not run transcription or send. */
(function () {
  const MIN_MS = 500;

  function bind(button, hooks) {
    if (!button) return { cancel() {} };
    let gesture = null;
    let cancelledThrough = 0; // Main voice sessions increase monotonically.

    function clearGesture() {
      if (!gesture) return;
      gesture = null;
    }

    function onDown(e) {
      if (e.button !== 0 || gesture) return;
      e.preventDefault();
      gesture = { t: performance.now(), pointerId: e.pointerId };
      hooks.onDown?.();
      gesture.start = hooks.onListen?.();
      try {
        button.setPointerCapture(e.pointerId);
      } catch (_) {}
    }

    function onUp(e) {
      if (!gesture) return;
      if (e && e.pointerId != null && e.pointerId !== gesture.pointerId) return;
      const current = gesture;
      const elapsed = performance.now() - current.t;
      clearGesture();
      const release = result => {
        if (result?.ok === false || (result?.sessionId && result.sessionId <= cancelledThrough)) return;
        if (elapsed < MIN_MS) hooks.onTooShort?.(current.start);
        else hooks.onSend?.(current.start);
      };
      if (current.start?.then) Promise.resolve(current.start).then(release).catch(() => {});
      else release(current.start);
    }

    function onCancel(e) {
      if (!gesture || (e?.pointerId != null && e.pointerId !== gesture.pointerId)) return;
      clearGesture();
      hooks.onCancel?.();
    }

    button.addEventListener("pointerdown", onDown);
    button.addEventListener("pointerup", onUp);
    button.addEventListener("pointercancel", onCancel);
    button.addEventListener("lostpointercapture", onCancel);
    return { cancel: clearGesture, cancelSession(sessionId) {
      if (!Number.isInteger(sessionId) || sessionId <= 0) return;
      cancelledThrough = Math.max(cancelledThrough, sessionId);
      const current = gesture;
      if (!current) return;
      Promise.resolve(current.start).then(result => {
        if (gesture === current && result?.ok && result.sessionId <= cancelledThrough) clearGesture();
      }).catch(() => {});
    } };
  }

  window.PetHoldTalk = { bind, MIN_MS, get TOO_SHORT() { return window.PetI18n.t("voice.hold.prompt"); } };
})();
