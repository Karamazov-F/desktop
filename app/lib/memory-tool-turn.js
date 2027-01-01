"use strict";

const { loadJson, render } = require("./prompt-config");
const { stripModelProtocol } = require("./control-tags");

const WRITES = new Set(["create", "str_replace", "insert", "delete", "rename"]);
const NEW_TEXT = { create: "file_text", str_replace: "new_str", insert: "insert_text" };

function createMemoryToolTurn(memory, sources) {
  const config = loadJson("tools-memory.json");
  let writes = 0;

  function error(message) { return { ok: false, text: message }; }

  return {
    execute(args) {
      const write = WRITES.has(args?.command);
      if (write && writes++ >= 5) return error(config.write_limit);
      const field = write ? NEW_TEXT[args.command] : undefined;
      const textToSave = field ? args[field] : undefined;
      if (field && typeof textToSave === "string") {
        const cleaned = stripModelProtocol(textToSave);
        if (textToSave && !cleaned.trim() && cleaned !== textToSave) return error(config.invalid_text);
        args = { ...args, [field]: cleaned };
      }
      let result;
      try { result = memory.execute(args, { write, sources }); }
      catch { return error(config.unavailable); }
      if (!result.ok) {
        const failure = error(result.message || render(config.error, { code: result.code }));
        if (result.historyIds?.length) {
          return { ...failure, changed: true, text: failure.text + "\n" + config.partial_write };
        }
        return failure;
      }
      let text = result.text ?? result.message ?? "";
      if (result.type === "directory") {
        text = result.entries.map(entry => entry.size + "\t" + entry.path).join("\n") || result.path;
        if (result.truncated) text += "\n" + config.directory_truncated;
      } else if (result.type === "search") {
        text = [text, render(config.search_total, { total: result.total }),
          result.truncated && config.search_truncated,
          result.skippedFiles && render(config.search_skipped, { count: result.skippedFiles })].filter(Boolean).join("\n");
      } else if (result.truncated) {
        text += "\n" + config.view_truncated;
      } else if (write) {
        const vars = { path: result.path, new_path: args.new_path };
        text = [render(config.receipts[args.command], vars), result.snippet].filter(Boolean).join("\n");
      }
      return { ok: true, changed: write, text };
    },
  };
}

module.exports = { createMemoryToolTurn };
