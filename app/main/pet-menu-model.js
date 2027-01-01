"use strict";
const { app } = require("electron");
const { state, currentPack, loadSettings } = require("./state");
const { isPackaged } = require("../lib/paths");
const { formatDisplay } = require("../lib/hotkeys");
const hotEdit = require("../lib/prompt-hot-edit");
const { PRODUCT_NAME } = require("../lib/brand");
const { product } = require("../lib/independent");
const { t, formatDate, formatNumber } = require("../lib/i18n");
const { features } = require("../lib/feature-registry");

function travelReasonKey(to, pack, snapshot) {
  if (to === "wallpaper" && !pack?.wallpaper) return "menu.reason.no_wallpaper";
  if (!snapshot?.allowed[to]) return "menu.reason.display_off";
  if (!snapshot.available[to]) return "menu.reason.display_unavailable";
  if (state.hiddenByFullscreen) return "menu.reason.fullscreen";
  if (features.tarot.available() && require("./tarot").isOpen()) return "menu.reason.tarot_open";
  if (snapshot.travel) return "menu.reason.traveling";
  return snapshot.space === to ? "menu.reason.already_here" : "";
}

function build(source) {
  const windows = require("./windows");
  const tray = require("./tray");
  const pet = require("./pet-window");
  const runtime = require("./pet-space-runtime").getActive();
  const snapshot = runtime?.space?.snapshot();
  const settings = loadSettings();
  const pack = currentPack();
  const identity = { ...require("./pet-life").getActive()?.snapshot() };
  delete identity.intentId;
  const actions = windows.menuActions(pack);
  const facingReason = !identity.roleId || identity.roleId !== pack?.id ? t("menu.reason.role_not_ready")
    : identity.surface === "wallpaper" && !pack.wallpaper?.ground ? t("menu.reason.no_facing") : "";
  const commands = new Map();
  const actionTypes = new Map();
  function item(id, label, icon, run, extra = {}) {
    if (run && !extra.reason) commands.set(id, run);
    return { id, label, icon, ...extra };
  }
  const shortcut = (kind, key) => key && state.hotkeyBind?.[kind] === true ? formatDisplay(key) : "";
  const notice = tray.getDisplayStatusEntry();
  const interactions = [
    item("voice", t("menu.voice"), "mic", () => require("./voice").toggleVoiceHotkey(),
      { shortcut: shortcut("voice", tray.currentVoiceHotkey()) }),
    ...actions.map(action => {
      const id = "action:" + action.id;
      actionTypes.set(id, action.behavior?.type);
      return item(id, action.label, "activity", () => pet.sendPlay(null, null, null, {
        behavior: action.behavior, identity, menuFeedback: true,
      }), { reason: !identity.roleId || identity.roleId !== pack?.id ? t("menu.reason.role_not_ready") : "" });
    }),
    item("face-left", t("menu.face_left"), "chevron-left", () => pet.sendFacing("left", identity), { reason: facingReason }),
    item("face-right", t("menu.face_right"), "chevron-right", () => pet.sendFacing("right", identity), { reason: facingReason }),
  ];
  const quiet = runtime?.quiet;
  function quietMenu() {
    const until = quiet.until();
    const label = until ? t("menu.quiet.until", { time: formatDate(until, { hour: "2-digit", minute: "2-digit" }) })
      : t("menu.quiet");
    const run = minutes => {
      const current = require("./pet-space-runtime").getActive()?.quiet;
      if (current === quiet && (minutes ? quiet.start(pack.id, minutes) : quiet.finish(pack.id))) return { ok: true };
      return { ok: false, error: t("menu.updated"), errorKey: "menu.updated" };
    };
    return item("quiet", label, "pause", null, { children: [
      ...(until ? [item("quiet:end", t("menu.quiet.end"), "play", () => run())] : []),
      ...quiet.minutes.map(n => item("quiet:" + n, t("menu.quiet.minutes", { count: formatNumber(n) }), "", () => run(n))),
    ] });
  }
  const play = runtime?.play?.owns(pack) && runtime.play.menuSnapshot();
  function playCommand(type) {
    if (require("./pet-space-runtime").getActive() === runtime &&
        (type === "open" ? runtime.play.openBag(play) : runtime.play.command({ type, kind: "cursor", session: play.session, owner: play.owner }))) return { ok: true };
    return { ok: false, error: t("play.busy"), errorKey: "play.busy" };
  }
  const developer = hotEdit?.hotEditMenuEntry({ packaged: isPackaged(), openFile: windows.openPromptHotEdit });
  const items = [
    // No role installed: the import is the one thing to do, so it leads the menu.
    ...(pack || product ? [] : [item("import-role", t("menu.no_role_import"), "folder", () => { void windows.importPackDialog(); })]),
    ...(notice ? [item("display-details", t("menu.display_details"), "triangle-alert", () => {
      if (tray.getDisplayStatusEntry() !== notice) return { ok: false, error: t("menu.display_stale"), errorKey: "menu.display_stale" };
      notice.click();
    }, { shortcut: notice.label })] : []),
    item("compose", t("menu.compose"), "message-circle", () => windows.revealPetChat()),
    item("chat", t("menu.chat"), "external-link", windows.openChatWindow,
      { shortcut: source === "pet" ? t("menu.shortcut_double_click") : "" }),
    ...(source === "tray" ? [item("history", t("menu.history"), "house", tray.openCompanionSpace)] : []),
    item("interactions", t("menu.interactions"), "hand", null, { children: interactions }),
    ...(play ? [
      ...(play.owner.surface === "wallpaper" ? [] : [item("play-mode", t(play.mode ? "play.stop" : "play.cursor"), play.mode ? "pause" : "play",
        () => playCommand(play.mode ? "stop" : "start"))]),
      item("play-bag", t("play.bag"), "sparkles", () => playCommand("open")),
    ] : []),
    ...(pack?.id && quiet ? [quietMenu()] : []),
    item("toggle-hidden", settings.hidden ? t("menu.show") : t("menu.hide"), settings.hidden ? "monitor" : "eye-off",
      tray.toggleHidden, { shortcut: shortcut("hide", settings.hideHotkey), divider: true }),
    ...(runtime?.nest?.canShow() ? [item("toggle-nest", t(settings.nestVisible ? "menu.nest.hide" : "menu.nest.show"), "house",
      () => tray.toggleNest(pack?.id))] : []),
    ...[["desktop", t("menu.summon"), "monitor"], ["wallpaper", t("menu.to_wallpaper"), "image"]].map(([to, label, icon]) => {
      const key = travelReasonKey(to, pack, snapshot);
      return item("space:" + to, label, icon, () => {
        const active = require("./pet-space-runtime").getActive();
        const errorKey = travelReasonKey(to, currentPack(), active?.space?.snapshot());
        if (errorKey) return { ok: false, error: t(errorKey), errorKey };
        return active.moveTo(to, { reason: "menu" });
      }, { reason: key && t(key) });
    }),
    ...(features.tarot.available() ? [item("tarot", t("menu.tarot"), "sparkles", () => {
      if (!features.tarot.available()) return { ok: false };
      const setup = require("./model-feature-entry").setupChoice();
      if (setup) return { setup };
      try { require("./tarot").openTarot(); }
      catch (error) { require("./tarot").reportOpenError(error); }
    }, { divider: true })] : []),
    item("chatter", t("menu.chatter"), "message-circle", () => {
      const setup = require("./model-feature-entry").setupChoice(require("./state").chatterContext().settings);
      if (setup) return { setup };
      void windows.runChatter("chatter", { userInitiated: true }).catch(console.warn);
    }),
    item("settings", t("menu.settings"), "settings", windows.openSettingsWindow, { divider: true }),
    ...(developer ? [item("developer", t("menu.developer"), "wrench", null, {
      children: developer.submenu.map(entry => item(entry.id, entry.label, "", entry.click,
        { reason: entry.enabled === false ? t("menu.no_editable_file") : "" })) })] : []),
    ...(source === "tray" ? [item("quit", t("menu.quit", { product: product ? t("app.name") : PRODUCT_NAME }), "x", () => app.quit(), { divider: true })] : []),
  ];
  return { commands, actionTypes, view: { items, name: pack?.persona?.displayName || pack?.name || t("menu.default_name") } };
}
module.exports = { build };
