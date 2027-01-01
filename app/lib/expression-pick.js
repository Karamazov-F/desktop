(function (root) {
  // Relaxed expressions a put-down may show (docs/specs/expression-system.md section 5).
  const dropIds = Object.freeze(["tea", "melody", "rainbow", "sparkles"]);

  // Picks one id from `ids`, never the one shown last when another exists.
  // `random` is injectable for tests. Empty or invalid input falls back to `fallback`.
  function pickAvoidingLast(ids, last, random, fallback) {
    const list = Array.isArray(ids) ? ids.filter(id => typeof id === "string" && id) : [];
    if (!list.length) return fallback;
    const pool = list.length > 1 ? list.filter(id => id !== last) : list;
    const r = typeof random === "function" ? Number(random()) : Math.random();
    const index = Number.isFinite(r) ? Math.min(pool.length - 1, Math.max(0, Math.floor(r * pool.length))) : 0;
    return pool[index];
  }

  // One picker per surface; remembers the last pick so two drops in a row differ.
  // Called once at the moment of release, never while dragging.
  function createDropPicker(random, ids = dropIds) {
    let last = null;
    return () => (last = pickAvoidingLast(ids, last, random, "tea"));
  }

  const api = Object.freeze({ dropIds, pickAvoidingLast, createDropPicker });
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetExpressionPick = api;
})(globalThis);
