// Both desktop surfaces forward the same gesture, starting from a real press.
window.createNestGesture = function (surface, screenPoint) {
  let pointer, gestures = 0, frame = 0, clock = false;
  const send = window.petApi.nestPointer;

  function tick() {
    frame = 0;
    if (!clock) return;
    send(pointer?.point ? { type: "frame", gesture: pointer.gesture, ...pointer.point } : { type: "frame" });
    frame = requestAnimationFrame(tick);
  }
  window.petApi.onNestFrameClock(on => {
    clock = on;
    if (on && !frame) frame = requestAnimationFrame(tick);
    if (!on && frame) { cancelAnimationFrame(frame); frame = 0; }
  });

  function finish(event, type) {
    if (!pointer || (event && pointer.id !== event.pointerId)) return false;
    const { id, gesture } = pointer;
    pointer = null;
    if (gesture) send({ type, gesture, ...(type === "end" && screenPoint(event)) });
    if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id);
    return true;
  }

  return {
    start(event) {
      if (event.button !== 0 || event.isPrimary === false) return;
      finish(null, "cancel");
      pointer = { id: event.pointerId, kind: event.pointerType, start: screenPoint(event) };
      try { surface.setPointerCapture(pointer.id); } catch {}
    },
    move(event) {
      if (!pointer || pointer.id !== event.pointerId) return false;
      if (pointer.gesture && pointer.kind === "mouse") return true;
      const point = screenPoint(event);
      if (!pointer.gesture) {
        if (Math.hypot(point.x - pointer.start.x, point.y - pointer.start.y) < 4) return true;
        pointer.gesture = ++gestures;
        send({ type: "start", startX: pointer.start.x, startY: pointer.start.y,
          pointerType: pointer.kind, gesture: pointer.gesture });
      }
      if (pointer.kind !== "mouse") pointer.point = point;
      return true;
    },
    end(event) { return event.button === 0 && finish(event, "end"); },
    cancel(event) { return finish(event, "cancel"); },
    get capturing() { return pointer && surface.hasPointerCapture(pointer.id); },
  };
};
