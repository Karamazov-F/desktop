"use strict";
// Prompt bodies are kept only in memory for explicit diagnostics. The durable
// ledger contains usage/latency metadata, never messages, screenshots or keys.
const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs"), path = require("node:path");
const { t } = require("./i18n");
const context = new AsyncLocalStorage();
const MAX_RECORDS = 32;
const requests = [];
let directory = null;
function configure(dir) { directory = dir; }
function run(owner, task) { return context.run({ ...context.getStore(), ...owner }, task); }
function safeMessages(messages) {
  return (messages || []).map(row => ({ role: row.role, name: row.name,
    content: Array.isArray(row.content) ? row.content.map(part => part.type === "image_url"
      ? { type: "image_url", image_url: t("diagnostics.request.image_omitted") } : { type: part.type, text: part.text }) : row.content,
    ...(row.tool_calls ? { tool_calls: structuredClone(row.tool_calls) } : {}) }));
}
// Tool names only, never arguments or results; an odd or undeclared name reads as "other".
function toolNames(list, declared) {
  const names = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const raw = entry?.function?.name ?? entry?.name;
    const name = /^[A-Za-z0-9_]{1,40}$/.test(String(raw)) && (!declared || declared.includes(raw)) ? raw : "other";
    if (names.length < 40) names.push(name);
  }
  return names;
}
function begin(options, body = options) {
  const owner = { ...context.getStore(), ...options.audit };
  const record = { id: randomUUID(), at: new Date().toISOString(), roleId: owner.roleId || null,
    version: owner.version ?? null, source: owner.source || "other", model: options.model || "",
    toolNames: [...new Set(toolNames(body.tools))], calledTools: [], status: "running", durationMs: 0, inputTokens: null, outputTokens: null, cachedTokens: null,
    messages: safeMessages(options.messages || body.messages), tools: body.tools ? structuredClone(body.tools) : undefined,
    parameters: Object.fromEntries(Object.entries(body).filter(([key]) => !["messages", "input", "system", "system_instruction", "tools", "connection", "apiKey", "audit", "signal", "baseUrl"].includes(key))),
    segments: owner.segments ? structuredClone(owner.segments) : undefined };
  requests.push(record);
  // Retention limits diagnostic copies only, never original conversation data.
  while (requests.length > MAX_RECORDS) requests.shift();
  const started = performance.now();
  const finish = (result, error) => {
    record.durationMs = Math.round(performance.now() - started);
    if (record.headersMs != null) record.bodyMs = Math.max(0, record.durationMs - record.headersMs);
    record.status = error ? (error.name === "AbortError" ? "cancelled" : "failed") : "completed";
    record.calledTools = toolNames(result?.tool_calls, record.toolNames);
    const usage = result?.raw?.usage;
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    record.inputTokens = count(usage?.prompt_tokens);
    record.outputTokens = count(usage?.completion_tokens);
    record.cachedTokens = count(usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens);
    if (directory) {
      try {
        fs.mkdirSync(directory, { recursive: true });
        const { messages, segments, tools, parameters, ...metadata } = record;
        const day = record.at.slice(0, 10);
        fs.appendFileSync(path.join(directory, "requests-" + day + ".jsonl"), JSON.stringify(metadata) + "\n");
      } catch (_) { /* Diagnostics cannot break a successful conversation. */ }
    }
  };
  finish.received = () => { record.headersMs = Math.round(performance.now() - started); };
  return finish;
}
function snapshot(roleId, version) {
  const rows = requests.filter(row => row.roleId === roleId).map(row => {
    const copy = structuredClone(row);
    if (row.version !== version) { delete copy.messages; delete copy.segments; delete copy.tools; delete copy.parameters; }
    return copy;
  });
  return { requests: rows, totals: { requests: rows.length,
    inputTokens: rows.reduce((n, row) => n + (row.inputTokens || 0), 0),
    outputTokens: rows.reduce((n, row) => n + (row.outputTokens || 0), 0),
    unknownUsage: rows.filter(row => row.inputTokens === null || row.outputTokens === null).length, cost: null },
    groups: Object.fromEntries([...new Set(rows.map(row => row.source))].map(source => [source, rows.filter(row => row.source === source).length])),
    scope: t("diagnostics.request.scope", { count: MAX_RECORDS }) };
}
function usageRows(roleId) {
  return requests.filter(row => row.roleId === roleId).map(({ source, status, durationMs, inputTokens, outputTokens, cachedTokens }) =>
    ({ source, status, durationMs, inputTokens, outputTokens, cachedTokens }));
}
module.exports = { configure, run, begin, snapshot, usageRows, currentOwner: () => ({ ...context.getStore() }) };
