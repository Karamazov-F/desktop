"use strict";
const { t } = require("./i18n");

/**
 * Pack kinds (pack format v0.6). A pack without `kind` is a character, which
 * keeps every pack made before v0.6 working as before.
 *
 * A pet pack lives through the pet life system, which leans on a few motions
 * and poses. Optional motions are checked separately from import validation.
 */
const KINDS = Object.freeze(["pet", "character"]);
const DEFAULT_KIND = "character";

const PET_EXPECTED = Object.freeze([
  { where: "states", id: "walk", get label() { return t("pack.pet_tier.walk"); } },
  { where: "states", id: "sleep", get label() { return t("menu.action.sleep"); } },
]);

function readKind(value) {
  if (value === undefined) return DEFAULT_KIND;
  if (!KINDS.includes(value)) throw new Error(t("pack.kind_invalid"));
  return value;
}

function readPetTier(value, kind) {
  if (value === undefined) return undefined;
  if (kind !== "pet" || ![1, 2, 3].includes(value)) throw new Error(t("pack.pet_tier.invalid"));
  return value;
}

/** Labels of the pet motions and poses a pack lacks; empty for characters. */
function missingForKind(pack) {
  if (pack?.kind !== "pet") return [];
  const missing = PET_EXPECTED.filter(item => !pack[item.where]?.[item.id]).map(item => item.label);
  const tier = pack.petTier ?? (pack.wallpaper ? 2 : 1);
  if (tier >= 2) {
    if (!pack.wallpaper) missing.push(t("pack.pet_tier.wallpaper"));
    if (!pack.grab) missing.push(t("pack.pet_tier.grab"));
  }
  return missing;
}

/** User-facing type for the .dpet preview. */
function previewKindLines(preview) {
  return preview?.kind === "pet" ? [t("pack.preview.kind_pet")] : [];
}

function importPreviewDescription(pack, { activate = false } = {}) {
  const included = [pack.persona || pack.characterCard ? t("pack.preview.part_card") : null,
    pack.states?.idle ? t("pack.preview.part_pet") : null, pack.wallpaper ? t("pack.preview.part_wallpaper") : null]
    .filter(Boolean).join(t("common.list_separator")) || t("pack.preview.part_fallback");
  const lines = [t("pack.preview.name", { name: pack.name || pack.id }),
    t("pack.preview.version", { version: pack.version || t("pack.preview.version_missing") }), ...previewKindLines(pack),
    t("pack.preview.includes", { parts: included }), t("pack.preview.actions", { count: (pack.actions || []).length })];
  if (!activate) lines.push(t("pack.preview.no_switch"));
  return lines.join("\n");
}

function packImportConfirmation(pack, detail) {
  return { type: "question", title: t("pack.preview.title"),
    message: t("characters.import_confirm", { name: pack.name || pack.id }), detail,
    buttons: [t("characters.cancel"), t("pack.import.confirm")], defaultId: 1, cancelId: 0, noLink: true };
}

function packUpdateOnlyConfirmation(detail) {
  return { type: "question", title: t("pack.duplicate.title"), message: t("pack.duplicate.message"),
    detail: detail + "\n" + t("pack.duplicate.detail"),
    buttons: [t("pack.duplicate.update_only"), t("characters.cancel")], defaultId: 0, cancelId: 1, noLink: true };
}

module.exports = { KINDS, DEFAULT_KIND, PET_EXPECTED, readKind, readPetTier, missingForKind, previewKindLines,
  importPreviewDescription, packImportConfirmation, packUpdateOnlyConfirmation };
