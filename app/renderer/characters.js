const t = (key, params) => PetI18n.t(key, params);
const $ = (id) => document.getElementById(id);
const textFields = [
  "name", "description", "personality", "scenario", "mes_example",
  "creator_notes", "system_prompt", "post_history_instructions", "creator", "character_version",
];
const AUTO_SIZE_FIELDS = [
  "description", "personality", "scenario", "mes_example",
  "system_prompt", "post_history_instructions", "creator_notes",
];
const INTERNAL_CARD_EXTENSIONS = ["juzi", "desktopPet", "desktop_pet"];
const NON_PERFORMANCE_ACTIONS = new Set([
  "idle", "blink", "sleep", "sit", "lie", "stand", "walk", "run", "trot", "@grab", "near", "approach", "return",
]);
const SAVE_DELAY_MS = 500;
const STAGE_READY_FRAMES = 8;
const STAGE_DECODE_SLICE = 4;
const STAGE_MAX_ACTION_CACHES = 2;
const BBOX_SAMPLE_SIZE = 128;
const BBOX_ALPHA_THRESHOLD = 20;
const NEUTRAL_A = "#F4F2EE";
const NEUTRAL_B = "#E9E5DF";
const TraitsApi = (typeof globalThis !== "undefined" && globalThis.PersonalityTraits)
  || (typeof window !== "undefined" && window.PersonalityTraits)
  || null;

let listing = { cards: [], packs: [], hiddenCards: [] };
let selectedId = null;
let loaded = null;
let loadedResourcePackId = null;
let originalTags = null;
let extensionsError = null;
let activeTraitPool = [];
let selectedTraits = [];
let savedSelectedTraits = [];
let traitSlots = [];
let seenUnselectedTraits = new Set();
let baseline = "";
let busy = false;
let refreshToken = 0;
let saveTimer = null;
let writing = false;
let savesInFlight = 0;
let saveChain = Promise.resolve();

let stageLoadToken = 0;
let stageActor = null;
let stageRafId = 0;
let stageResizeObserver = null;
const visualCache = new Map();
const derivedTintCache = new Map();

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

let statusTranslation = null;
const completedStatusKeys = new Set([
  "characters.saved", "characters.created", "characters.restored", "characters.imported",
  "characters.imported_named", "characters.removed_status", "characters.reset_status", "characters.cleared",
]);
function statusKey(key, params, bad = false) {
  status(t(key, params), bad, { key, params }, completedStatusKeys.has(key) ? "ok" : "info");
}
function workspaceSaveError(localized) {
  status(PetUserErrors.statusText(localized.key, localized.params), true, localized);
}
function status(message, bad = false, translation = null, tone = "info") {
  statusTranslation = translation;
  $("status").textContent = message;
  $("status").dataset.error = String(bad);
  $("status").dataset.tone = !message ? "" : bad ? "error" : tone;
  $("library-status").textContent = message;
  $("library-status").hidden = (Boolean(selectedId) && !listing.independent) || !message;
  $("library-status").dataset.error = String(bad);
  $("library-status").dataset.tone = $("status").dataset.tone;
}
function snapshot() {
  return JSON.stringify({
    fields: [...document.querySelectorAll("#editor input, #editor textarea, #editor select")].map((node) => node.value),
    traits: selectedTraits,
  });
}
function dirty() { return loaded && snapshot() !== baseline; }
function clearSaveTimer() {
  clearTimeout(saveTimer);
  saveTimer = null;
}

function findNodeByClass(root, className) {
  if (!root) return null;
  if (root.className === className || root.classList?.contains?.(className)) return root;
  for (const child of root.children || []) {
    const hit = findNodeByClass(child, className);
    if (hit) return hit;
  }
  return null;
}

function setEditorTitle(rawName) {
  const hasName = Boolean(String(rawName || "").trim());
  const title = $("editor-title");
  if (!title) return;
  title.textContent = hasName ? String(rawName) : t("characters.unnamed");
  title.classList.toggle("empty", !hasName);
}

function cardDisplayName(row) {
  return row?.unnamed || !row?.name ? t("characters.unnamed") : row.name;
}

function cacheCardName(row, name) {
  if (!row) return;
  row.name = name;
  row.unnamed = !name;
}

function syncLiveName(rawName) {
  const hasName = Boolean(String(rawName || "").trim());
  const displayName = hasName ? String(rawName) : t("characters.unnamed");
  setEditorTitle(rawName);
  const index = listing.cards.findIndex((item) => item.id === selectedId);
  const current = index >= 0 ? listing.cards[index] : null;
  cacheCardName(current, hasName ? String(rawName) : "");
  const dockItem = index >= 0 ? $("card-list")?.children?.[index] : null;
  if (dockItem) {
    dockItem.title = displayName;
    const nameEl = findNodeByClass(dockItem, "card-name");
    if (nameEl) nameEl.textContent = displayName;
  }
  if (current?.resettable && $("reset-description")) {
    $("reset-description").textContent = t("characters.reset_help", { name: displayName });
  }
}

function resizeTextarea(node) {
  if (!node || !node.style || typeof node.scrollHeight !== "number") return;
  node.style.height = "auto";
  const height = node.scrollHeight;
  if (height > 0) node.style.height = `${height + 2}px`;
}
function resizeAllTextareas() {
  for (const field of AUTO_SIZE_FIELDS) resizeTextarea($("field-" + field));
}

function isDrawerOpen() {
  const detail = $("character-detail");
  return Boolean(detail && detail.dataset && detail.dataset.view === "advanced");
}
function setDrawerOpen(open) {
  const detail = $("character-detail");
  if (!detail) return;
  const active = Boolean(open);
  detail.dataset.view = active ? "advanced" : "primary";
  const primary = $("primary-pane");
  const footer = $("card-footer");
  const drawerBar = $("drawer-bar");
  const tabsWrap = $("drawer-tabs-wrap");
  const drawer = $("advanced-drawer");
  if (primary) primary.hidden = active;
  if (footer) footer.hidden = active;
  if (drawerBar) drawerBar.hidden = !active;
  if (tabsWrap) tabsWrap.hidden = !active;
  if (drawer) drawer.hidden = !active;
  if (active) resizeAllTextareas();
  else {
    resizeTextarea($("field-description"));
    resizeTextarea($("field-personality"));
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  document.querySelector("main").inert = true;
  ++refreshToken;
  try { await flushSave(); await action(); }
  catch (error) { status(String(error.message || error), true); }
  finally { busy = false; document.querySelector("main").inert = false; }
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const hi = Math.max(r, g, b), lo = Math.min(r, g, b), d = hi - lo, l = (hi + lo) / 2;
  if (!d) return [0, 0, l];
  const h = hi === r ? ((g - b) / d + (g < b ? 6 : 0)) : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, d / (1 - Math.abs(2 * l - 1)), l];
}
function hslToHex(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const channel = n => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, "0");
  };
  return ("#" + channel(0) + channel(8) + channel(4)).toUpperCase();
}
function luminance(hex) {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
}
function contrastCaption(a) {
  const x = luminance(a), y = luminance("#57514B");
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function deriveTintFromRgba(data) {
  if (!data || !data.length) return null;
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255;
    if (alpha < 0.125) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    if (s < 0.12 || l < 0.08 || l > 0.96) continue;
    const weight = alpha * s;
    const bin = bins[Math.floor(h / 15) % 24];
    bin.weight += weight; bin.r += r * weight; bin.g += g * weight; bin.b += b * weight;
  }
  const dominant = bins.reduce((best, bin) => bin.weight > best.weight ? bin : best, bins[0]);
  if (!dominant.weight) return null;
  const [h, sourceS] = rgbToHsl(dominant.r / dominant.weight, dominant.g / dominant.weight, dominant.b / dominant.weight);
  const warm = Math.max(0, Math.cos((h - 30) * Math.PI / 180));
  const s = Math.max(0.24, Math.min(0.76, sourceS * 0.88));
  const color = l => {
    let hex = hslToHex(h, s, l);
    while (contrastCaption(hex) < 4.5 && l < 1) { l = Math.min(1, l + 0.005); hex = hslToHex(h, s, l); }
    return hex;
  };
  return { a: color(0.955 - 0.016 * warm), b: color(0.905 - 0.036 * warm), tile: color(0.928 - 0.024 * warm) };
}
function isNeutralTint(tint) {
  return !tint || (tint.a === NEUTRAL_A && tint.b === NEUTRAL_B);
}
function inspectImageVisuals(img, url = "") {
  if (url && visualCache.has(url)) return visualCache.get(url);
  const fallback = {
    bbox: { minX: 0.1, maxX: 0.9, minY: 0.1, maxY: 0.92 },
    tint: null,
  };
  try {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return fallback;
    const k = BBOX_SAMPLE_SIZE / Math.max(w, h);
    const sw = Math.max(1, Math.round(w * k));
    const sh = Math.max(1, Math.round(h * k));
    const canvas = document.createElement("canvas");
    canvas.width = sw; canvas.height = sh;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return fallback;
    ctx.clearRect(0, 0, sw, sh);
    ctx.drawImage(img, 0, 0, sw, sh);
    const data = ctx.getImageData(0, 0, sw, sh).data;
    let minX = sw, maxX = -1, minY = sh, maxY = -1;
    for (let y = 0; y < sh; y++) {
      for (let x = 0; x < sw; x++) {
        if (data[(y * sw + x) * 4 + 3] > BBOX_ALPHA_THRESHOLD) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    const bbox = maxX < minX ? fallback.bbox : {
      minX: minX / sw,
      maxX: (maxX + 1) / sw,
      minY: minY / sh,
      maxY: (maxY + 1) / sh,
    };
    const tint = deriveTintFromRgba(data);
    const result = { bbox, tint };
    if (url) visualCache.set(url, result);
    return result;
  } catch (_) {
    return fallback;
  }
}

function applyThumbFraming(img, url) {
  if (!img || !img.style) return;
  const visuals = url ? visualCache.get(url) : null;
  if (!visuals?.bbox) return;
  const { minX, maxX, minY, maxY } = visuals.bbox;
  const visW = Math.max(0.18, maxX - minX);
  const visH = Math.max(0.18, maxY - minY);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const scale = Math.min(1.5, 0.82 / Math.max(visW, visH));
  const tx = (0.5 - cx) * 100;
  const ty = (0.5 - cy) * 100;
  img.style.transform = `translate(${tx.toFixed(1)}%, ${ty.toFixed(1)}%) scale(${scale.toFixed(2)})`;
}

function applyStageTint(entry, fallbackTint = null) {
  const editor = $("editor");
  if (!editor) return;
  const rawTint = entry?.tint;
  const cached = entry?.preview?.url ? derivedTintCache.get(entry.preview.url) : null;
  const tint = !isNeutralTint(rawTint) ? rawTint : (fallbackTint || cached || rawTint);
  editor.style.setProperty("--role-a", tint?.a || NEUTRAL_A);
  editor.style.setProperty("--role-b", tint?.b || NEUTRAL_B);
  editor.style.setProperty("--tile-bg", tint?.tile || "#ECE8E2");
}

function renderList() {
  $("card-list").replaceChildren();
  for (const row of listing.cards) {
    const item = document.createElement("button");
    item.type = "button"; item.className = "card-item"; item.dataset.action = "edit";
    item.dataset.selected = String(row.id === selectedId);
    item.setAttribute("aria-pressed", String(row.id === selectedId));
    item.title = cardDisplayName(row);
    item.addEventListener("click", () => run(() => refresh(row.id, { focus: true })));
    const preview = document.createElement("div"); preview.className = "character-preview";
    const rowTint = !isNeutralTint(row.tint) ? row.tint : (row.preview?.url && derivedTintCache.get(row.preview.url)) || row.tint;
    preview.style.setProperty("--tile-bg", rowTint?.tile || "#ECE8E2");
    if (row.preview?.available && row.preview.url) {
      const image = document.createElement("img"); image.src = row.preview.url; image.alt = "";
      image.dataset.defaultPreview = String(!row.resourcePackId);
      applyThumbFraming(image, row.preview.url);
      image.addEventListener("error", () => { preview.replaceChildren(); }); preview.append(image);
    }
    const info = document.createElement("div"); info.className = "character-info";
    const name = document.createElement("span"); name.className = "card-name";
    name.textContent = item.title; info.append(name);
    if (row.id === listing.activeId) {
      const using = document.createElement("span"); using.className = "using";
      using.textContent = t("characters.using"); info.append(using);
    }
    item.append(preview); item.append(info); $("card-list").append(item);
  }
  $("dock-divider").hidden = listing.cards.length === 0;
  $("removed-list").replaceChildren();
  for (const row of listing.hiddenCards || []) {
    const line = document.createElement("div"); line.className = "removed-item";
    const name = document.createElement("span"); name.textContent = cardDisplayName(row);
    const restore = document.createElement("button"); restore.type = "button"; restore.dataset.action = "restore";
    restore.textContent = t("characters.restore"); restore.setAttribute("aria-label", t("characters.restore_named", { name: name.textContent }));
    restore.addEventListener("click", () => run(async () => {
      await window.petApi.charactersRestore(row.id); await refresh(row.id, { focus: true }); statusKey("characters.restored");
    }));
    line.append(name); line.append(restore); $("removed-list").append(line);
  }
  $("removed-count").textContent = PetI18n.formatNumber(listing.hiddenCards?.length || 0);
  $("removed-roles").hidden = !listing.hiddenCards?.length;
  if (!listing.hiddenCards?.length) {
    $("removed-list").hidden = true;
    $("removed-toggle").setAttribute("aria-expanded", "false");
  }
  $("empty-hint").hidden = listing.cards.length > 0;
  $("resource-help").hidden = listing.packs.length > 0;
  const selected = listing.cards.find(row => row.id === selectedId);
  const isActive = Boolean(selected && selectedId === listing.activeId);
  const missingResource = Boolean(selected?.resourcePackId) && !listing.packs.some(pack => pack.id === selected.resourcePackId);
  $("delete-card").disabled = !selected?.deletable;
  $("delete-description").textContent = t(selected?.deletable ? "characters.remove_help" : "characters.remove_active");
  $("activate-card").disabled = !selected || isActive || missingResource;
  $("activate-card").hidden = !selected || isActive;
  $("activate-card").title = missingResource ? t("characters.missing_resource") : "";
  $("active-badge").hidden = !isActive;
  $("reset-row").hidden = !selected?.resettable;
  $("reset-card").disabled = !selected?.resettable;
  $("reset-description").textContent = t("characters.reset_help", { name: cardDisplayName(selected) });
}

function packCapabilityBadge(pack) {
  const caps = pack?.capabilities;
  if (caps?.desktop && caps?.wallpaper) return t("characters.badge_desktop_wallpaper");
  if (caps?.desktop) return t("characters.badge_desktop_only");
  if (caps?.wallpaper) return t("characters.support_wallpaper");
  return t("characters.badge_no_visual");
}

function syncPackCardSelection(selectedValue) {
  const list = $("pack-card-list");
  if (!list) return;
  for (const btn of list.children || []) {
    if (!btn.dataset || !btn.dataset.packId) continue;
    const active = btn.dataset.packId === selectedValue;
    btn.classList?.toggle("is-selected", active);
    btn.setAttribute?.("aria-pressed", String(active));
  }
}

function selectResourcePackFromCard(pack) {
  const select = $("resource-pack");
  if (!select || !pack?.id) return;
  const changed = select.value !== pack.id;
  if (changed) {
    select.value = pack.id;
    applyPackTraitPool(pack);
    scheduleSave();
  }
  syncPackCardSelection(pack.id);
  const current = listing.cards.find(item => item.id === selectedId);
  const previewEntry = {
    ...(current || {}),
    resourcePackId: pack.id,
    preview: pack.preview || current?.preview,
    capabilities: pack.capabilities || current?.capabilities,
    tint: (pack.preview?.url && derivedTintCache.get(pack.preview.url)) || current?.tint,
  };
  paintPreview(previewEntry);
}

function renderPackCards(selectedValue = $("resource-pack")?.value || "") {
  const list = $("pack-card-list");
  const picker = $("pack-picker-section");
  if (!list) return;
  list.replaceChildren();
  const packs = Array.isArray(listing.packs) ? listing.packs : [];
  const hasMissingSelected = Boolean(selectedValue) && !packs.some(pack => pack.id === selectedValue);
  if (picker) picker.hidden = packs.length === 0 && !hasMissingSelected;
  list.hidden = packs.length === 0 && !hasMissingSelected;
  for (const pack of packs) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "pack-card";
    card.dataset.packId = pack.id;
    const isSelected = pack.id === selectedValue;
    if (isSelected) card.classList.add("is-selected");
    card.setAttribute("aria-pressed", String(isSelected));
    card.title = pack.name || "";
    card.addEventListener("click", () => selectResourcePackFromCard(pack));

    const thumb = document.createElement("div");
    thumb.className = "pack-card-thumb";
    const tileTint = pack.preview?.url ? derivedTintCache.get(pack.preview.url) : null;
    if (tileTint?.tile) thumb.style.setProperty("--pack-tile-bg", tileTint.tile);
    if (pack.preview?.available && pack.preview.url) {
      const img = document.createElement("img");
      img.src = pack.preview.url;
      img.alt = "";
      applyThumbFraming(img, pack.preview.url);
      img.addEventListener("error", () => {
        const empty = document.createElement("span");
        empty.className = "pack-card-thumb-empty";
        thumb.replaceChildren(empty);
      });
      thumb.append(img);
    } else {
      const empty = document.createElement("span");
      empty.className = "pack-card-thumb-empty";
      thumb.append(empty);
    }

    const text = document.createElement("div");
    text.className = "pack-card-text";
    const name = document.createElement("span");
    name.className = "pack-card-name";
    name.textContent = pack.name || t("characters.unnamed");
    const meta = document.createElement("span");
    meta.className = "pack-card-meta";
    meta.textContent = packCapabilityBadge(pack);
    text.append(name);
    text.append(meta);
    card.append(thumb);
    card.append(text);
    list.append(card);
  }
  if (hasMissingSelected) {
    const missing = document.createElement("div");
    missing.className = "pack-card is-missing is-selected";
    const text = document.createElement("div");
    text.className = "pack-card-text";
    const title = document.createElement("span");
    title.className = "pack-card-name";
    title.textContent = t("characters.missing_resource");
    text.append(title);
    missing.append(text);
    list.append(missing);
  }
}

function resolveActiveTraitPool(row, packId) {
  if (!TraitsApi) return [];
  if (Array.isArray(row?.personalityTraitPool)) {
    return TraitsApi.resolveTraitPool({ personalityTraitPool: row.personalityTraitPool });
  }
  const pack = listing.packs.find((item) => item.id === packId);
  if (pack && pack.personalityTraitPool !== undefined) {
    return TraitsApi.resolveTraitPool(pack);
  }
  return TraitsApi.resolveTraitPool(null);
}

function applyPackTraitPool(pack) {
  if (!TraitsApi) return;
  activeTraitPool = pack && pack.personalityTraitPool !== undefined
    ? TraitsApi.resolveTraitPool(pack)
    : TraitsApi.resolveTraitPool(null);
  const sampled = TraitsApi.sampleTraits({ pool: activeTraitPool, selectedIds: selectedTraits });
  traitSlots = sampled.slots;
  seenUnselectedTraits = sampled.seenUnselected;
  renderTraitPills();
}

function renderTraitPills() {
  const section = $("traits-section");
  const list = $("trait-pill-list");
  const reroll = $("reroll-traits");
  if (!list) return;
  list.replaceChildren();
  if (!TraitsApi || !activeTraitPool.length) {
    if (section) section.hidden = true;
    if (reroll) reroll.disabled = true;
    return;
  }
  if (section) section.hidden = false;
  const byId = new Map(activeTraitPool.map((item) => [item.id, item]));
  const selectedSet = new Set(selectedTraits);
  const lang = typeof PetI18n?.getLanguage === "function" ? PetI18n.getLanguage() : "zh";
  for (const id of traitSlots) {
    const entry = byId.get(id);
    if (!entry) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "trait-pill";
    btn.dataset.traitId = id;
    const pressed = selectedSet.has(id);
    btn.classList?.toggle("is-selected", pressed);
    btn.setAttribute("aria-pressed", String(pressed));
    btn.textContent = TraitsApi.traitLabel(entry, lang);
    btn.addEventListener("click", () => toggleTrait(id));
    list.append(btn);
  }
  if (reroll) {
    const selectedInPool = selectedTraits.filter((id) => byId.has(id));
    const slotLimit = Math.min(TraitsApi.MAX_SELECTED, activeTraitPool.length);
    reroll.disabled = !loaded || activeTraitPool.length <= TraitsApi.DISPLAY_SLOTS || selectedInPool.length >= slotLimit;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatTagsField(value) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return "";
  return value.join("\n");
}

function parseTagsField(text) {
  return String(text || "")
    .split(/[\r\n,，、]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function offsetToLineColumn(text, offset) {
  const limit = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let column = 1;
  for (let i = 0; i < limit; i++) {
    const ch = text[i];
    if (ch === "\r") {
      if (i + 1 < limit && text[i + 1] === "\n") i++;
      line++;
      column = 1;
    } else if (ch === "\n") {
      line++;
      column = 1;
    } else {
      column++;
    }
  }
  return { line, column };
}

function findJsonErrorOffset(text) {
  const src = String(text ?? "");
  const len = src.length;
  let pos = 0;

  function skipWs() {
    while (pos < len) {
      const ch = src.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0A || ch === 0x0D) pos++;
      else break;
    }
  }

  function fail(at = pos) {
    throw { offset: at };
  }

  function scanString() {
    if (src[pos] !== '"') fail();
    pos++;
    while (pos < len) {
      const code = src.charCodeAt(pos);
      if (code === 0x22) { pos++; return; }
      if (code === 0x5C) {
        pos++;
        if (pos >= len) fail();
        const esc = src[pos];
        if (esc === '"' || esc === "\\" || esc === "/" || esc === "b" || esc === "f" || esc === "n" || esc === "r" || esc === "t") {
          pos++;
        } else if (esc === "u") {
          pos++;
          for (let k = 0; k < 4; k++) {
            if (pos >= len || !/[0-9a-fA-F]/.test(src[pos])) fail();
            pos++;
          }
        } else {
          fail();
        }
      } else if (code < 0x20) {
        fail();
      } else {
        pos++;
      }
    }
    fail();
  }

  function scanNumber() {
    if (src[pos] === "-") pos++;
    if (pos >= len) fail();
    if (src[pos] === "0") {
      pos++;
    } else if (src[pos] >= "1" && src[pos] <= "9") {
      while (pos < len && src[pos] >= "0" && src[pos] <= "9") pos++;
    } else {
      fail();
    }
    if (src[pos] === ".") {
      pos++;
      if (pos >= len || src[pos] < "0" || src[pos] > "9") fail();
      while (pos < len && src[pos] >= "0" && src[pos] <= "9") pos++;
    }
    if (src[pos] === "e" || src[pos] === "E") {
      pos++;
      if (src[pos] === "+" || src[pos] === "-") pos++;
      if (pos >= len || src[pos] < "0" || src[pos] > "9") fail();
      while (pos < len && src[pos] >= "0" && src[pos] <= "9") pos++;
    }
  }

  function scanKeyword(word) {
    for (let i = 0; i < word.length; i++) {
      if (pos >= len || src[pos] !== word[i]) fail();
      pos++;
    }
  }

  function scanObject() {
    pos++;
    skipWs();
    if (pos < len && src[pos] === "}") { pos++; return; }
    while (true) {
      skipWs();
      if (pos >= len || src[pos] !== '"') fail();
      scanString();
      skipWs();
      if (pos >= len || src[pos] !== ":") fail();
      pos++;
      scanValue();
      skipWs();
      if (pos >= len) fail();
      if (src[pos] === "}") { pos++; return; }
      if (src[pos] !== ",") fail();
      pos++;
    }
  }

  function scanArray() {
    pos++;
    skipWs();
    if (pos < len && src[pos] === "]") { pos++; return; }
    while (true) {
      scanValue();
      skipWs();
      if (pos >= len) fail();
      if (src[pos] === "]") { pos++; return; }
      if (src[pos] !== ",") fail();
      pos++;
    }
  }

  function scanValue() {
    skipWs();
    if (pos >= len) fail();
    const ch = src[pos];
    if (ch === "{") return scanObject();
    if (ch === "[") return scanArray();
    if (ch === '"') return scanString();
    if (ch === "t") return scanKeyword("true");
    if (ch === "f") return scanKeyword("false");
    if (ch === "n") return scanKeyword("null");
    if (ch === "-" || (ch >= "0" && ch <= "9")) return scanNumber();
    fail();
  }

  try {
    scanValue();
    skipWs();
    if (pos < len) fail();
    return null;
  } catch (err) {
    return typeof err?.offset === "number" ? err.offset : pos;
  }
}

function findJsonErrorLocation(text, error) {
  const offset = findJsonErrorOffset(text);
  if (typeof offset === "number") return offsetToLineColumn(String(text ?? ""), offset);
  const message = String(error?.message || "");
  const lineCol = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lineCol) return { line: Number(lineCol[1]), column: Number(lineCol[2]) };
  const posMatch = message.match(/position\s+(\d+)/i);
  if (posMatch) return offsetToLineColumn(String(text ?? ""), Number(posMatch[1]));
  return { line: 1, column: 1 };
}

function parseExtensionsField(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return { ok: true, value: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const { line, column } = findJsonErrorLocation(raw, error);
    return { ok: false, error: { kind: "syntax", line, column } };
  }
  if (!isPlainObject(parsed)) return { ok: false, error: { kind: "not_object" } };
  return { ok: true, value: parsed };
}

function renderExtensionsError() {
  const el = $("extensions-error");
  const input = $("field-extensions");
  if (!extensionsError) {
    if (el) {
      el.hidden = true;
      el.textContent = "";
    }
    if (input) {
      input.classList?.toggle("is-invalid", false);
      input.removeAttribute?.("aria-invalid");
    }
    return;
  }
  const message = extensionsError.kind === "not_object"
    ? t("characters.extensions_not_object")
    : t("characters.extensions_syntax_error", { line: extensionsError.line, column: extensionsError.column });
  if (el) {
    el.textContent = message;
    el.hidden = false;
  }
  if (input) {
    input.classList?.toggle("is-invalid", true);
    input.setAttribute?.("aria-invalid", "true");
  }
}

function setExtensionsError(err) {
  extensionsError = err || null;
  renderExtensionsError();
}

function editableExtensions(extensions) {
  const editable = isPlainObject(extensions) ? { ...extensions } : {};
  for (const key of INTERNAL_CARD_EXTENSIONS) delete editable[key];
  return editable;
}

function validateExtensionsField() {
  const result = parseExtensionsField($("field-extensions").value);
  setExtensionsError(result.ok ? null : result.error);
  return result;
}

function toggleTrait(id) {
  if (!loaded || !TraitsApi) return;
  const poolIds = new Set(activeTraitPool.map((item) => item.id));
  if (!poolIds.has(id)) return;
  const idx = selectedTraits.indexOf(id);
  if (idx >= 0) {
    selectedTraits = selectedTraits.filter((item) => item !== id);
  } else {
    const selectedInPool = selectedTraits.filter((item) => poolIds.has(item));
    if (selectedInPool.length >= Math.min(TraitsApi.MAX_SELECTED, activeTraitPool.length)) return;
    selectedTraits = [...selectedTraits, id];
  }
  renderTraitPills();
  scheduleSave();
}

function rerollTraitPills() {
  if (!loaded || !TraitsApi || activeTraitPool.length <= TraitsApi.DISPLAY_SLOTS) return;
  const poolIds = new Set(activeTraitPool.map((item) => item.id));
  const selectedInPool = selectedTraits.filter((id) => poolIds.has(id));
  if (selectedInPool.length >= TraitsApi.MAX_SELECTED) return;
  const next = TraitsApi.sampleTraits({
    pool: activeTraitPool,
    currentSlots: traitSlots,
    selectedIds: selectedInPool,
    previousUnselectedIds: seenUnselectedTraits,
  });
  traitSlots = next.slots;
  seenUnselectedTraits = next.seenUnselected;
  renderTraitPills();
}

function isInternalStageAction(id, packAnim = null) {
  const key = String(id || "").toLowerCase();
  if (!key || NON_PERFORMANCE_ACTIONS.has(key)) return true;
  if (/(?:^|_)(?:start|stop|enter|exit)(?:_|$)/i.test(key) || /^run_/i.test(key)) return true;
  if (window.PetCapabilityCatalog?.internalAction) {
    return window.PetCapabilityCatalog.internalAction(packAnim || {}, id);
  }
  return false;
}
function filterShowcasePerformances(actions, packAnim = null) {
  if (Array.isArray(packAnim?.performances)) {
    return packAnim.performances.filter(id => packAnim.states?.[id]?.frames?.length && !isInternalStageAction(id, packAnim));
  }
  if (!Array.isArray(actions)) return [];
  return [...new Set(actions.filter(id => id && !isInternalStageAction(id, packAnim)))];
}

function syncStageActionButtons(activeState) {
  const wrap = $(listing.independent ? "preview-actions" : "stage-actions");
  if (!wrap) return;
  for (const child of wrap.children || []) {
    const id = child.dataset?.actionPreview;
    child.classList?.toggle("is-active", Boolean(activeState && id === activeState));
  }
}

let previewRequest = 0;
function renderStageActions(entry, actor = stageActor) {
  const independent = Boolean(listing.independent);
  const wrap = $(independent ? "preview-actions" : "stage-actions");
  if (!wrap) return;
  wrap.replaceChildren();
  const packAnim = actor?.packAnim || null;
  const actions = filterShowcasePerformances(entry?.capabilities?.actions, packAnim);
  wrap.hidden = actions.length === 0;
  const hint = $("stage-hint");
  if (hint) hint.hidden = independent || actions.length === 0;
  if (independent) {
    ++previewRequest;
    $("independent-preview").hidden = wrap.hidden;
    $("preview-error").textContent = "";
  }
  const currentState = actor?.body?.state && actor.body.state !== "idle" ? actor.body.state : null;
  for (const actionId of independent ? actions : actions.slice(0, 6)) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "stage-action-chip";
    if (currentState === actionId) chip.classList.add("is-active");
    chip.dataset.actionPreview = String(actionId);
    chip.textContent = PetCapabilityCatalog.actionLabel(packAnim, actionId);
    chip.addEventListener("click", async () => {
      const request = ++previewRequest;
      if (independent) $("preview-error").textContent = "";
      const ok = await triggerStageAction(actionId);
      if (independent && request === previewRequest && !ok) $("preview-error").textContent = t("independent.book.replay_failed");
    });
    wrap.append(chip);
  }
}

function paintCapabilities(entry, actor = stageActor) {
  if (listing.independent) return;
  const caps = entry?.capabilities;
  const actions = Array.isArray(caps?.actions) ? caps.actions.filter(Boolean) : [];
  $("detail-capabilities").textContent = caps ? [
    caps.desktop ? t("characters.support_desktop") : null,
    caps.wallpaper ? t("characters.support_wallpaper") : null,
    actions.length ? t("characters.action_count", { count: PetI18n.formatNumber(actions.length) }) : null,
  ].filter(Boolean).join(" · ") : "";
  renderStageActions(entry, actor);
}

function loadFrameImage(url) {
  return new Promise((resolve, reject) => {
    if (typeof Image !== "function") { reject(new Error("no-image")); return; }
    const img = new Image();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if ((img.naturalWidth || img.width) > 0) resolve(img);
      else reject(new Error("empty-image"));
    };
    img.onload = () => {
      if (typeof img.decode === "function") img.decode().then(finish, finish);
      else finish();
    };
    img.onerror = () => {
      if (!settled) { settled = true; reject(new Error("frame-load-failed")); }
    };
    img.src = url;
  });
}

function releaseStageState(actor, stateName) {
  const list = actor?.frames?.[stateName];
  if (Array.isArray(list)) {
    for (const img of list) {
      if (img && img !== actor.staticImg) img.src = "";
    }
  }
  if (actor) {
    delete actor.frames[stateName];
    delete actor.loads[stateName];
    delete actor.used[stateName];
  }
}

function trimStageStates(actor) {
  if (!actor) return;
  const keep = actor.body ? actor.body.inUse(nowMs()) : new Set(["idle"]);
  keep.add("idle");
  const candidates = Object.keys(actor.frames)
    .filter(name => !keep.has(name))
    .sort((a, b) => (actor.used[a] || 0) - (actor.used[b] || 0));
  while (candidates.length > STAGE_MAX_ACTION_CACHES) {
    releaseStageState(actor, candidates.shift());
  }
}

function isActorCurrent(actor) {
  return Boolean(actor && stageActor === actor && actor.token === stageLoadToken);
}

function loadActorState(actor, stateName) {
  if (actor.loads[stateName]) {
    actor.used[stateName] = nowMs();
    return actor.loads[stateName];
  }
  const def = actor.packAnim?.states?.[stateName];
  const urls = Array.isArray(def?.frames) ? def.frames : [];
  if (!urls.length) {
    return { ready: Promise.resolve(false), done: Promise.resolve(false) };
  }
  const list = actor.frames[stateName] || (actor.frames[stateName] = []);
  actor.used[stateName] = nowMs();
  trimStageStates(actor);
  const readyCount = Math.min(STAGE_READY_FRAMES, urls.length);
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  const done = (async () => {
    try {
      for (let i = list.length; i < urls.length; i += STAGE_DECODE_SLICE) {
        if (!isActorCurrent(actor) || actor.frames[stateName] !== list) {
          markReady(false);
          return false;
        }
        const batch = await Promise.all(urls.slice(i, i + STAGE_DECODE_SLICE).map(loadFrameImage));
        if (!isActorCurrent(actor) || actor.frames[stateName] !== list) {
          for (const img of batch) if (img !== actor.staticImg) img.src = "";
          markReady(false);
          return false;
        }
        for (const img of batch) list.push(img);
        if (list.length >= readyCount) markReady(true);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      markReady(list.length >= readyCount);
      return true;
    } catch (_) {
      if (isActorCurrent(actor) && actor.frames[stateName] === list) {
        releaseStageState(actor, stateName);
        actor.body?.drop(stateName, nowMs());
      }
      markReady(false);
      return false;
    }
  })();
  actor.loads[stateName] = { ready, done };
  return actor.loads[stateName];
}

function stopStageRaf() {
  if (stageRafId && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(stageRafId);
  }
  stageRafId = 0;
}

function closeStageActor() {
  stopStageRaf();
  const old = stageActor;
  stageActor = null;
  if (!old) return;
  for (const name of Object.keys(old.frames || {})) releaseStageState(old, name);
  if (old.staticImg) old.staticImg.src = "";
}

function shouldKeepStageRaf(actor, look) {
  if (!actor?.body || !look) return false;
  if (look.hop) return true;
  if (look.state !== "idle") return true;
  const count = actor.packAnim?.states?.[look.state]?.frames?.length || 0;
  if (count > 1) return true;
  if (Math.abs((look.squash?.sx ?? 1) - 1) > 1e-3 || Math.abs((look.squash?.sy ?? 1) - 1) > 1e-3) return true;
  return false;
}

function paintStageFrame(now = nowMs(), force = false) {
  const actor = stageActor;
  const canvas = $("stage-canvas");
  const actorEl = $("stage-actor");
  if (!actor || !canvas || !actorEl || canvas.hidden || typeof canvas.getContext !== "function") return;
  const W = canvas.clientWidth || actorEl.clientWidth || 380;
  const H = canvas.clientHeight || actorEl.clientHeight || 320;
  if (W <= 0 || H <= 0) return;
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const pw = Math.max(1, Math.round(W * dpr));
  const ph = Math.max(1, Math.round(H * dpr));
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
    force = true;
  }

  const look = actor.body ? actor.body.sample(now) : null;
  let img = actor.staticImg;
  let frameIndex = 0;
  if (look) {
    const list = actor.frames[look.state];
    if (list?.length) {
      frameIndex = Math.min(look.frame, list.length - 1);
      img = list[frameIndex] || img;
    }
  }
  if (!img) return;

  const activeState = look?.state || "static";
  if (actor.shownState !== activeState) {
    actor.shownState = activeState;
    syncStageActionButtons(activeState !== "idle" && activeState !== "static" ? activeState : null);
  }
  canvas.dataset.pack = actor.packId || "";
  canvas.dataset.state = activeState;
  canvas.dataset.frame = String(frameIndex);

  const sx = look?.squash?.sx ?? 1;
  const sy = look?.squash?.sy ?? 1;
  const dyRaw = look?.squash?.dy ?? 0;
  const drawKey = `${pw}x${ph}|${activeState}:${frameIndex}|${sx.toFixed(4)},${sy.toFixed(4)},${dyRaw.toFixed(2)}`;
  if (!force && drawKey === actor.lastDrawnKey) return look;
  actor.lastDrawnKey = drawKey;

  const imgW = img.naturalWidth || img.width || 256;
  const imgH = img.naturalHeight || img.height || 256;
  const bbox = actor.bbox || { minX: 0.1, maxX: 0.9, minY: 0.1, maxY: 0.92 };
  const visWFrac = Math.max(0.12, bbox.maxX - bbox.minX);
  const visHFrac = Math.max(0.12, bbox.maxY - bbox.minY);
  const visCenterXFrac = (bbox.minX + bbox.maxX) / 2;

  const maxVisW = W * 0.64;
  const maxVisH = H * 0.56;
  const scaleByVisW = maxVisW / (imgW * visWFrac);
  const scaleByVisH = maxVisH / (imgH * visHFrac);
  const maxFullH = (H * 0.86) / imgH;
  const frameScale = Math.max(0.05, Math.min(scaleByVisW, scaleByVisH, maxFullH));
  const drawW = imgW * frameScale;
  const drawH = imgH * frameScale;
  const visW = drawW * visWFrac;
  const visH = drawH * visHFrac;

  const minGroundY = Math.min(H - 18, visH + Math.max(24, H * 0.16));
  const maxGroundY = Math.max(minGroundY, H - Math.max(18, H * 0.12));
  const idealGroundY = H * 0.54 + visH * 0.5;
  const groundY = Math.max(minGroundY, Math.min(maxGroundY, idealGroundY));
  const centerX = W * 0.5;

  const frameX = centerX - visCenterXFrac * drawW;
  const frameY = groundY - bbox.maxY * drawH;

  const ctx = canvas.getContext("2d");
  if (!ctx) return look;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  // Soft contact shadow anchored strictly at the visible paw baseline (groundY).
  const hopLiftScale = Math.max(0.5, Math.min(1.25, visH / 180));
  const dy = dyRaw * hopLiftScale;
  const liftFrac = Math.min(1, Math.max(0, -dy) / 28);
  const shadowRx = Math.max(28, visW * 0.41 * (1 - 0.16 * liftFrac));
  const shadowRy = Math.max(5, Math.min(13, visW * 0.038 * (1 - 0.14 * liftFrac)));
  const shadowAlpha = 0.135 * (1 - 0.38 * liftFrac);
  ctx.save();
  ctx.translate(centerX, groundY - shadowRy * 0.15);
  ctx.scale(1, shadowRy / shadowRx);
  const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, shadowRx);
  grad.addColorStop(0, `rgba(40, 34, 28, ${shadowAlpha.toFixed(3)})`);
  grad.addColorStop(0.65, `rgba(40, 34, 28, ${(shadowAlpha * 0.42).toFixed(3)})`);
  grad.addColorStop(1, "rgba(40, 34, 28, 0)");
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, shadowRx, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.translate(centerX, groundY + dy);
  ctx.scale(sx, sy);
  ctx.translate(-centerX, -groundY);
  ctx.drawImage(img, frameX, frameY, drawW, drawH);
  ctx.restore();

  return look;
}

function ensureStageRaf() {
  if (stageRafId || typeof requestAnimationFrame !== "function") return;
  const tick = () => {
    stageRafId = 0;
    const actor = stageActor;
    if (!actor || $("stage-canvas")?.hidden) return;
    const look = paintStageFrame(nowMs(), false);
    if (shouldKeepStageRaf(actor, look)) {
      stageRafId = requestAnimationFrame(tick);
    }
  };
  stageRafId = requestAnimationFrame(tick);
}

async function triggerStageAction(actionId = null) {
  const actor = stageActor;
  if (!actor) return;
  const performances = actor.performances?.length
    ? actor.performances
    : filterShowcasePerformances(listing.cards.find(r => r.id === selectedId)?.capabilities?.actions, actor.packAnim);
  if (!performances.length) return;

  let target = actionId && performances.includes(actionId) ? actionId : null;
  if (!target && listing.independent) return;
  if (!target) {
    const current = actor.body?.state;
    const idx = current ? performances.indexOf(current) : -1;
    target = idx >= 0 && performances.length > 1
      ? performances[(idx + 1) % performances.length]
      : (performances.includes("happy") ? "happy" : performances[0]);
  }
  if (!actor.body || !actor.packAnim?.states?.[target]?.frames?.length) return;

  // Start the existing hop while decoding. The body's ready callback gates
  // the actual swap at the apex and paintStageFrame owns the active chip.
  const selection = actor.selection = Symbol();
  const previous = actor.previewTarget;
  actor.previewTarget = target;
  const loading = loadActorState(actor, target);
  const now = nowMs();
  actor.body.interrupt(now);
  actor.body.poke(now);
  if (!actor.body.request(target, now)) return;
  // Stop decoding a superseded selection, never the current pose or a complete warm clip.
  if (previous && previous !== target && actor.frames[previous]?.length < actor.packAnim.states[previous].frames.length &&
      !actor.body.inUse().has(previous)) releaseStageState(actor, previous);
  ensureStageRaf();
  const ready = await loading.ready;
  if (!isActorCurrent(actor) || actor.selection !== selection) return;
  if (!ready) {
    actor.body.cancelPending(nowMs());
    return;
  }
  // Slow storage may outlast the body's bounded apex wait. Retry only
  // the still-selected clip, without restarting an active or queued hop.
  if (!actor.body.inUse().has(target)) {
    const retry = nowMs();
    actor.body.interrupt(retry);
    if (!actor.body.request(target, retry)) return;
    ensureStageRaf();
  }
  return true;
}

function resolveEffectivePackId(entry) {
  if (entry?.resourcePackId) {
    return listing.packs.some(pack => pack.id === entry.resourcePackId) ? entry.resourcePackId : null;
  }
  return defaultResourceId(listing.packs) || null;
}

function createPreviewBody(packAnim, ready) {
  return window.PetBody.createBody(packAnim, { now: nowMs(), preview: true, ready });
}

async function startStageShowcase(entry) {
  const canvas = $("stage-canvas");
  const url = entry?.preview?.available ? entry.preview.url : null;
  const packId = resolveEffectivePackId(entry);
  if (!url && !packId) {
    stageLoadToken++;
    closeStageActor();
    if (canvas) canvas.hidden = true;
    $("stage-empty-art").hidden = false;
    return;
  }
  if (stageActor && stageActor.packId === packId && stageActor.previewUrl === url && !stageActor.failed) {
    if (canvas) canvas.hidden = false;
    $("stage-empty-art").hidden = true;
    paintStageFrame(nowMs(), true);
    return;
  }

  const token = ++stageLoadToken;
  closeStageActor();
  if (typeof Image !== "function" || !canvas || typeof canvas.getContext !== "function") {
    return;
  }
  canvas.hidden = false;
  $("stage-empty-art").hidden = true;

  let packAnim = null;
  if (packId && typeof window.petApi?.charactersPackAnimation === "function") {
    try {
      packAnim = await window.petApi.charactersPackAnimation(packId);
    } catch (_) {
      packAnim = null;
    }
    if (token !== stageLoadToken) return;
  }

  const firstUrl = packAnim?.states?.idle?.frames?.[0] || url;
  if (!firstUrl) {
    canvas.hidden = true;
    $("stage-empty-art").hidden = false;
    return;
  }

  let firstImg;
  try {
    firstImg = await loadFrameImage(firstUrl);
  } catch (_) {
    if (token !== stageLoadToken) return;
    canvas.hidden = true;
    $("stage-empty-art").hidden = false;
    return;
  }
  if (token !== stageLoadToken) {
    firstImg.src = "";
    return;
  }

  const visuals = inspectImageVisuals(firstImg, firstUrl);
  if (visuals.tint) {
    derivedTintCache.set(firstUrl, visuals.tint);
    if (url && url !== firstUrl) derivedTintCache.set(url, visuals.tint);
    applyStageTint(entry, visuals.tint);
    if (!listing.independent) renderPackCards();
  }

  const hasPlayableStates = Boolean(packAnim?.states && Object.keys(packAnim.states).length && window.PetBody?.createBody);
  const readyTarget = name => Math.min(STAGE_READY_FRAMES, packAnim?.states?.[name]?.frames?.length || 0);
  const actor = {
    token,
    packId,
    previewUrl: url,
    packAnim,
    bbox: visuals.bbox,
    performances: filterShowcasePerformances(entry?.capabilities?.actions, packAnim),
    frames: {},
    loads: {},
    used: {},
    body: null,
    staticImg: firstImg,
    shownState: null,
    lastDrawnKey: "",
  };
  if (hasPlayableStates) {
    if (packAnim.states.idle?.frames?.length) actor.frames.idle = [firstImg];
    actor.body = createPreviewBody(packAnim, name => (actor.frames[name]?.length || 0) >= readyTarget(name));
  }
  stageActor = actor;
  paintCapabilities(entry, actor);
  paintStageFrame(nowMs(), true);

  if (hasPlayableStates && packAnim.states.idle?.frames?.length > 1) {
    loadActorState(actor, "idle").ready.then(ok => {
      if (isActorCurrent(actor) && ok) ensureStageRaf();
    });
  }
}

function paintPreview(entry) {
  const url = entry?.preview?.available ? entry.preview.url : null;
  for (const id of ["detail-image", "hero-image"]) {
    const image = $(id); image.hidden = !url;
    image.dataset.defaultPreview = String(id === "hero-image" && !entry?.resourcePackId);
    if (url) image.src = url; else image.removeAttribute("src");
  }
  $("stage-empty-art").hidden = Boolean(url);
  applyStageTint(entry);
  paintCapabilities(entry, stageActor);
  startStageShowcase(entry);
}

// Only show the world-book explanation when imported entries are present.
function applyBookNotice(card) {
  const entries = Array.isArray(card?.data?.character_book?.entries) ? card.data.character_book.entries : [];
  const notice = $("book-notice");
  const count = $("book-count");
  if (entries.length > 0) {
    notice.hidden = false;
    notice.textContent = t("characters.book_help");
    count.hidden = false;
    count.textContent = t("characters.book_count", { count: PetI18n.formatNumber(entries.length) });
    return;
  }
  notice.hidden = true;
  notice.textContent = "";
  count.hidden = true;
  count.textContent = "";
}

// Keep aligned with defaultAnimationResourceId in app/lib/character-cards.js.
function defaultResourceId(packs) {
  if (!Array.isArray(packs) || packs.length === 0) return "";
  return packs[0] && packs[0].id ? packs[0].id : "";
}

function populate(row) {
  clearSaveTimer();
  loaded = structuredClone(row.card);
  for (const key of textFields) $("field-" + key).value = loaded.data[key];
  const tags = $("field-tags");
  tags.value = formatTagsField(loaded.data.tags);
  // The editable text is lossy for tags that already contain a separator.
  // Keep its exact source through saves so undo can restore the original array.
  originalTags = { text: tags.value, values: loaded.data.tags };
  $("field-extensions").value = JSON.stringify(editableExtensions(loaded.data.extensions), null, 2);
  setExtensionsError(null);
  applyBookNotice(loaded);
  const select = $("resource-pack");
  select.replaceChildren();
  for (const pack of listing.packs) {
    const option = document.createElement("option");
    option.value = pack.id;
    option.textContent = pack.name;
    select.append(option);
  }
  const known = Boolean(row.resourcePackId) && listing.packs.some((pack) => pack.id === row.resourcePackId);
  if (row.resourcePackId && !known) {
    const option = document.createElement("option");
    option.value = row.resourcePackId;
    option.textContent = t("characters.missing_resource");
    option.setAttribute("data-i18n", "characters.missing_resource");
    select.append(option);
    select.value = row.resourcePackId;
  } else if (known) {
    select.value = row.resourcePackId;
  } else {
    const fallback = defaultResourceId(listing.packs);
    if (fallback) select.value = fallback;
  }
  loadedResourcePackId = select.value || null;
  activeTraitPool = resolveActiveTraitPool(row, select.value);
  selectedTraits = TraitsApi ? TraitsApi.readSelectedTraits(loaded, { pool: activeTraitPool, preserveDormant: true }) : [];
  savedSelectedTraits = selectedTraits;
  if (TraitsApi && activeTraitPool.length) {
    const sampled = TraitsApi.sampleTraits({ pool: activeTraitPool, selectedIds: selectedTraits });
    traitSlots = sampled.slots;
    seenUnselectedTraits = sampled.seenUnselected;
  } else {
    traitSlots = [];
    seenUnselectedTraits = new Set();
  }
  renderPackCards(select.value);
  renderTraitPills();
  baseline = snapshot();
  resizeAllTextareas();
}

async function showAbout(next, token) {
  if (token !== refreshToken) return;
  listing = next;
  selectedId = next.activeId;
  status("");
  const entry = next.cards[0];
  const { description, personality, collection } = next.independent;
  document.body.classList.add("independent-role");
  document.title = t("independent.about", { name: entry.name });
  $("editor").hidden = false;
  $("empty-hint").hidden = $("library").hidden = $("character-detail").hidden = true;
  $("independent-about").hidden = false;
  $("independent-name").textContent = entry.name;
  $("independent-description").textContent = description;
  $("independent-personality").textContent = personality;
  const canvas = $("stage-canvas");
  canvas.removeAttribute("tabindex");
  canvas.removeAttribute("data-i18n-aria-label");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", entry.name);
  applyStageTint(entry);
  await startStageShowcase(entry);
  if (token !== refreshToken) return;
  renderStageActions(entry);
  if (collection) await window.PetHandbook.mount($("independent-collection"), { entry, pack: stageActor?.packAnim, loadFrameImage });
}

async function refresh(preferred = selectedId, { focus = false } = {}) {
  const token = ++refreshToken;
  if (listing.independent) window.PetHandbook.unmount?.();
  const next = await window.petApi.charactersList();
  if (next.independent) return showAbout(next, token);
  $("library").hidden = false;
  const id = next.cards.some(row => row.id === preferred) ? preferred
    : next.cards.find(row => row.id === next.activeId)?.id || next.cards[0]?.id || null;
  const selectionChanged = id !== selectedId;
  const row = id ? await window.petApi.charactersGet(id) : null;
  if (token !== refreshToken || (!busy && dirty())) return;
  listing = next;
  selectedId = id;
  loaded = null;
  status("");
  renderList();
  $("editor").hidden = !row;
  document.querySelector(".character-layout").classList.toggle("has-selection", Boolean(row));
  if (row) {
    populate(row);
    const entry = next.cards.find(item => item.id === id);
    paintPreview(entry);
    setEditorTitle(row.card.data.name);
    if (selectionChanged) {
      setDrawerOpen(false);
      selectTab("basics");
    }
    if (focus) {
      $("editor-title").tabIndex = -1;
      $("editor-title").focus({ preventScroll: true });
    }
  } else {
    loadedResourcePackId = null;
    setExtensionsError(null);
    stageLoadToken++;
    closeStageActor();
  }
}

async function useRole(id) {
  statusKey("characters.switching");
  const pack = await window.petApi.setPack(id);
  if (!pack || pack.id !== id) throw new Error(t("characters.switch_failed"));
  await refresh(selectedId);
  const row = listing.cards.find(row => row.id === id);
  statusKey("characters.using_named", { name: row ? cardDisplayName(row) : t("characters.title") });
}

function collect() {
  const card = structuredClone(loaded);
  for (const key of textFields) card.data[key] = $("field-" + key).value;
  const tagsText = $("field-tags").value;
  if (tagsText === originalTags.text) {
    card.data.tags = structuredClone(originalTags.values);
  } else {
    card.data.tags = parseTagsField(tagsText);
  }
  const extResult = validateExtensionsField();
  if (extResult.ok) {
    const editable = editableExtensions(extResult.value);
    if (Object.keys(editable).length !== Object.keys(extResult.value).length) {
      $("field-extensions").value = JSON.stringify(editable, null, 2);
    }
    if (JSON.stringify(editable) !== JSON.stringify(editableExtensions(card.data.extensions))) {
      for (const key of INTERNAL_CARD_EXTENSIONS) {
        if (Object.hasOwn(card.data.extensions, key)) editable[key] = card.data.extensions[key];
      }
      card.data.extensions = editable;
    }
  }
  if (TraitsApi && JSON.stringify(selectedTraits) !== JSON.stringify(savedSelectedTraits)) {
    card.data.extensions = TraitsApi.writeSelectedTraitsToExtensions(card.data.extensions, selectedTraits, {
      pool: activeTraitPool,
      preserveDormant: true,
    });
  }
  return card;
}

function rememberSaved(id, row, snap, savedResourcePackId, submittedTraits) {
  if (selectedId !== id) return;
  loaded = structuredClone(row.card);
  loadedResourcePackId = savedResourcePackId ?? null;
  savedSelectedTraits = submittedTraits;
  baseline = snap;
  syncLiveName($("field-name").value);
  if (!dirty()) statusKey("characters.saved");
  renderList();
  renderTraitPills();
}

// Start the write immediately so closing the window still sends it.
function kickSave() {
  if (writing) return saveChain;
  if (!loaded || !selectedId || !dirty()) return Promise.resolve();
  const id = selectedId;
  const card = collect();
  const snap = snapshot();
  const submittedTraits = selectedTraits;
  const resourcePackId = $("resource-pack").value || null;
  const cardChanged = JSON.stringify(card) !== JSON.stringify(loaded);
  const packChanged = resourcePackId !== loadedResourcePackId;
  if (!cardChanged && !packChanged) {
    if (snapshot() === snap) baseline = snap;
    return Promise.resolve();
  }
  writing = true;
  savesInFlight++;
  const write = window.petApi.charactersSave(id, card, resourcePackId);
  saveChain = write.then((row) => {
    rememberSaved(id, row, snap, resourcePackId, submittedTraits);
    if (selectedId === id && packChanged) {
      const token = refreshToken;
      return window.petApi.charactersList().then(next => {
        if (token !== refreshToken || selectedId !== id) return;
        const entry = next.cards.find(item => item.id === id);
        const current = listing.cards.find(item => item.id === id);
        if (current && entry) {
          current.resourcePackId = entry.resourcePackId;
          current.personalityTraitPool = entry.personalityTraitPool;
          current.preview = entry.preview;
          current.tint = entry.tint;
          current.capabilities = entry.capabilities;
        }
        renderList();
        paintPreview(current);
      }).catch(() => {});
    }
  }).catch((error) => {
    status(String(error.message || error), true);
    throw error;
  }).finally(() => {
    writing = false;
    setTimeout(() => { savesInFlight = Math.max(0, savesInFlight - 1); }, 0);
  }).then(() => {
    if (loaded && dirty()) return kickSave();
  });
  return saveChain;
}

function scheduleSave() {
  clearSaveTimer();
  if (!loaded || !selectedId || !dirty()) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    kickSave().catch(() => {});
  }, SAVE_DELAY_MS);
}

function flushSave() {
  clearSaveTimer();
  return kickSave();
}

const importRole = () => run(async () => {
  const result = await window.petApi.importPack(selectedId || undefined);
  if (result?.canceled) return;
  await refresh(result?.created || result?.card ? result.id : selectedId);
  if (result?.systemTip) status(result.systemTip); else statusKey("characters.imported");
});
$("import-card").addEventListener("click", importRole);
$("import-folder").addEventListener("click", () => run(async () => {
  const result = await window.petApi.importPackFolder();
  if (!result) return;
  await refresh(result.created ? result.id : selectedId);
  if (result.systemTip) status(result.systemTip);
  else statusKey(result.name ? "characters.imported_named" : "characters.imported", result.name ? { name: result.name } : undefined);
}));
$("add-card").addEventListener("click", () => run(async () => {
  const row = await window.petApi.charactersCreate();
  await refresh(row.id);
  statusKey("characters.created");
  setDrawerOpen(false);
}).then(() => { if (!busy && selectedId) $("field-name").focus(); }));
$("delete-card").addEventListener("click", () => run(async () => {
  const result = await window.petApi.charactersDelete(selectedId);
  if (result?.canceled) return;
  await refresh(null);
  statusKey("characters.removed_status");
}));
$("reset-card").addEventListener("click", () => run(async () => {
  const row = await window.petApi.charactersReset(selectedId);
  if (row?.canceled) return;
  await refresh(selectedId);
  statusKey("characters.reset_status");
}));
$("activate-card").addEventListener("click", () => run(async () => {
  await useRole(selectedId);
}));

$("stage-canvas")?.addEventListener("click", () => triggerStageAction());
$("stage-canvas")?.addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    triggerStageAction();
  }
});
$("detail-image").addEventListener("click", () => triggerStageAction());
for (const id of ["detail-image", "hero-image"]) $(id).addEventListener("error", () => {
  $(id).hidden = true;
  if (id === "detail-image" && !stageActor) $("stage-empty-art").hidden = false;
});

$("resource-pack").addEventListener("change", () => {
  syncPackCardSelection($("resource-pack").value);
  const pack = listing.packs.find(item => item.id === $("resource-pack").value);
  if (pack) {
    applyPackTraitPool(pack);
    const current = listing.cards.find(item => item.id === selectedId);
    paintPreview({ ...(current || {}), resourcePackId: pack.id, preview: pack.preview || current?.preview, capabilities: pack.capabilities || current?.capabilities });
  }
});

$("reroll-traits")?.addEventListener("click", rerollTraitPills);

$("open-advanced")?.addEventListener("click", () => {
  setDrawerOpen(true);
  $("drawer-back")?.focus();
});
$("drawer-back")?.addEventListener("click", () => {
  setDrawerOpen(false);
  $("open-advanced")?.focus();
});

const tabs = [...document.querySelectorAll('[role="tab"]')];
function selectTab(key, focus = false) {
  for (const tab of tabs) {
    const active = tab.id === "tab-" + key;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute("aria-controls")).hidden = !active;
    if (active && focus) tab.focus();
  }
  resizeAllTextareas();
}
tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => selectTab(tab.id.slice(4)));
  tab.addEventListener("keydown", event => {
    const next = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length,
      Home: 0, End: tabs.length - 1 }[event.key];
    if (event.isComposing || event.keyCode === 229 || next === undefined) return;
    event.preventDefault();
    selectTab(tabs[next].id.slice(4), true);
  });
});

for (const key of ["import"]) {
  const trigger = $(key + "-menu-toggle"), menu = $(key + "-menu");
  function open(value, focus = false) {
    menu.hidden = !value;
    trigger.setAttribute("aria-expanded", String(value));
    if (focus) (value ? menu.querySelector("button:not(:disabled)") : trigger)?.focus();
  }
  trigger.addEventListener("click", () => open(menu.hidden, true));
  document.addEventListener("click", event => {
    if (!menu.hidden && event.target !== trigger && !trigger.contains?.(event.target)) open(false);
  });
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || menu.hidden || !$("clear-import-modal").hidden) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    open(false, true);
  }, true);
}
$("removed-toggle").addEventListener("click", event => {
  const list = $("removed-list");
  list.hidden = !list.hidden;
  event.currentTarget.setAttribute("aria-expanded", String(!list.hidden));
});
document.addEventListener("click", event => {
  const list = $("removed-list");
  if (list.hidden) return;
  const wrap = $("removed-roles");
  if (event.target !== wrap && !wrap.contains?.(event.target)) {
    list.hidden = true;
    $("removed-toggle").setAttribute("aria-expanded", "false");
  }
});
window.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
  if (!$("clear-import-modal").hidden || $("removed-list").hidden) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  $("removed-list").hidden = true;
  $("removed-toggle").setAttribute("aria-expanded", "false");
  $("removed-toggle").focus();
}, true);
window.addEventListener("keydown", event => {
  if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
  if (!$("clear-import-modal").hidden || !$("import-menu").hidden || !$("removed-list").hidden) return;
  if (!isDrawerOpen()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  setDrawerOpen(false);
  $("open-advanced")?.focus();
}, true);

$("field-name").addEventListener("input", () => {
  if (loaded) syncLiveName($("field-name").value);
});
for (const event of ["input", "change"]) $("field-extensions")?.addEventListener(event, validateExtensionsField);
for (const field of AUTO_SIZE_FIELDS) {
  $("field-" + field)?.addEventListener("input", event => resizeTextarea(event.currentTarget));
}
for (const event of ["input", "change"]) $("editor").addEventListener(event, scheduleSave);

if (typeof ResizeObserver === "function" && $("stage-actor")) {
  stageResizeObserver = new ResizeObserver(() => {
    resizeAllTextareas();
    if (stageActor) paintStageFrame(nowMs(), true);
  });
  stageResizeObserver.observe($("stage-actor"));
}
window.petApi.onWorkspacePageHidden?.(() => {
  if (!listing.independent) return;
  ++previewRequest;
  if (stageActor?.selection) {
    stageActor.selection = null;
    stageActor.body?.cancelPending(nowMs());
  }
  window.PetHandbook.stop();
});

window.addEventListener("resize", () => {
  resizeAllTextareas();
  if (stageActor) paintStageFrame(nowMs(), true);
});

let closingAfterSave = false;
window.addEventListener("beforeunload", (event) => {
  if (!dirty() && !writing) return;
  event.preventDefault(); event.returnValue = false;
  if (closingAfterSave) return;
  closingAfterSave = true;
  flushSave().then(() => {
    if (!dirty()) window.petApi.windowClose?.();
  }).catch(() => {}).finally(() => { closingAfterSave = false; });
});

let clearImportPending = false;
function closeImportConfirmation() {
  if (clearImportPending) return;
  $("clear-import-modal").hidden = true;
  $("clear-import-dir").focus();
}
$("clear-import-dir").addEventListener("click", () => {
  $("clear-import-status").textContent = "";
  $("clear-import-modal").hidden = false;
  $("clear-import-cancel").focus();
});
$("clear-import-cancel").addEventListener("click", closeImportConfirmation);
$("clear-import-modal").addEventListener("click", event => {
  if (event.target === $("clear-import-modal")) closeImportConfirmation();
});
window.addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229) return;
  if ($("clear-import-modal").hidden) return;
  if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation?.(); event.stopPropagation(); closeImportConfirmation(); }
  if (event.key === "Tab") {
    event.preventDefault(); event.stopImmediatePropagation?.(); event.stopPropagation();
    const next = document.activeElement === $("clear-import-cancel") && !clearImportPending
      ? $("clear-import-confirm") : $("clear-import-cancel");
    next.focus();
  }
}, true);
$("clear-import-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (clearImportPending || $("clear-import-modal").hidden) return;
  clearImportPending = true; $("clear-import-confirm").disabled = true;
  try {
    const result = await window.petApi.clearLastImportDir();
    if (!result?.ok) throw new Error("clear-failed");
    clearImportPending = false; closeImportConfirmation(); statusKey("characters.cleared");
  } catch (_) {
    const message = t("characters.clear_failed");
    $("clear-import-status").textContent = message; status(message, true);
  } finally { clearImportPending = false; $("clear-import-confirm").disabled = false; }
});
window.petApi.onCharactersChanged(() => {
  if (busy || dirty() || saveTimer || savesInFlight > 0) return;
  refresh().catch((error) => status(String(error.message || error), true));
});
status("");
$("removed-list").hidden = true;
PetI18n.applyDom();
let localeRevision = 0;
window.petApi.getLocale?.().then(snapshot => { if (localeRevision) return; PetI18n.loadSnapshot(snapshot); translatePage(); }).catch(() => {});
function translatePage() {
  PetI18n.applyDom();
  if (listing.independent) {
    refresh().catch(error => status(String(error.message || error), true));
    return;
  }
  renderList();
  if (statusTranslation?.key.startsWith("errors.workspace.")) workspaceSaveError(statusTranslation);
  else if (statusTranslation) { const { key, params } = statusTranslation; statusKey(key, params, $("status").dataset.error === "true"); }
  if (loaded) {
    syncLiveName($("field-name").value);
    applyBookNotice(loaded);
    renderPackCards();
    renderTraitPills();
    renderExtensionsError();
    paintCapabilities(listing.cards.find(row => row.id === selectedId), stageActor);
  }
}
window.petApi.onLanguageChanged?.(snapshot => { ++localeRevision; PetI18n.loadSnapshot(snapshot); translatePage(); });
refresh().catch((error) => status(String(error.message || error), true));

window.petApi.onWorkspaceFlushRequest?.(async request => {
  document.body.inert = true;
  try {
    await flushSave();
    if (dirty() || writing) throw new Error(t("characters.unsaved"));
    await window.petApi.workspaceFlushResult({ id: request.id, ok: true });
  } catch (_) {
    document.body.inert = false; status(t("characters.save_failed"), true);
    await window.petApi.workspaceFlushResult({ id: request.id, ok: false });
  }
});
window.petApi.onWorkspaceFlushRelease?.(() => { document.body.inert = false; });
window.petApi.onWorkspaceSaveError?.((text, localized) => localized ? workspaceSaveError(localized) : status(text, true));
