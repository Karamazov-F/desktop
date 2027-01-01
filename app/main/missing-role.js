"use strict";
// The role the settings point at can be gone: the bundled characters were removed from
// the repository, or a pack was deleted outside the app. Boot then moves to the first
// installed role and says once, in a neutral system notice, who that is. Chat history
// under the old id stays on disk. With no role installed nothing is switched; the
// menu offers the import instead (pet-menu-model).
const fs = require("node:fs");
const { chatLogPath } = require("../lib/chat-log");

// Before the bundled characters were removed an unset packId meant this pack. Its chat
// history tells an existing install apart from a fresh one, which has nothing to announce.
const LEGACY_DEFAULT_ROLE_ID = "xiao-jing";

function previousRoleId(settings, userData, exists = fs.existsSync) {
  if (settings && settings.packId) return settings.packId;
  return exists(chatLogPath(userData, LEGACY_DEFAULT_ROLE_ID)) ? LEGACY_DEFAULT_ROLE_ID : "";
}

// A role is installed when its own animation pack is. A card row outlives its pack: an
// edited card of a removed bundled role, or an imported card once bound to one, is still
// listed but would wear another role's sprites. A card left unbound follows the first
// installed pack by the user's choice, so it counts as installed.
function installed(role, packIds) {
  const own = role.resourcePackId === undefined ? role.id : role.resourcePackId;
  return own == null || packIds.has(own);
}

// The switch to make, or null: the role is still there, none was chosen, or none is
// installed. packs are the installed animation packs, roles the role list built on them.
function plan({ settings, roles, packs, userData, exists }) {
  const previous = previousRoleId(settings, userData, exists);
  if (!previous) return null;
  const packIds = new Set(packs.map((pack) => pack.id));
  const live = roles.filter((role) => installed(role, packIds));
  if (live.some((role) => role.id === previous)) return null;
  const next = live[0];
  if (!next) return null;
  return { from: previous, to: next.id, name: next.persona?.displayName || next.name || "" };
}

// Persists the switch so the notice is shown once; a failed save still announces the role
// on screen, which is the first installed one either way.
function reconcileMissingRole({ settings, roles, packs, userData, save, notify, t, exists }) {
  const change = plan({ settings, roles, packs, userData, exists });
  if (!change) return null;
  try { save({ packId: change.to }); }
  catch (error) { console.warn("missing role switch not saved", error && error.message); }
  notify(change.name ? t("roles.switched_missing", { name: change.name }) : t("roles.switched_missing_unnamed"));
  return change;
}

// Boot's entry: the notice joins the startup data notices, shown after the privacy dialog.
// A failure is logged and boot goes on: the windows then show the role as it resolves.
function reconcileAtBoot({ state = require("./state"), report = require("../lib/settings").reportDataRecovery,
  t = require("../lib/i18n").t, log = console } = {}) {
  try {
    return reconcileMissingRole({ settings: state.loadSettings(), roles: state.allPacks(), packs: state.rawPacks(),
      userData: state.userData(), save: state.saveSettings, notify: report, t });
  } catch (error) {
    log.error("missing role check failed", error && error.message);
    return null;
  }
}

module.exports = { LEGACY_DEFAULT_ROLE_ID, previousRoleId, plan, reconcileMissingRole, reconcileAtBoot };
