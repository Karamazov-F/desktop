"use strict";
const { t } = require("./i18n");
function idlePosture(value) {
  if (value === undefined) return undefined;
  if (!["lie", "sit", "stand"].includes(value)) throw new Error(t("pack.animation.idle_posture"));
  return value;
}
module.exports = { idlePosture };
