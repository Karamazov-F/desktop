// ACK after actual paint; the main process independently checks window,
// current role/session and fullscreen visibility.
(() => {
  const leases = new Map();
  function release(proof) { leases.get(proof?.id)?.(); }
  function queue(proof, isLive) {
    if (!proof?.id || !window.petApi?.holdChatPresentation) return;
    release(proof); let timer, stopped = false;
    const stop = () => { stopped = true; clearTimeout(timer); if (leases.get(proof.id) === stop) leases.delete(proof.id); };
    const pulse = () => {
      if (stopped || !isLive() || document.hidden) { stop(); return; }
      Promise.resolve(window.petApi.holdChatPresentation(proof)).then(result => { if (!result?.ok) stop(); }).catch(stop);
      timer = setTimeout(pulse, 10000);
    };
    leases.set(proof.id, stop); pulse();
  }
  // Only painted content inside the client scrollport counts, not its enclosing box.
  function contentVisible(scrollRoot, text, extras) {
    const root = scrollRoot.getBoundingClientRect(), left = root.left + (scrollRoot.clientLeft || 0), top = root.top + (scrollRoot.clientTop || 0);
    const hit = box => box.right > Math.max(left, 0) && box.left < Math.min(root.right, left + (scrollRoot.clientWidth ?? root.width), innerWidth) &&
      box.bottom > Math.max(top, 0) && box.top < Math.min(root.bottom, top + scrollRoot.clientHeight, innerHeight) && box.right > box.left && box.bottom > box.top;
    const painted = node => {
      if (!node || node.hidden || (!node.textContent && node.className !== "daily-card")) return false;
      const clip = { left: Math.max(left, 0), top: Math.max(top, 0),
        right: Math.min(root.right, left + (scrollRoot.clientWidth ?? root.width), innerWidth),
        bottom: Math.min(root.bottom, top + scrollRoot.clientHeight, innerHeight) };
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent), x = /^(auto|scroll|hidden|clip|overlay)$/.test(style.overflowX), y = /^(auto|scroll|hidden|clip|overlay)$/.test(style.overflowY);
        if (!x && !y) continue;
        const box = parent.getBoundingClientRect(), px = box.left + (parent.clientLeft || 0), py = box.top + (parent.clientTop || 0);
        if (x) { clip.left = Math.max(clip.left, px); clip.right = Math.min(clip.right, px + parent.clientWidth); }
        if (y) { clip.top = Math.max(clip.top, py); clip.bottom = Math.min(clip.bottom, py + parent.clientHeight); }
      }
      const range = document.createRange(); range.selectNodeContents(node);
      return Array.from(range.getClientRects()).some(box => Math.min(box.right, clip.right) > Math.max(box.left, clip.left) &&
        Math.min(box.bottom, clip.bottom) > Math.max(box.top, clip.top));
    };
    return painted(text) || (!extras.hidden && hit(extras.getBoundingClientRect()) &&
      Array.from(extras.querySelectorAll(".daily-card,.daily-reading,.reply-option-label")).some(painted));
  }
  function ack(proof, row, scrollRoot, isCurrent = () => true, ready = () => true) {
    if (!proof || !window.petApi?.acknowledgeChatPresentation) return;
    let observer, timer, finished = false;
    const stop = () => { finished = true; observer?.disconnect(); if (timer) clearTimeout(timer); };
    const visible = () => {
      if (document.hidden || document.visibilityState === "hidden") return false;
      if (!row) return true;
      if (!row.isConnected) return false;
      const box = row.getBoundingClientRect(), root = scrollRoot.getBoundingClientRect();
      return box.bottom > Math.max(root.top, 0) && box.top < Math.min(root.bottom, innerHeight) &&
        box.right > Math.max(root.left, 0) && box.left < Math.min(root.right, innerWidth);
    };
    const check = () => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (finished) return;
      if (!isCurrent()) { stop(); return; }
      if (document.hidden || document.visibilityState === "hidden") { if (!row) stop(); return; }
      if (!ready()) { check(); return; }
      if (!visible()) return;
      stop(); release(proof);
      window.petApi.acknowledgeChatPresentation(proof).catch(error => console.warn("回复展示确认未完成", error)); // i18n-keep: 开发日志
    }));
    // Appending below a scrolled-up history is not presentation. Observe the
    // actual reply row, without forcing the user's scroll position.
    if (row) {
      observer = new IntersectionObserver(check, { root: scrollRoot });
      observer.observe(row);
      timer = setTimeout(stop, 30000);
    }
    check();
  }
  window.PetChatPresentation = { ack, queue, contentVisible, cancelQueued() { for (const stop of [...leases.values()]) stop(); } };
})();
