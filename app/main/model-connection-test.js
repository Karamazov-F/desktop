"use strict";

const { isDeepStrictEqual } = require("node:util");
const { isProviderId } = require("../lib/model-providers");
const { performChatCompletions } = require("../lib/deepseek");
const { statusText, modelTestFallback } = require("../lib/user-errors");

const TIMEOUT_MS = 15000;
const PROMPT = "Reply only: Connection OK.";
const TEXT = {
  "missing-key": 'models.test.missing_key',
  "key-unreadable": 'models.test.key_unreadable',
  authentication: 'models.test.authentication',
  "model-permission": 'models.test.model_permission',
  timeout: 'models.test.timeout',
  cancelled: 'models.test.cancelled',
  "rate-limited": 'models.test.rate_limited',
  quota: 'models.test.quota',
  unknown: 'models.test.unknown',
  stale: 'models.test.stale',
  busy: 'models.test.busy',
  "eligibility-pending": 'models.test.eligibility_pending',
};

function outcome(status, textKey = TEXT[status], params) {
  const key = textKey || TEXT.unknown;
  const text = testText(key, params);
  return { ok: status === "success", status, text, textKey: key, params };
}

function testText(key, params) {
  return statusText(key, params, modelTestFallback);
}

function classify(error) {
  if (error?.name === "AbortError" || error?.status === 408 || error?.status === 504) return "timeout";
  const info = error?.body?.error;
  const code = String(info?.code || info?.type || info?.status || "").toLowerCase();
  const message = String(info?.message || "").toLowerCase();
  if (error?.status === 402 || /insufficient_quota|quota_exceeded|insufficient_balance|billing/.test(code) ||
      /insufficient (?:quota|balance|credits)|credit balance|check your plan and billing/.test(message)) return "quota";
  if (error?.status === 429) return "rate-limited";
  if (error?.status === 401 || /invalid_api_key|authentication_error|api_key_invalid/.test(code)) return "authentication";
  if (error?.status === 400 && /anthropic-workspace-id/.test(message)) return "missing-workspace";
  if (error?.status === 403 || error?.status === 404 ||
      /model_not_found|model_not_available|model_access|permission_denied/.test(code)) return "model-permission";
  return "unknown";
}

function readiness(connection) {
  if (!connection) return outcome("unknown");
  if (connection.providerId === "chatgpt") return outcome("eligibility-pending");
  if (connection.configError === "EWORKSPACE") {
    return outcome("missing-fields", 'models.test.region_workspace');
  }
  if (!connection.baseUrl || connection.configError) return outcome("missing-fields", 'models.test.address');
  if (!connection.model) return outcome("missing-fields", 'models.test.model');
  if (connection.keyStatus === "unreadable") return outcome("key-unreadable");
  if (!connection.apiKey) return outcome("missing-key");
  return null;
}

function registerModelConnectionTestIpc({ ipcMain, getPage, loadSnapshot, request = performChatCompletions }) {
  let running = null;

  ipcMain.handle("model-connection:test", async (event, providerId) => {
    const page = getPage(event);
    if (!page || !page.isVisible() || page.isMinimized()) throw new Error(testText('models.test.open_page'));
    if (!isProviderId(providerId)) return outcome("unknown");
    if (running) return outcome("busy");
    let snapshot;
    try { snapshot = loadSnapshot(providerId); }
    catch { return outcome("unknown"); }
    const connection = snapshot?.connection;
    const missing = readiness(connection);
    if (missing) return missing;

    const controller = new AbortController();
    const started = performance.now();
    const cancel = () => controller.abort("cancelled");
    running = { page, cancel };
    page.once("hide", cancel);
    page.once("closed", cancel);
    const timer = setTimeout(() => controller.abort("timeout"), TIMEOUT_MS);
    try {
      const result = await request({
        apiKey: connection.apiKey,
        baseUrl: connection.baseUrl,
        model: connection.model,
        connection,
        messages: [{ role: "user", content: PROMPT }],
        maxTokens: 512,
        timeoutMs: TIMEOUT_MS,
        signal: controller.signal,
        redirect: "error",
      });
      if (controller.signal.aborted) return outcome(controller.signal.reason);
      if (getPage(event) !== page || !page.isVisible() || page.isMinimized() ||
          !isDeepStrictEqual(loadSnapshot(providerId), snapshot)) return outcome("stale");
      const reason = result.raw?.choices?.[0]?.finish_reason;
      if (!result.content?.trim() || reason !== "stop" || result.tool_calls?.length) return outcome("unknown");
      const elapsedMs = Math.round(performance.now() - started);
      return { ...outcome("success", 'models.test.success', { elapsedMs }), elapsedMs };
    } catch (error) {
      if (controller.signal.aborted) return outcome(controller.signal.reason);
      try {
        if (getPage(event) !== page || !page.isVisible() || page.isMinimized() ||
            !isDeepStrictEqual(loadSnapshot(providerId), snapshot)) return outcome("stale");
      } catch { return outcome("unknown"); }
      const status = classify(error);
      return status === "missing-workspace"
        ? outcome("missing-fields", 'models.test.claude_workspace')
        : outcome(status);
    } finally {
      clearTimeout(timer);
      page.removeListener("hide", cancel);
      page.removeListener("closed", cancel);
      running = null;
    }
  });

  ipcMain.handle("model-connection:cancel-test", event => {
    const page = getPage(event);
    if (!page) throw new Error(testText('models.test.cancel_page'));
    if (running?.page === page) running.cancel();
    return outcome("cancelled");
  });
}

module.exports = { registerModelConnectionTestIpc };
