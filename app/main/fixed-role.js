"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { product, resourceDir } = require("../lib/independent");
const { validateCard } = require("../lib/character-cards");
const { getLanguage, t } = require("../lib/i18n");

function assertEditable() {
  if (product) throw new Error(t("independent.read_only"));
}

// Do not seed the user store or resolve this product via its card overrides.
// Only the signed-off resource directory for the running version is eligible.
let cards;
function loadCards() {
  const root = resourceDir();
  const file = path.join(root, "cards.json");
  if (!fs.lstatSync(file).isFile()) throw new Error(t("independent.unavailable"));
  const source = JSON.parse(fs.readFileSync(file, "utf8"));
  return Object.fromEntries(product.languages.map(lang => {
    const data = source[lang];
    const card = validateCard({ spec: "chara_card_v2", spec_version: "2.0", data });
    if (data.name !== product.names[lang] || !data.description.trim() || !data.personality.trim()) {
      throw new Error(t("independent.unavailable"));
    }
    return [lang, card];
  }));
}

function archive(dir) {
  const files = fs.readdirSync(dir, { withFileTypes: true });
  const name = product.roleId + ".dpet";
  if (!fs.lstatSync(dir).isDirectory() || files.length !== 1 || !files[0].isFile() || files[0].name !== name) {
    throw new Error(t("independent.unavailable"));
  }
  return path.join(dir, name);
}

function fixedRole(dir, cacheDir) {
  try {
    const visual = require("../lib/packs").readDpetPack(archive(dir), cacheDir, { reuseValidated: true });
    if (visual?.id !== product.roleId) throw new Error(t("independent.unavailable"));
    cards ??= loadCards();
    const card = structuredClone(cards[getLanguage()]);
    const { data } = card;
    const persona = { displayName: data.name, greeting: data.first_mes,
      systemPrompt: data.system_prompt, summary: data.description };
    return { ...visual, cardId: visual.id, resourcePackId: visual.id, name: data.name,
      behaviorTree: visual.behaviorTree ?? require("../lib/generic-scripts").defaultBehavior,
      personalityTraitPool: undefined, card, characterCard: card, persona };
  } catch (error) {
    throw new Error(t("independent.unavailable"), { cause: error });
  }
}

module.exports = { archive, fixedRole, assertEditable };
