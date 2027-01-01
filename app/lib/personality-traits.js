(function (root, factory) {
  const isNode = typeof module === "object" && module.exports;
  const i18n = isNode ? require("./i18n") : root.PetI18n || null;
  const api = factory(i18n);
  if (isNode) module.exports = api;
  else root.PersonalityTraits = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (i18n) {
  "use strict";

  const DISPLAY_SLOTS = 4;
  const MAX_SELECTED = 4;
  const MAX_POOL_SIZE = 32;
  const MAX_LABEL_LENGTH = 16;
  const MAX_PROMPT_LENGTH = 120;
  const TRAIT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

  function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  function isValidTraitId(id) {
    return typeof id === "string" && TRAIT_ID_PATTERN.test(id);
  }

  function translateError(key, params, fallback) {
    if (typeof params === "string") {
      fallback = params;
      params = undefined;
    }
    if (i18n?.tOr) return i18n.tOr(key, params, fallback);
    const translated = i18n?.t?.(key, params);
    if (translated && translated !== key) return translated;
    return fallback.replace(/\{(\w+)\}/g, (token, name) => params?.[name] ?? token);
  }

  function validateLocalizedField(value, maxLength, errorKey, fallback) {
    if (!isPlainObject(value)) {
      throw new Error(translateError(errorKey, fallback));
    }
    for (const reqLang of ["zh", "en"]) {
      if (typeof value[reqLang] !== "string") {
        throw new Error(translateError(errorKey, fallback));
      }
      const trimmed = value[reqLang].trim();
      const len = Array.from(trimmed).length;
      if (len < 1 || len > maxLength) {
        throw new Error(translateError(errorKey, fallback));
      }
    }
    const out = {};
    for (const [lang, text] of Object.entries(value)) {
      if (typeof lang !== "string" || !lang.trim() || typeof text !== "string") {
        throw new Error(translateError(errorKey, fallback));
      }
      const trimmed = text.trim();
      const len = Array.from(trimmed).length;
      if (len < 1 || len > maxLength) {
        throw new Error(translateError(errorKey, fallback));
      }
      out[lang.trim()] = trimmed;
    }
    return out;
  }

  function validateTraitPool(raw) {
    if (!Array.isArray(raw)) {
      throw new Error(translateError("pack.personality_trait_pool.array", "personalityTraitPool in pack.json must be a list"));
    }
    if (raw.length > MAX_POOL_SIZE) {
      throw new Error(translateError("pack.personality_trait_pool.limit", "personalityTraitPool in pack.json can have at most 32 items"));
    }
    const seen = new Set();
    const pool = [];
    for (const item of raw) {
      if (!isPlainObject(item)) {
        throw new Error(translateError("pack.personality_trait_pool.entry", "Invalid personalityTraitPool entry in pack.json"));
      }
      if (!isValidTraitId(item.id)) {
        throw new Error(translateError("pack.personality_trait_pool.id", "Invalid personalityTraitPool item id in pack.json"));
      }
      if (seen.has(item.id)) {
        throw new Error(translateError("pack.personality_trait_pool.duplicate", { id: item.id }, "Duplicate personalityTraitPool id in pack.json: {id}"));
      }
      seen.add(item.id);
      const label = validateLocalizedField(
        item.label,
        MAX_LABEL_LENGTH,
        "pack.personality_trait_pool.label",
        "personalityTraitPool label must have non-empty zh and en strings (1 to 16 characters)"
      );
      const prompt = validateLocalizedField(
        item.prompt,
        MAX_PROMPT_LENGTH,
        "pack.personality_trait_pool.prompt",
        "personalityTraitPool prompt must have non-empty zh and en strings (1 to 120 characters)"
      );
      pool.push({ id: item.id, label, prompt });
    }
    return pool;
  }

  function normalizeTraitIdList(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!isValidTraitId(item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out;
  }

  function normalizeSelectedTraitIds(raw, { pool = null, maxSelected = MAX_SELECTED, preserveDormant = false } = {}) {
    const deduped = normalizeTraitIdList(raw);
    const normalizedPool = Array.isArray(pool) && pool.length ? resolveTraitPool({ personalityTraitPool: pool }) : [];
    if (normalizedPool.length > 0) {
      const poolSet = new Set(normalizedPool.map((item) => item.id));
      let activeCount = 0;
      const out = [];
      for (const id of deduped) {
        if (poolSet.has(id)) {
          if (activeCount >= maxSelected) continue;
          activeCount++;
        }
        out.push(id);
      }
      return out;
    }
    if (preserveDormant) return deduped;
    return deduped.slice(0, maxSelected);
  }

  function readSelectedTraits(card, options = {}) {
    return normalizeSelectedTraitIds(card?.data?.extensions?.juzi?.selectedTraits, options);
  }

  function writeSelectedTraitsToExtensions(extensions, selectedIds, options = {}) {
    const next = isPlainObject(extensions) ? JSON.parse(JSON.stringify(extensions)) : {};
    const normalized = normalizeSelectedTraitIds(selectedIds, options);
    const juzi = isPlainObject(next.juzi) ? { ...next.juzi } : {};
    if (normalized.length > 0) {
      juzi.selectedTraits = normalized;
      next.juzi = juzi;
    } else {
      delete juzi.selectedTraits;
      if (Object.keys(juzi).length > 0) next.juzi = juzi;
      else delete next.juzi;
    }
    return next;
  }

  function resolveBoundPackForTraits(row, packs, fallbackResourceId = null) {
    if (!Array.isArray(packs) || !packs.length) return null;
    if (row?.resourcePackId) {
      return packs.find((pack) => pack && pack.id === row.resourcePackId) || null;
    }
    const targetId = fallbackResourceId || packs[0]?.id || null;
    return targetId ? (packs.find((pack) => pack && pack.id === targetId) || null) : null;
  }

  function pickLocalizedText(value, lang = i18n?.getLanguage?.() || "zh") {
    if (typeof value === "string") return value;
    if (!isPlainObject(value)) return "";
    const tag = String(lang || "zh").replace(/_/g, "-");
    const base = tag.split("-")[0].toLowerCase();
    for (const key of [tag, base, "zh", "en"]) {
      if (key && typeof value[key] === "string" && value[key].trim()) return value[key];
    }
    for (const text of Object.values(value)) {
      if (typeof text === "string" && text.trim()) return text;
    }
    return "";
  }

  function resolveTraitPool(pack) {
    const rawPool = pack?.personalityTraitPool;
    if (!Array.isArray(rawPool)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawPool) {
      if (!isPlainObject(item) || !isValidTraitId(item.id) || seen.has(item.id)) continue;
      if (!item.label || !item.prompt) continue;
      seen.add(item.id);
      out.push({ id: item.id, label: item.label, prompt: item.prompt });
    }
    return out;
  }

  function traitLabel(entry, lang = i18n?.getLanguage?.() || "zh") {
    if (!isPlainObject(entry)) return "";
    return pickLocalizedText(entry.label, lang) || entry.id || "";
  }

  function shuffle(items, random = Math.random) {
    const pool = [...items];
    for (let i = pool.length - 1; i > 0; i--) {
      const value = random();
      if (!(value >= 0 && value < 1)) {
        throw new Error("Invalid random source for personality traits.");
      }
      const j = Math.floor(value * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool;
  }

  /**
   * Sample up to `count` traits from `pool`, always placing matched selected IDs first
   * and filling remaining slots from unselected traits (avoiding `previousUnselectedIds` before cycling).
   */
  function sampleTraits({
    pool = [],
    selectedIds = [],
    previousUnselectedIds = [],
    currentSlots = null,
    count = DISPLAY_SLOTS,
    random = Math.random,
  } = {}) {
    const normalizedPool = resolveTraitPool({ personalityTraitPool: pool });
    if (!normalizedPool.length) {
      return { slots: [], seenUnselected: new Set(), canReroll: false };
    }
    const poolIds = normalizedPool.map((item) => item.id);
    const poolSet = new Set(poolIds);
    const slotCount = Math.min(count, poolIds.length);
    const validSelected = normalizeTraitIdList(selectedIds)
      .filter((id) => poolSet.has(id))
      .slice(0, Math.min(MAX_SELECTED, slotCount));
    const selectedSet = new Set(validSelected);
    const seenInput = new Set(Array.isArray(previousUnselectedIds) ? previousUnselectedIds : (previousUnselectedIds || []));
    const canReroll = poolIds.length > slotCount && validSelected.length < slotCount;

    if (!Array.isArray(currentSlots) || !currentSlots.length) {
      const remaining = shuffle(poolIds.filter((id) => !selectedSet.has(id)), random);
      const slots = [...validSelected, ...remaining.slice(0, slotCount - validSelected.length)];
      const seenUnselected = new Set(slots.filter((id) => !selectedSet.has(id)));
      return { slots, seenUnselected, canReroll };
    }

    const currentUnselectedSet = new Set(
      currentSlots.filter((id) => poolSet.has(id) && !selectedSet.has(id))
    );
    const needed = slotCount - validSelected.length;
    if (needed <= 0) {
      return { slots: [...validSelected], seenUnselected: seenInput, canReroll };
    }

    const nextSeen = new Set(seenInput);
    const freshPool = shuffle(
      poolIds.filter((id) => !selectedSet.has(id) && !currentUnselectedSet.has(id) && !nextSeen.has(id)),
      random
    );
    const picks = freshPool.slice(0, needed);

    if (picks.length < needed) {
      const alreadyPicked = new Set(picks);
      nextSeen.clear();
      for (const id of picks) nextSeen.add(id);
      const recycledPool = shuffle(
        poolIds.filter((id) => !selectedSet.has(id) && !currentUnselectedSet.has(id) && !alreadyPicked.has(id)),
        random
      );
      picks.push(...recycledPool.slice(0, needed - picks.length));
    }

    if (picks.length < needed) {
      const alreadyPicked = new Set(picks);
      const fallbackPool = shuffle(
        poolIds.filter((id) => !selectedSet.has(id) && !alreadyPicked.has(id)),
        random
      );
      picks.push(...fallbackPool.slice(0, needed - picks.length));
    }

    for (const picked of picks) nextSeen.add(picked);
    const slots = [...validSelected, ...picks];

    return { slots, seenUnselected: nextSeen, canReroll };
  }

  function resolveTraitPrompts(pack, { lang = i18n?.getLanguage?.() || "zh", clean = (v) => String(v || "") } = {}) {
    const pool = resolveTraitPool(pack);
    if (!pool.length) return [];
    const rawSelected = Array.isArray(pack?.selectedTraits)
      ? pack.selectedTraits
      : pack?.card?.data?.extensions?.juzi?.selectedTraits;
    const selectedIds = normalizeTraitIdList(rawSelected);
    if (!selectedIds.length) return [];
    const byId = new Map(pool.map((item) => [item.id, item]));
    const prompts = [];
    for (const id of selectedIds) {
      if (prompts.length >= MAX_SELECTED) break;
      const entry = byId.get(id);
      if (!entry) continue;
      const text = clean(pickLocalizedText(entry.prompt, lang)).trim();
      if (text) prompts.push(text);
    }
    return prompts;
  }

  function appendTraitPrompts(basePersonality, traitPrompts, lang = i18n?.getLanguage?.() || "zh") {
    const base = String(basePersonality || "");
    if (!Array.isArray(traitPrompts) || !traitPrompts.length) return base;
    const isEn = String(lang || "zh").toLowerCase().startsWith("en");
    const joined = traitPrompts.join(isEn ? "; " : "；");
    if (!base) return joined;
    if (/[。！？；\s]$/.test(base)) return `${base}${joined}`;
    if (/[.!?;]$/.test(base)) return `${base}${isEn ? " " : ""}${joined}`;
    return `${base}${isEn ? ". " : "。"}${joined}`;
  }

  return {
    DISPLAY_SLOTS,
    MAX_SELECTED,
    MAX_POOL_SIZE,
    MAX_LABEL_LENGTH,
    MAX_PROMPT_LENGTH,
    TRAIT_ID_PATTERN,
    isValidTraitId,
    validateTraitPool,
    normalizeTraitIdList,
    normalizeSelectedTraitIds,
    readSelectedTraits,
    writeSelectedTraitsToExtensions,
    resolveBoundPackForTraits,
    pickLocalizedText,
    resolveTraitPool,
    traitLabel,
    sampleTraits,
    resolveTraitPrompts,
    appendTraitPrompts,
  };
});
