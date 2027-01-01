"use strict";

const NEUTRAL_TINT = Object.freeze({ a: "#F4F2EE", b: "#E9E5DF", tile: "#ECE8E2" });
const CAPTION = "#57514B";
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
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return c[0] * .2126 + c[1] * .7152 + c[2] * .0722;
}
function contrast(a, b = CAPTION) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

// Windows NativeImage uses premultiplied BGRA. Limit the sample to 48×48
// in the main-process adapter; transparent edge pixels must not bias the hue.
function tintFromBitmap(bytes) {
  if (!bytes || !bytes.length || bytes.length % 4) return NEUTRAL_TINT;
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  for (let i = 0; i < bytes.length; i += 4) {
    const alpha = bytes[i + 3] / 255;
    if (alpha < .125) continue;
    const r = Math.min(255, bytes[i + 2] / alpha), g = Math.min(255, bytes[i + 1] / alpha), b = Math.min(255, bytes[i] / alpha);
    const [h, s, l] = rgbToHsl(r, g, b);
    if (s < .12 || l < .08 || l > .96) continue;
    const weight = alpha * s, bin = bins[Math.floor(h / 15) % 24];
    bin.weight += weight; bin.r += r * weight; bin.g += g * weight; bin.b += b * weight;
  }
  const dominant = bins.reduce((best, bin) => bin.weight > best.weight ? bin : best, bins[0]);
  if (!dominant.weight) return NEUTRAL_TINT;
  const [h, sourceS] = rgbToHsl(dominant.r / dominant.weight, dominant.g / dominant.weight, dominant.b / dominant.weight);
  const warm = Math.max(0, Math.cos((h - 30) * Math.PI / 180));
  const s = Math.max(.18, Math.min(.72, sourceS * .8));
  const color = l => {
    let hex = hslToHex(h, s, l);
    while (contrast(hex) < 4.5 && l < 1) { l = Math.min(1, l + .005); hex = hslToHex(h, s, l); }
    return hex;
  };
  return Object.freeze({ a: color(.957 - .014 * warm), b: color(.91 - .03 * warm), tile: color(.93 - .022 * warm) });
}

// One entry per role: editing text reuses its sample; a changed binding,
// preview URL or resource revision replaces it. The list owner prunes removals.
function createTintCache({ decode, revision = () => "" }) {
  const cache = new Map();
  return {
    get(roleId, resourceId, url) {
      let stamp;
      try { stamp = url && resourceId ? revision(url) : ""; } catch (_) { stamp = "unreadable"; }
      const key = JSON.stringify([resourceId || null, url || null, stamp]);
      if (cache.get(roleId)?.key === key) return cache.get(roleId).tint;
      let tint = NEUTRAL_TINT;
      if (url && resourceId && stamp !== "unreadable") {
        try { tint = tintFromBitmap(decode(url)); } catch (_) { /* An unreadable preview remains neutral. */ }
      }
      cache.set(roleId, { key, tint });
      return tint;
    },
    retain(ids) { const alive = new Set(ids); for (const id of cache.keys()) if (!alive.has(id)) cache.delete(id); },
  };
}
module.exports = { NEUTRAL_TINT, tintFromBitmap, createTintCache, contrast, rgbToHsl };
