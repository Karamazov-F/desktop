/**
 * Mode-scoped tool definitions for user_chat / autonomy / diary_compose.
 */
"use strict";
const promptConfig = require("./prompt-config");

function diaryUserChatTools({ memoryEnabled, openAllowed }) {
  const tools = [
    {
      type: "function",
      function: {
        name: "get_local_time",
        description: promptConfig.loadJson("tools-diary.json").getLocalTime,
        parameters: { type: "object", properties: {} },
      },
    },
  ];
  if (memoryEnabled) {
    tools.push(
      {
        type: "function",
        function: {
          name: "search_diary",
          description: promptConfig.loadJson("tools-diary.json").searchDiary,
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              date_from: { type: "string", description: promptConfig.loadJson("tools-diary.json").dateFrom },
              date_to: { type: "string", description: promptConfig.loadJson("tools-diary.json").dateTo },
              limit: { type: "number" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_diary_excerpt",
          description: promptConfig.loadJson("tools-diary.json").readDiaryExcerpt,
          parameters: {
            type: "object",
            properties: {
              entry_id: { type: "string" },
              chunk_id: { type: "string" },
            },
            required: ["entry_id"],
          },
        },
      }
    );
  }
  if (openAllowed) {
    tools.push({
      type: "function",
      function: {
        name: "open_diary",
        description: promptConfig.loadJson("tools-diary.json").openDiary,
        parameters: {
          type: "object",
          properties: {
            date: { type: "string" },
            entry_id: { type: "string" },
          },
        },
      },
    });
  }
  return tools;
}

function diaryAutonomyTools({ topicDue, memoryEnabled }) {
  const tools = [
    {
      type: "function",
      function: {
        name: "get_local_time",
        description: promptConfig.loadJson("tools-diary.json").getAutonomyTime,
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "permitted_pet_actions",
        description: promptConfig.loadJson("tools-diary.json").permittedPetActions,
        parameters: { type: "object", properties: {} },
      },
    },
  ];
  if (memoryEnabled) {
    tools.push({
      type: "function",
      function: {
        name: "search_diary",
        description: promptConfig.loadJson("tools-diary.json").searchAutonomyDiary,
        parameters: {
          type: "object",
          properties: { query: { type: "string" }, limit: { type: "number" } },
          required: ["query"],
        },
      },
    });
  }
  if (topicDue) {
    tools.push({
      type: "function",
      function: {
        name: "propose_topic",
        description: promptConfig.loadJson("tools-diary.json").proposeTopic,
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["topic", "none"] },
            text: { type: "string" },
            basis_refs: { type: "array", items: { type: "string" } },
            topic_fingerprint: { type: "string" },
            creative: { type: "boolean" },
          },
          required: ["kind"],
        },
      },
    });
  }
  return tools;
}

// clientSources: the client registers provenance itself, so the model need not cite.
function diaryComposeTools({ clientSources = false } = {}) {
  return [
    {
      type: "function",
      function: {
        name: "submit_diary_entry",
        description: promptConfig.loadJson("tools-diary.json").submitDiaryEntry,
        parameters: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["entry", "no_entry"] },
            job_id: { type: "string" },
            target_date: { type: "string" },
            source_version: { type: "string" },
            title: { type: "string" },
            paragraphs: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  text: { type: "string" },
                  source_refs: { type: "array", ...(clientSources ? {} : { minItems: 1 }), items: { type: "string" } },
                  includes_role_feeling: { type: "boolean" },
                },
                required: clientSources ? ["text"] : ["text", "source_refs"],
              },
            },
            recall_terms: { type: "array", items: { type: "string" } },
          },
          required: ["status", "job_id", "target_date", "source_version", "title", "paragraphs", "recall_terms"],
        },
      },
    },
  ];
}

function allowedNamesForMode(mode, flags = {}) {
  const set = new Set();
  if (mode === "user_chat") {
    for (const t of diaryUserChatTools(flags)) set.add(t.function.name);
  } else if (mode === "autonomy") {
    for (const t of diaryAutonomyTools(flags)) set.add(t.function.name);
  } else if (mode === "diary_compose") {
    for (const t of diaryComposeTools()) set.add(t.function.name);
  }
  return set;
}

module.exports = {
  diaryUserChatTools,
  diaryAutonomyTools,
  diaryComposeTools,
  allowedNamesForMode,
};
