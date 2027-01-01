(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetPackChange = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  function resolvePackChange(payload) {
    if (payload && typeof payload === "object" && payload.id) {
      return { pack: payload, needsFetch: false };
    }
    return { pack: null, needsFetch: true, id: payload };
  }

  async function applyPackChange(payload, deps) {
    const resolved = resolvePackChange(payload);
    const pack = resolved.needsFetch ? await deps.setPack(resolved.id) : resolved.pack;
    if (pack && deps.loadPack) await deps.loadPack(pack);
    return pack;
  }

  return { resolvePackChange, applyPackChange };
});
