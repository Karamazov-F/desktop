/* Long notes are measured by the real renderer, never by a character cap.
   The complete value remains intact; only its presentation is progressive. */
(function (root) {
  function graphemes(text) {
    const value = String(text || "");
    if (typeof Intl.Segmenter === "function") {
      return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value), part => part.segment);
    }
    return Array.from(value);
  }

  function create({ element, schedule = setTimeout, cancel = clearTimeout, intervalMs = 35 }) {
    let timer = null;
    let token = 0;
    let parts = [];
    let index = 0;
    let paused = false;
    let complete = null;
    let followTail = true;
    function clear() {
      token += 1;
      if (timer !== null) cancel(timer);
      timer = null;
      parts = [];
      index = 0;
      paused = false;
      complete = null;
      followTail = true;
      element.setAttribute?.("aria-busy", "false");
    }
    function follow() { if (followTail) element.scrollTop = element.scrollHeight; }
    function step(mine) {
      if (mine !== token || paused) return;
      timer = null;
      element.textContent += parts[index++] || "";
      follow();
      if (index < parts.length) timer = schedule(() => step(mine), intervalMs);
      else {
        parts = [];
        element.setAttribute?.("aria-busy", "false");
        const done = complete;
        complete = null;
        done?.();
      }
    }
    function show(text, { reducedMotion = false, onComplete } = {}) {
      clear();
      const value = String(text || "");
      element.textContent = value;
      element.scrollTop = 0;
      const overflowing = element.scrollHeight > element.clientHeight + 1;
      if (!overflowing || reducedMotion) {
        onComplete?.();
        return overflowing;
      }
      parts = graphemes(value);
      complete = onComplete;
      element.textContent = "";
      element.setAttribute?.("aria-busy", "true");
      step(token);
      return true;
    }
    function pause() {
      paused = true;
      if (timer !== null) cancel(timer);
      timer = null;
    }
    function resume() {
      paused = false;
      if (parts.length && timer === null) {
        const mine = token;
        timer = schedule(() => step(mine), intervalMs);
      }
    }
    return { show, clear, pause, resume, setFollow(on) { followTail = Boolean(on); }, get typing() { return parts.length > 0; } };
  }
  const api = { graphemes, create };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetNoteTypewriter = api;
})(globalThis);
