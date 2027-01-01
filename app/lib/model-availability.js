const { modelSetupText } = require("./model-providers");

function modelAvailability(settings) {
  if (!settings?.deepseekEnabled) return "disabled";
  const connection = settings.modelConnection;
  if (connection?.providerId === "chatgpt") return "incomplete-connection";
  if (connection?.keyStatus === "unreadable" || (!settings.deepseekApiKey && settings.deepseekApiKeyEnc)) return "unreadable-key";
  if (connection && (connection.configError || !connection.baseUrl || !connection.model)) return "incomplete-connection";
  return (connection?.apiKey || settings.deepseekApiKey) ? "ready" : "missing-key";
}

module.exports = { get MODEL_SETUP_HINT() { return modelSetupText(); }, modelAvailability };
