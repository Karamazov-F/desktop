(function () {
  "use strict";
  const gesture = window.createNestGesture(document.body, event => ({ x: event.screenX, y: event.screenY }));
  window.addEventListener("pointerdown", gesture.start);
  window.addEventListener("pointermove", gesture.move);
  window.addEventListener("pointerup", gesture.end);
  window.addEventListener("pointercancel", gesture.cancel);
  window.addEventListener("lostpointercapture", gesture.cancel);
  window.addEventListener("blur", () => gesture.cancel());
  window.addEventListener("beforeunload", () => gesture.cancel());
})();
