/**
 * Model providers for settings and chat/vision requests.
 * Display names can be localized. Provider ids are stable.
 * Preset hosts are fixed. Only「自定义」stores a user-entered OpenAI-compatible base URL.
 */
const CHAT = "chat-completions";
const REGIONS = {
  cn: "models.region.cn",
  intl: "models.region.intl",
  us: "models.region.us",
  hk: "models.region.hk",
  "cn-beijing": "models.region.beijing",
  "ap-southeast-1": "models.region.singapore",
  "us-east-1": "models.region.virginia",
  "ap-northeast-1": "models.region.tokyo",
  "eu-central-1": "models.region.frankfurt",
  "cn-hongkong": "models.region.hk",
};
const QWEN_WORKSPACE_REGIONS = Object.keys(REGIONS).slice(4);
// Regional API Key entries: https://www.alibabacloud.com/help/en/model-studio/regions/#regional-access-information
const QWEN_KEY_PAGES = {
  "cn-beijing": "https://modelstudio.console.alibabacloud.com/cn-beijing/model/settings/api-key",
  "ap-southeast-1": "https://modelstudio.console.alibabacloud.com/ap-southeast-1/model/settings/api-key",
  "us-east-1": "https://modelstudio.console.alibabacloud.com/us-east-1/model/settings/api-key",
  "ap-northeast-1": "https://modelstudio.console.alibabacloud.com/ap-northeast-1/model/settings/api-key",
  "eu-central-1": "https://modelstudio.console.alibabacloud.com/eu-central-1/model/settings/api-key",
  "cn-hongkong": "https://modelstudio.console.alibabacloud.com/cn-hongkong/model/settings/api-key",
};
const STEPFUN_KEY_PAGES = {
  cn: "https://platform.stepfun.com/interface-key",
  intl: "https://platform.stepfun.ai/interface-key",
};

function providerText(key, params, fallback) {
  const { tOr } = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
  return tOr(key, params, fallback);
}

function modelSetupText(key, params) {
  const { tOr } = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
  return (key && tOr(key, params, "")) || tOr("errors.model.setup_hint", undefined, "Set up a model in Model & voice first.");
}

function preset(id, label, baseUrl, fields = {}) {
  return {
    id, get label() { return typeof label === "function" ? label() : label; },
    baseUrl, textModels: [], visionModels: [], defaultText: "", defaultVision: "",
    ...fields,
  };
}

function regions(addresses) {
  return Object.entries(addresses).map(([id, baseUrl]) => ({ id, get label() { return providerText(REGIONS[id]); }, baseUrl }));
}

const PROVIDERS = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    // https://api-docs.deepseek.com/
    keyPage: "https://platform.deepseek.com/api_keys",
    // https://api-docs.deepseek.com/quick_start/pricing (2026-10): live ids are
    // deepseek-flash and deepseek-v4-pro. deepseek-v4-flash still routes to Flash.
    // deepseek-chat / deepseek-reasoner were discontinued 2026-07-24.
    textModels: ["deepseek-flash", "deepseek-v4-pro", "deepseek-v4-flash"],
    visionModels: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
    defaultText: "deepseek-flash",
    defaultVision: "deepseek-flash",
    toolChoiceNone: [CHAT],
  },
  {
    id: "openai",
    label: "OpenAI",
    protocols: [CHAT, "responses"],
    optionalFields: ["organization", "project"],
    baseUrl: "https://api.openai.com/v1",
    // https://developers.openai.com/api/docs/quickstart
    keyPage: "https://platform.openai.com/api-keys",
    // platform.openai.com/docs/models (2026-10). Each id below has a model page
    // that still lists chat completions plus image input. Defaults stay the
    // previous mini ids.
    textModels: [
      "gpt-4.1-mini",
      "gpt-6-luna",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-4.1",
      "gpt-4o",
      "gpt-4o-mini",
    ],
    visionModels: [
      "gpt-4o-mini",
      "gpt-4.1-mini",
      "gpt-6-luna",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-4.1",
      "gpt-4o",
    ],
    defaultText: "gpt-4.1-mini",
    defaultVision: "gpt-4o-mini",
    toolChoiceNone: [CHAT, "responses"],
  },
  {
    id: "gemini",
    label: "Gemini",
    protocols: [CHAT, "interactions"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    // https://aistudio.google.com/docs/api-key
    keyPage: "https://aistudio.google.com/apikey",
    // https://ai.google.dev/gemini-api/docs/models (updated 2026-10-13).
    // gemini-2.0-flash is shut down. 2.5 remains for existing users; new
    // projects are pointed at gemini-3.8-flash, so that is the default.
    textModels: [
      "gemini-3.8-flash",
      "gemini-4-argon",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
      "gemini-2.5-flash-lite",
    ],
    visionModels: [
      "gemini-3.8-flash",
      "gemini-4-argon",
      "gemini-3.6-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
      "gemini-2.5-flash-lite",
    ],
    defaultText: "gemini-3.8-flash",
    defaultVision: "gemini-3.8-flash",
    toolChoiceNone: ["interactions"],
  },
  {
    id: "claude",
    label: "Claude",
    protocols: ["messages", CHAT],
    optionalFields: ["workspaceId"],
    baseUrl: "https://api.anthropic.com/v1",
    // https://platform.claude.com/docs/en/get-api-key
    keyPage: "https://platform.claude.com/keys/api-keys",
    // https://docs.anthropic.com/en/docs/about-claude/models (2026-10).
    // Current API ids; each accepts text and image input.
    textModels: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5", "claude-fable-5-1"],
    visionModels: ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5", "claude-fable-5-1"],
    defaultText: "claude-sonnet-5-5",
    defaultVision: "claude-sonnet-5-5",
    toolChoiceNone: ["messages"],
  },
  preset("qwen", () => providerText("models.provider.qwen", undefined, "Qwen"), "https://dashscope.aliyuncs.com/compatible-mode/v1", {
    keyPages: {
      ...QWEN_KEY_PAGES,
      cn: QWEN_KEY_PAGES["cn-beijing"],
      intl: QWEN_KEY_PAGES["ap-southeast-1"],
      us: QWEN_KEY_PAGES["us-east-1"],
      hk: QWEN_KEY_PAGES["cn-hongkong"],
    },
    regions: [
      ...regions({
        cn: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        intl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        us: "https://dashscope-us.aliyuncs.com/compatible-mode/v1",
        hk: "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1",
      }),
      ...QWEN_WORKSPACE_REGIONS.map(id => ({
        id, get label() { return providerText("models.region.workspace", { region: providerText(REGIONS[id]) }); }, needsWorkspace: true,
      })),
    ],
    optionalFields: ["workspaceId"],
  }),
  preset("kimi", "Kimi", "https://api.moonshot.cn/v1", {
    regions: regions({ cn: "https://api.moonshot.cn/v1", intl: "https://api.moonshot.ai/v1" }),
    keyPages: {
      // https://platform.kimi.com/docs/get-api-key
      cn: "https://platform.kimi.com/console/api-keys",
      // https://platform.kimi.ai/docs/get-your-api-key
      intl: "https://platform.kimi.ai/console/api-keys",
    },
    toolChoiceNone: [CHAT],
  }),
  preset("glm", () => providerText("models.provider.glm", undefined, "Zhipu GLM"), "https://open.bigmodel.cn/api/paas/v4", {
    regions: regions({ cn: "https://open.bigmodel.cn/api/paas/v4", intl: "https://api.z.ai/api/paas/v4" }),
    keyPages: {
      // https://docs.bigmodel.cn/cn/guide/start/quick-start
      cn: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
      // https://docs.z.ai/guides/overview/quick-start
      intl: "https://z.ai/manage-apikey/apikey-list",
    },
  }),
  preset("doubao", () => providerText("models.provider.doubao", undefined, "Doubao"), "https://ark.cn-beijing.volces.com/api/v3", {
    // https://console.volcengine.com/ark/region%3Acn-beijing/docs/quick-start
    keyPage: "https://ark.volcengine.com/region:cn-beijing/apikey",
  }),
  preset("minimax", "MiniMax", "https://api.minimax.cn/v1", {
    regions: regions({ cn: "https://api.minimax.cn/v1", intl: "https://api.minimax.io/v1" }),
    keyPages: {
      // https://platform.minimax.cn/docs/guides/quickstart-preparation
      cn: "https://platform.minimax.cn/console/keys",
      // https://platform.minimax.io/docs/guides/quickstart-preparation
      intl: "https://platform.minimax.io/console/keys",
    },
  }),
  preset("stepfun", () => providerText("models.provider.stepfun", undefined, "StepFun"), "https://api.stepfun.com/v1", {
    regions: regions({ cn: "https://api.stepfun.com/v1", intl: "https://api.stepfun.ai/v1" }),
    // https://platform.stepfun.com/docs/zh/quickstart/overview.md
    // https://platform.stepfun.ai/docs/en/quickstart/overview.md
    keyPages: STEPFUN_KEY_PAGES,
  }),
  preset("step-plan", () => providerText("models.provider.step_plan", undefined, "StepFun Step Plan"), "https://api.stepfun.com/step_plan/v1", {
    regions: regions({ cn: "https://api.stepfun.com/step_plan/v1", intl: "https://api.stepfun.ai/step_plan/v1" }),
    // https://platform.stepfun.com/docs/zh/step-plan/quick-start.md
    // https://platform.stepfun.ai/docs/en/step-plan/quick-start.md
    keyPages: STEPFUN_KEY_PAGES,
  }),
  preset("qianfan", () => providerText("models.provider.qianfan", undefined, "Baidu Qianfan"), "https://qianfan.baidubce.com/v2", {
    optionalFields: ["appId"],
    // https://cloud.baidu.com/doc/qianfan-docs/s/Fm9l6ocai
    keyPage: "https://console.bce.baidu.com/iam/#/iam/apikey/list",
  }),
  preset("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", {
    // https://openrouter.ai/agents
    keyPage: "https://openrouter.ai/settings/keys",
  }),
  preset("xai", "xAI", "https://api.x.ai/v1", {
    protocols: [CHAT, "responses"],
    toolChoiceNone: [CHAT, "responses"],
    // https://docs.grok.com/developers/rest-api-reference/inference
    keyPage: "https://console.x.ai/team/default/api-keys",
  }),
  preset("chatgpt", () => providerText("models.provider.chatgpt"), "", { auth: "oauth", status: "eligibility-pending", protocols: [] }),
  {
    id: "custom",
    get label() { return providerText("models.provider.custom"); },
    baseUrl: "",
    textModels: [],
    visionModels: [],
    defaultText: "",
    defaultVision: "",
  },
].map(provider => Object.defineProperties({ tools: "unknown" }, Object.getOwnPropertyDescriptors(provider)));

const PROVIDER_IDS = PROVIDERS.map((item) => item.id);

function isProviderId(id) {
  return PROVIDER_IDS.includes(id);
}

function providerById(id) {
  return PROVIDERS.find((item) => item.id === id) || PROVIDERS[0];
}

function providerKeyPage(id, regionId = "") {
  if (!isProviderId(id) || typeof regionId !== "string") return null;
  const provider = providerById(id);
  if (provider.regions) {
    if (!provider.regions.some(region => region.id === regionId)) return null;
    return provider.keyPages?.[regionId] || null;
  }
  return regionId === "" ? provider.keyPage || null : null;
}

function invalidConnection(configError, errorKey) {
  return { configError, errorKey };
}

function resolveProviderConnection(providerId, config = {}) {
  if (!isProviderId(providerId)) return invalidConnection("EPROVIDER", "errors.model.provider_invalid");
  const provider = providerById(providerId);
  if (provider.auth === "oauth") return invalidConnection("EOAUTH_PENDING", "errors.model.oauth_pending");
  const supported = provider.protocols || [CHAT];
  const protocol = config.protocol || supported[0];
  if (!supported.includes(protocol)) return invalidConnection("EPROTOCOL", "errors.model.protocol_invalid");
  const region = config.region || provider.regions?.[0]?.id || "";
  const endpoint = provider.regions?.find(item => item.id === region);
  if (region && !endpoint) return invalidConnection("EREGION", "errors.model.region_invalid");
  let baseUrl = endpoint?.baseUrl || provider.baseUrl;
  if (providerId === "custom") baseUrl = config.baseUrl;
  if (endpoint?.needsWorkspace) {
    const workspace = String(config.workspaceId || "").trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workspace)) {
      return invalidConnection("EWORKSPACE", "errors.model.workspace_invalid");
    }
    baseUrl = `https://${workspace}.${region}.maas.aliyuncs.com/compatible-mode/v1`;
  }
  if (protocol === "interactions") baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  return { providerId, protocol, region, baseUrl };
}

/**
 * Whether tool_choice "none" is documented for this provider and wire. Only verified pairs say yes
 * (GLM accepts only auto, Doubao has no tool_choice, the rest are unverified); callers drop the
 * tools instead. A request without a provider is the legacy DeepSeek chat default.
 */
function supportsToolChoiceNone(connection) {
  if (!connection?.providerId) return true;
  const resolved = resolveProviderConnection(connection.providerId, connection);
  return !resolved.configError && Boolean(providerById(resolved.providerId).toolChoiceNone?.includes(resolved.protocol));
}

/** The native Claude wire rejects a history with tool_use blocks when no tools are declared. */
function requiresDeclaredTools(connection) {
  if (!connection?.providerId) return false;
  const resolved = resolveProviderConnection(connection.providerId, connection);
  return !resolved.configError && resolved.protocol === "messages";
}

function providerConnection(providerId, config) {
  const resolved = resolveProviderConnection(providerId, config);
  if (resolved.configError) {
    throw Object.assign(new Error(modelSetupText(resolved.errorKey)), { code: resolved.configError });
  }
  return resolved;
}

function customToolIdentity({ model, protocol, baseUrl }) {
  let address = String(baseUrl || "").trim();
  try { address = new URL(address).toString().replace(/\/$/, ""); }
  catch { /* An incomplete draft is different from a saved address. */ }
  return JSON.stringify([String(model || "").trim(), protocol || CHAT, address]);
}

function customOrigin(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

function uiState(id) {
  const provider = providerById(id);
  const custom = provider.id === "custom";
  return {
    id: provider.id,
    label: provider.label,
    showHost: custom,
    showMenu: !custom && (provider.textModels.length > 0 || provider.visionModels.length > 0),
    auth: provider.auth || "api-key",
    status: provider.status || "available",
    protocols: (provider.protocols || [CHAT]).slice(),
    regions: (provider.regions || []).slice(),
    optionalFields: (provider.optionalFields || []).slice(),
    textModels: provider.textModels.slice(),
    visionModels: provider.visionModels.slice(),
    defaultText: provider.defaultText,
    defaultVision: provider.defaultVision,
  };
}

/**
 * Toggle the settings form pieces that depend on the provider.
 * Custom hides the model arrows and shows the host row. Presets do the opposite.
 */
function applyProviderForm(doc, providerId) {
  const ui = uiState(providerId);
  const label = doc.getElementById("providerButtonText");
  if (label) label.textContent = ui.label;
  const host = doc.getElementById("customHostBlock");
  if (host) host.hidden = !ui.showHost;
  for (const id of ["textModelArrow", "visionModelArrow"]) {
    const arrow = doc.getElementById(id);
    if (arrow) arrow.hidden = !ui.showMenu;
  }
  for (const id of ["textCombo", "visionCombo"]) {
    const combo = doc.getElementById(id);
    if (combo && combo.classList && typeof combo.classList.toggle === "function") {
      combo.classList.toggle("combo-plain", !ui.showMenu);
    }
  }
  for (const id of ["deepseekModel", "visionModel"]) {
    const input = doc.getElementById(id);
    if (input) input.placeholder = ui.showMenu ? "" : providerText('models.name_placeholder');
  }
  return ui;
}

function requestHost(baseUrl) {
  return new URL(baseUrl).hostname;
}

function normalizeBase(baseUrl) {
  return String(baseUrl || "").replace(/\/+$/, "");
}

/**
 * Assemble one chat-completions call for the current provider.
 * DeepSeek keeps its thinking flag. Claude's OpenAI-compatible endpoint
 * rejects temperature below 1 on current models, so that field is left out.
 * Every other preset and「自定义」use the OpenAI-compatible JSON body.
 */
function buildChatRequest(opts) {
  const apiKey = opts && opts.apiKey;
  if (!apiKey) {
    const err = new Error("missing api key");
    err.code = "EAPIKEY";
    throw err;
  }
  const baseUrl = normalizeBase(opts.baseUrl);
  if (!baseUrl) {
    const err = new Error(providerText('errors.model.custom_url_required'));
    err.code = "EBASEURL";
    throw err;
  }
  let host = "";
  try {
    host = requestHost(baseUrl);
  } catch {
    const err = new Error(providerText('errors.model.url_invalid'));
    err.code = "EBASEURL";
    throw err;
  }
  const model = String(opts.model || "").trim();
  if (!model) {
    const err = new Error(providerText('errors.model.name_required'));
    err.code = "EMODEL";
    throw err;
  }
  const anthropic = host === "api.anthropic.com";
  const deepseek = host === "api.deepseek.com";
  const kimi = host === "api.moonshot.cn" || host === "api.moonshot.ai";
  const body = {
    model,
    messages: opts.messages?.map(message => {
      if (!Object.hasOwn(message, "providerItems") && !Object.hasOwn(message, "isError")) return message;
      const { providerItems, isError, ...chatMessage } = message;
      const original = kimi && providerItems?.wire === "kimi-chat" ? providerItems.items?.[0] : null;
      return message.role === "assistant" && original?.role === "assistant" ? original : chatMessage;
    }),
    stream: false,
  };
  const minimax = host === "api.minimax.cn" || host === "api.minimax.io";
  const openAIReasoning = host === "api.openai.com" && /^(?:gpt-(?:[5-9]|[1-9][0-9])|o[1-9])(?:[.-]|$)/i.test(model);
  if (!anthropic && !minimax && !openAIReasoning && opts.temperature != null) body.temperature = opts.temperature;
  if (opts.maxTokens != null) body[openAIReasoning || minimax ? "max_completion_tokens" : "max_tokens"] = opts.maxTokens;
  if (minimax) body.reasoning_split = true;
  if (opts.tools && opts.tools.length) {
    body.tools = opts.tools;
    body.tool_choice = opts.toolChoice;
  }
  if (deepseek && opts.thinking) body.thinking = { type: opts.thinking };
  return {
    url: `${baseUrl}/chat/completions`,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body,
    host,
    wire: kimi ? "kimi-chat" : deepseek ? "deepseek" : anthropic ? "anthropic" : "openai",
  };
}

const providerApi = {
  modelSetupText,
  PROVIDERS,
  PROVIDER_IDS,
  isProviderId,
  providerById,
  providerKeyPage,
  uiState,
  applyProviderForm,
  buildChatRequest,
  providerConnection,
  customToolIdentity,
  customOrigin,
  supportsToolChoiceNone,
  requiresDeclaredTools,
  resolveProviderConnection,
};

if (typeof module === "object" && module.exports) {
  module.exports = providerApi;
} else {
  globalThis.PetProviders = providerApi;
}
