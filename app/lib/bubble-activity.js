/* Same-host ephemeral activity; no dialogue, history or receipts.
 * 参照 Coopanion v0.2.7 的行为；独立实现600/1200/200ms仲裁。 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PetBubbleActivity = factory();
})(globalThis, function () {
  "use strict";
  function create({ role, onChange, now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout }) {
    let owner = null, wanted = null, since = 0, shown = null, shownAt = 0, fadeAt = null, timer = null, epoch = 0;
    let voice = 0, voiceRole = null, retiredVoice = 0;
    const occupied = { current: false, pending: 0, listening: false }, retired = new Set();
    const key = value => JSON.stringify([value?.roleId, value?.version, value?.turn]);
    function stop() { epoch++; if (timer !== null) cancel(timer); timer = null; }
    function emit(value) {
      if (JSON.stringify(shown) === JSON.stringify(value)) return;
      shown = value; onChange(value);
    }
    function forget() {
      if (!owner) return;
      retired.add(key(owner)); if (retired.size > 64) retired.delete(retired.values().next().value);
    }
    function clear({ preserveListening = false } = {}) {
      forget(); stop(); owner = wanted = null; fadeAt = null;
      if (!preserveListening) { retiredVoice = voice; occupied.listening = false; }
      emit(null);
    }
    function update() {
      stop(); const t = now();
      if (owner && owner.roleId !== role()) { clear(); return; }
      const later = ms => {
        const mine = epoch;
        timer = schedule(() => { if (mine === epoch) { timer = null; update(); } }, ms);
      };
      if (occupied.current || occupied.pending || occupied.listening) { fadeAt = null; emit(null); return; }
      if (wanted && (!shown || shown.phase === "exiting" || shown.kind === wanted.kind && shown.text === wanted.text)) {
        if (wanted.kind === "think" && t - since < 600) { later(600 - (t - since)); return; }
        if (!shown || shown.phase === "exiting") shownAt = t;
        fadeAt = null; emit({ ...wanted, phase: "shown" }); return;
      }
      if (!shown) return;
      if (t - shownAt < 1200) { later(1200 - (t - shownAt)); return; }
      if (wanted) { shownAt = t; fadeAt = null; emit({ ...wanted, phase: "shown" }); return; }
      if (fadeAt === null) { fadeAt = t; emit({ ...shown, phase: "exiting" }); }
      if (t - fadeAt < 200) later(200 - (t - fadeAt)); else { fadeAt = null; emit(null); }
    }
    return {
      setActivity(next, value) {
        if (!next || next.turn == null || next.roleId !== role() || retired.has(key(next))) return false;
        if (key(next) !== key(owner)) { forget(); stop(); owner = { ...next }; wanted = null; fadeAt = null; emit(null); }
        if (wanted?.kind !== value.kind) since = now();
        wanted = { kind: value.kind, text: value.text }; update(); return true;
      },
      end(next) { if (!owner || key(next) !== key(owner)) return false; wanted = null; update(); return true; },
      setOccupied(value) { Object.assign(occupied, value); update(); },
      listen(value) {
        // Main clears voiceOwner before idle. Only the already tracked session may use that ownerless idle.
        const trackedIdle = value?.state === "idle" && value.sessionId === voice && voiceRole === role() && !value.owner;
        if (!value || (!trackedIdle && value.owner?.roleId !== role()) || !Number.isSafeInteger(value.sessionId) ||
            value.sessionId <= retiredVoice || value.sessionId < voice ||
            owner && value.owner?.version != null && owner.version != null && value.owner.version !== owner.version) return;
        voice = value.sessionId; voiceRole = role(); occupied.listening = value.state !== "idle"; update();
      },
      clear, get visible() { return Boolean(shown); },
    };
  }
  return { create };
});
