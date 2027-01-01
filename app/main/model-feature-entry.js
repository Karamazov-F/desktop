const { BrowserWindow, dialog } = require("electron");
const { modelAvailability } = require("../lib/model-availability");
const { modelSetupText } = require("../lib/model-providers");
const { loadSettings } = require("./state");
const { t } = require("../lib/i18n");

const setup = {
  disabled: ['models.setup.disabled', "deepseekEnabled"],
  "missing-key": ['models.setup.missing_key', "deepseekApiKey"],
  "unreadable-key": ['models.setup.unreadable_key', "deepseekApiKey"],
  "incomplete-connection": ['models.setup.incomplete', "modelProvider"],
};

function setupChoice(settings = loadSettings()) {
  const choice = setup[modelAvailability(settings)];
  if (!choice) return null;
  let field = choice[1];
  if (field === "modelProvider") {
    const connection = settings.modelConnection;
    const fields = { EWORKSPACE: "modelWorkspaceId", EREGION: "modelRegion",
      EPROTOCOL: "modelProtocol", EBASEURL: "customBaseUrl", EMODEL: "deepseekModel" };
    if (Object.hasOwn(fields, connection?.configError)) field = fields[connection.configError];
    else if (connection?.providerId === "custom" && !connection.baseUrl) field = "customBaseUrl";
    else if (connection?.baseUrl && !connection.model && connection.providerId !== "chatgpt") field = "deepseekModel";
  }
  return { text: modelSetupText(choice[0]), textKey: choice[0], field };
}

function openModelSettings(choice) {
  require("./workspace").openPage("models", choice.field);
}

async function offerSetup(choice, contents) {
  const workspace = require("./workspace");
  const parent = contents && (workspace.nativeWindowFor(contents) || BrowserWindow.fromWebContents(contents));
  const options = { type: "info", title: t('models.setup.title'), message: choice.text,
    buttons: [t('menu.setup_go'), t('menu.setup_later')], defaultId: 1, cancelId: 1, noLink: true };
  const result = await (parent && !parent.isDestroyed() && parent.isVisible()
    ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  if (result.response === 0) openModelSettings(choice);
}

module.exports = { setupChoice, offerSetup, openModelSettings };
