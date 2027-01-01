const { t } = require("./i18n");
const promptConfig = require("./prompt-config");
const { availableActions, behaviorIds, emotionIds, MOVE_DIRECTIONS, surfaceCapabilities, validateMovement, resolveBehavior } = require("./capability-catalog");

const { destinationSchema } = require("./model-position");
const [NEST_TOOL] = require("./feature-registry").features.nest.model.tools;

const TRAY_ACTIONS = ["sleep", "stretch", "meow", "wave", "happy", "walk", "run"];
function toolDefs({ memoryEnabled, indexedMemory, visionEnabled, actions, tarotEnabled = false,
  replyOptionsEnabled = false, dailyTarotEnabled = false, tarotAvailable = true, capabilities = { directions: [], rests: [] }, position, spaceTravel, nestEnabled }) {
  const tools = [
    {
      type: "function",
      function: {
        name: "play_action",
        description: promptConfig.loadJson("tools-general.json").playAction,
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              description: promptConfig.loadJson("tools-general.json").playActionId,
              enum: actions.length ? actions : ["idle"],
            },
          },
          required: ["action"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "pet_move_to",
        description: "Move to a horizontal target in the current space. Returns the actual position on arrival or interruption.",
        parameters: {
          type: "object",
          properties: {
            to: destinationSchema(position?.space),
            run: { type: "boolean", default: false },
          },
          required: ["to"],
        },
      },
    },
  ];
  if (!capabilities.directions.length) tools.pop();
  if (!actions.length) tools.shift();
  if (spaceTravel) tools.push({ type: "function", function: {
    name: "move_to_space", description: "Choose a space to move to: the wallpaper or the desktop.",
    parameters: { type: "object", properties: { to: { type: "string", enum: ["desktop", "wallpaper"] } }, required: ["to"] },
  } });
  if (nestEnabled) tools.push({ type: "function", function: {
    name: NEST_TOOL, description: t("pet.nest.tool", undefined, "en"),
    parameters: { type: "object", properties: { to: { type: "string", enum: ["inside", "outside"] } }, required: ["to"], additionalProperties: false },
  } });
  if (capabilities.rests.length) tools.push({ type: "function", function: {
    name: "set_pet_rest", description: promptConfig.loadJson("tools-general.json").setPetRest,
    parameters: { type: "object", properties: { posture: { type: "string", enum: capabilities.rests } }, required: ["posture"] },
  } });
  if (memoryEnabled) {
    if (indexedMemory) {
      const { description, parameters } = promptConfig.loadJson("tools-memory.json");
      tools.push({ type: "function", function: { name: "memory", description, parameters } });
    } else {
      tools.push({
      type: "function",
      function: {
        name: "remember",
        description: promptConfig.loadJson("tools-general.json").remember,
        parameters: {
          type: "object",
          properties: { fact: { type: "string" }, displayText: {
            type: "string", maxLength: require("./memory-display").MAX_TEXT,
            description: promptConfig.loadJson("tools-general.json").memoryDisplayText,
          } },
          required: ["fact"],
        },
      },
    });
    }
    tools.push({
        type: "function",
        function: {
          name: "forget",
          description: promptConfig.loadJson("tools-general.json").forget,
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
    });
  }
  if (visionEnabled) {
    tools.push({
      type: "function",
      function: {
        name: "glance_screen",
        description: promptConfig.loadJson("tools-general.json").glanceScreen,
        parameters: { type: "object", properties: {} },
      },
    });
  }
  if (tarotEnabled) tools.push(require("./tarot-reading").tarotTool());
  if (replyOptionsEnabled) tools.push(require("./reply-options").replyOptionsTool({ tarotAvailable }));
  if (dailyTarotEnabled) tools.push(require("./tarot-reading").dailyTarotTool());
  return tools;
}

function parseToolArgs(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function normalizeToolName(name) {
  return String(name || "").trim();
}

function allowedToolNames({ memoryEnabled, indexedMemory, visionEnabled, tarotEnabled = false,
  replyOptionsEnabled = false, dailyTarotEnabled = false, nestEnabled }) {
  const names = new Set(["play_action", "pet_move_to", "move_to_space", "set_pet_rest"]);
  if (nestEnabled) names.add(NEST_TOOL);
  if (memoryEnabled) {
    names.add(indexedMemory ? "memory" : "remember");
    names.add("forget");
  }
  if (visionEnabled) names.add("glance_screen");
  if (tarotEnabled) names.add("request_tarot_reading");
  if (replyOptionsEnabled) names.add("show_reply_options");
  if (dailyTarotEnabled) names.add("request_daily_tarot_reading");
  return names;
}

function validatePlayAction(pack, action, settings = {}) {
  const key = typeof action === "string" ? action.trim() : "";
  if (!key) return { ok: false, error: promptConfig.loadJson("tools-responses.json").missingAction };
  if (!availableActions(pack, settings).includes(key)) return { ok: false, error: promptConfig.loadText("tools-unknown-action.md", { action: key }) };
  return { ok: true, action: key };
}
function validateMove(args, capabilities) {
  if (!MOVE_DIRECTIONS.includes(args?.direction)) return { ok: false, error: promptConfig.loadJson("tools-responses.json").badDirection };
  return validateMovement(args, capabilities?.directions, { language: "en" });
}
function validateRest(pack, posture, settings) {
  return resolveBehavior({ type: "rest", posture }, surfaceCapabilities(pack, settings), { language: "en" });
}

const diaryTools = require("./diary-tools");

module.exports = {
  TRAY_ACTIONS,
  NEST_TOOL,
  availableActions,
  behaviorIds,
  emotionIds,
  toolDefs,
  parseToolArgs,
  normalizeToolName,
  allowedToolNames,
  validatePlayAction,
  validateMove,
  validateRest,
  diaryUserChatTools: diaryTools.diaryUserChatTools,
  diaryAutonomyTools: diaryTools.diaryAutonomyTools,
  diaryComposeTools: diaryTools.diaryComposeTools,
  diaryAllowedNamesForMode: diaryTools.allowedNamesForMode,
};
