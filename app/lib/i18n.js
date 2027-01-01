/**
 * Runtime text lookup shared by the main process (require) and pages (PetI18n).
 * Text lives in the table app/locales/strings.csv; see docs/specs/i18n.md.
 * Lookup order: current language, then en, then built-in English if supplied,
 * then zh, then the key itself (or an explicit empty fallback).
 * Startup language: the saved choice, else the system language, else en.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetI18n = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const FALLBACK = "zh";
  const SYSTEM_FALLBACK = "en";
  const SELF_NAME = "language.self_name";
  const RTL = new Set(["ar", "arz", "ur"]);
  const PLURAL_SUFFIX = /\.(?:zero|one|two|few|many|other)$/;
  const DOM_ATTRS = ["aria-label", "title", "placeholder", "alt"];
  const labels = new WeakMap();
  let catalogs = {}, language = FALLBACK, bundledTried = false, onMissing = null;
  const reported = new Set();

  function devHooks() {
    return typeof process !== "undefined" && Boolean(process.env && process.env.PET_DEV_HOOKS === "1" ||
      Array.isArray(process.argv) && process.argv.includes("--pet-dev-hooks"));
  }
  function missing(key, lang) {
    const id = lang + "\n" + key;
    if (reported.has(id)) return;
    reported.add(id);
    if (onMissing) onMissing(key, lang);
    else if (devHooks()) console.warn(`[i18n] missing key ${key} (${lang})`);
  }
  // Node only: load the generated app/locales/*.json once. Missing catalogs use
  // the same text fallback as missing rows. Read failures are logged.
  const CATALOG_FILE = /^[a-z]{2,3}(?:-[A-Za-z0-9]+)?\.json$/;
  const onNode = () => typeof require === "function" && typeof process !== "undefined" && Boolean(process.versions?.node);
  const localesDir = () => require("path").join(__dirname, "..", "locales");
  function loadBundled() {
    if (bundledTried) return;
    bundledTried = true;
    if (!onNode()) return;
    try {
      const fs = require("fs"), path = require("path"), dir = localesDir();
      for (const file of fs.readdirSync(dir).filter(name => CATALOG_FILE.test(name))) {
        try { if (!catalogs[file.slice(0, -5)]) load(file.slice(0, -5), JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"))); }
        catch (error) { console.warn("[i18n] cannot read " + file, error && error.message); }
      }
    } catch (error) { console.warn("[i18n] cannot read locales", error && error.message); }
  }
  // Node only: read one language's generated file again before switching to it, so a file that
  // went missing or bad since startup is reported instead of half-applied. Throws on failure.
  function reloadCatalog(lang) {
    if (!onNode() || !CATALOG_FILE.test(lang + ".json")) throw new Error("no catalog file for " + lang);
    const table = JSON.parse(require("fs").readFileSync(require("path").join(localesDir(), lang + ".json"), "utf8"));
    if (!load(lang, table)) throw new Error("catalog " + lang + " is not an object");
    return true;
  }
  function load(lang, table) {
    if (typeof lang !== "string" || !table || typeof table !== "object" || Array.isArray(table)) return false;
    catalogs[lang] = { ...table };
    return true;
  }
  function loadSnapshot(snapshot) {
    for (const [lang, table] of Object.entries(snapshot?.catalogs || {})) load(lang, table);
    return setLanguage(snapshot?.language);
  }
  function languages() { loadBundled(); return Object.keys(catalogs).sort(); }
  const isBuiltInLanguage = lang => lang === SYSTEM_FALLBACK || lang === FALLBACK;
  function setLanguage(lang) {
    loadBundled();
    if (!isBuiltInLanguage(lang) && !Object.hasOwn(catalogs, lang)) return false;
    language = lang;
    // Some pages render their own contents without calling applyDom (e.g. the diary).
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = lang === "zh" ? "zh-CN" : lang;
      document.documentElement.dir = RTL.has(lang) ? "rtl" : "ltr";
    }
    return true;
  }
  function getLanguage() { loadBundled(); return language; }
  // Chromium's application locale can differ from the user's preferred Windows UI language.
  function systemLanguage(app) {
    return app.getPreferredSystemLanguages?.()?.[0] || app.getLocale?.();
  }
  // chosen: the user's saved choice (empty means follow the system); system: e.g. "ja-JP".
  function resolveLanguage({ chosen, system, available = languages() } = {}) {
    const supported = lang => isBuiltInLanguage(lang) || available.includes(lang);
    if (chosen && supported(chosen)) return chosen;
    if (!system || typeof system !== "string") return SYSTEM_FALLBACK;
    let locale;
    try { locale = new Intl.Locale(system.replace(/_/g, "-")); }
    catch (_) { return SYSTEM_FALLBACK; }
    const { language: base, script, region, baseName } = locale;
    if (supported(baseName)) return baseName;
    if (base === "zh" && supported("zh-Hant") &&
      (script === "Hant" || (!script && ["TW", "HK", "MO"].includes(region)))) return "zh-Hant";
    if (region && supported(base + "-" + region)) return base + "-" + region;
    return supported(base) ? base : SYSTEM_FALLBACK;
  }
  // Every language with a table, each named in its own language (for a language picker); zh first.
  function languageList() {
    return languages().sort((a, b) => (b === FALLBACK) - (a === FALLBACK)).map(code => ({ code, name: typeof catalogs[code][SELF_NAME] === "string" ? catalogs[code][SELF_NAME] : code }));
  }
  function find(key, lang = language, fallback) {
    for (const candidate of new Set([lang, SYSTEM_FALLBACK])) {
      const value = catalogs[candidate]?.[key];
      if (typeof value !== "string" || !value) continue;
      if (candidate !== lang) missing(key, lang);
      return value;
    }
    const value = fallback || (lang === FALLBACK ? undefined : catalogs[FALLBACK]?.[key]);
    if (typeof value === "string" && value) {
      missing(key, lang);
      return value;
    }
    return undefined;
  }
  function defaultAppName(lang = language) {
    const fromTable = find("app.name", lang);
    if (fromTable) return fromTable;
    if (onNode()) {
      try { return require("./brand").PRODUCT_NAME; } catch (_) {}
    }
    return "Covekin";
  }
  function fill(text, params, lang = language) {
    // Plain-text labels and native dialogs cannot contain <bdi>. Keep names, paths,
    // numbers etc. from changing the reading order of surrounding RTL punctuation.
    const isolate = RTL.has(lang) && /[\u0600-\u06ff]/u.test(text);
    function insert(value) {
      if (!isolate || !value) return value;
      // Nested translated messages already read RTL. Only isolate mixed runs and numbers.
      if (/^[\p{Script=Arabic}\p{M}\p{P}\s]+$/u.test(value) && !/\p{N}/u.test(value)) return value;
      return "\u2068" + value + "\u2069";
    }
    return text.replace(/\{\{|\}\}|\{(\w+)\}/g, (whole, name) => whole === "{{" ? "{" : whole === "}}" ? "}" :
      params && Object.hasOwn(params, name) ? insert(String(params[name]))
      : name === "app" ? insert(defaultAppName(lang)) : whole);
  }
  function t(key, params, lang = language) {
    return tOr(key, params, undefined, lang);
  }
  // Nonempty built-in English takes priority over the secondary Chinese catalog.
  // An empty fallback suppresses the key only when no catalog has the text.
  function tOr(key, params, fallback, lang = language) {
    loadBundled();
    const builtIn = typeof fallback === "string" ? fallback : undefined;
    const text = find(key, lang, builtIn);
    if (text === undefined) {
      missing(key, FALLBACK);
      return fill(builtIn ?? String(key), params, lang);
    }
    const rendered = fill(text, params, lang);
    if (builtIn !== undefined && (!rendered || rendered === fill(String(key), params, lang))) {
      return fill(builtIn, params, lang);
    }
    return rendered;
  }
  // ICU does not provide arz data. Keep the Egyptian Arabic catalog and use Egypt's formats.
  function formatLocale() { const lang = getLanguage(); return lang === "arz" ? "ar-EG" : lang; }
  function formatNumber(value, options) { return new Intl.NumberFormat(formatLocale(), options).format(value); }
  function formatDate(value, options) { return new Intl.DateTimeFormat(formatLocale(), options).format(value); }
  // Table rows are key.one, key.other, ...; {count} is filled with the formatted number.
  function tp(key, count, params) {
    const category = new Intl.PluralRules(formatLocale()).select(count);
    const pick = [`${key}.${category}`, `${key}.other`].find(name => find(name) !== undefined) || `${key}.other`;
    return t(pick, { count: formatNumber(count), ...params });
  }
  function renderLabel(node, key, attr) {
    const entry = labels.get(node)?.get(attr);
    const params = typeof entry?.params === "function" ? entry.params() : entry?.params;
    const value = entry ? tOr(key, params, "") : t(key);
    if (attr) node.setAttribute(attr, value);
    else {
      const text = entry?.format ? entry.format(value) : value;
      // Chat rows can have a copy button or rich reply after the leading text.
      if (entry && node.firstChild?.nodeType === 3) node.firstChild.nodeValue = text;
      else node.textContent = text;
    }
  }
  function label(node, key, params, attr = null, format) {
    if (!node) return;
    if (!labels.has(node)) labels.set(node, new Map());
    labels.get(node).set(attr, { params, format });
    node.setAttribute(attr ? `data-i18n-${attr}` : "data-i18n", key);
    renderLabel(node, key, attr);
  }
  // Static and dynamic labels use the same DOM pass without rebuilding the page.
  function applyDom(scope) {
    const doc = scope || (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.querySelectorAll !== "function") return;
    for (const node of doc.querySelectorAll("[data-i18n]")) renderLabel(node, node.getAttribute("data-i18n"), null);
    for (const attr of DOM_ATTRS) {
      for (const node of doc.querySelectorAll(`[data-i18n-${attr}]`)) renderLabel(node, node.getAttribute(`data-i18n-${attr}`), attr);
    }
  }
  function bindDom(onChange, api = window.petApi) {
    const refresh = () => { applyDom(); onChange?.(); };
    let notified = false;
    applyDom();
    api?.onLanguageChanged?.(snapshot => { notified = true; loadSnapshot(snapshot); refresh(); });
    Promise.resolve(api?.getLocale?.()).then(snapshot => {
      if (!notified && snapshot) { loadSnapshot(snapshot); refresh(); }
    }).catch(() => {});
  }
  // The pages need the current language and both fallback catalogs.
  function snapshot() {
    loadBundled();
    const catalogsOut = Object.fromEntries([...new Set([language, SYSTEM_FALLBACK, FALLBACK])]
      .map(lang => [lang, catalogs[lang] || {}]));
    return { language, catalogs: catalogsOut, languages: languageList() };
  }
  function reset() { catalogs = {}; language = FALLBACK; bundledTried = false; onMissing = null; reported.clear(); }
  function setMissingHandler(fn) { onMissing = typeof fn === "function" ? fn : null; }
  return { FALLBACK, SYSTEM_FALLBACK, PLURAL_SUFFIX, load, loadSnapshot, reloadCatalog, languages, languageList, setLanguage, getLanguage, resolveLanguage, systemLanguage,
    t, tOr, tp, formatNumber, formatDate, applyDom, label, bindDom, snapshot, reset, setMissingHandler };
});
