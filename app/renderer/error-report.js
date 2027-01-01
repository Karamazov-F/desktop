"use strict";
// Main-world page script (preloads cannot see page errors): forwards uncaught
// errors, unhandled rejections and console.error(Error) to the unified error log.
// Only error names, messages and stack frames are sent (the main process keeps
// the message as a length and hash only); strings and objects passed to
// console.error stay in DevTools so page content never leaves through here.
(function installErrorReport(root) {
  // Preloads run first, so a page without the report function has nothing to send to.
  if (!root || root.__petErrorReport || typeof (root.petApi?.reportRendererError || root.privacyApi?.reportRendererError) !== "function") return;
  const LIMITS = { perMinute: 20, repeatMs: 10_000, name: 80, message: 1000, stack: 4000, page: 300 };
  const recent = new Map();
  let windowStart = 0, sent = 0;
  const clip = (value, max) => { const text = String(value ?? ""); return text.length > max ? text.slice(0, max) : text; };
  const api = () => root.petApi?.reportRendererError || root.privacyApi?.reportRendererError || null;
  const pageName = () => clip(String(root.location?.pathname || "").split("/").pop(), LIMITS.page);
  // The stack without its "Name: message" header, clipped at a line boundary.
  function framesOf(error) {
    let stack = typeof error?.stack === "string" ? error.stack : "";
    const message = String(error?.message ?? "");
    const at = message ? stack.indexOf(message) : -1;
    if (at >= 0) stack = stack.slice(at + message.length);
    if (stack.length > LIMITS.stack) {
      const end = stack.lastIndexOf("\n", LIMITS.stack);
      stack = stack.slice(0, end > 0 ? end : LIMITS.stack);
    }
    return stack;
  }

  function payloadFor(kind, error, line, column) {
    const isError = error && typeof error === "object";
    const payload = {
      kind,
      name: clip(isError ? error.name || "Error" : "Value", LIMITS.name),
      message: clip(isError ? error.message : error, LIMITS.message),
      stack: isError ? framesOf(error) : "",
      page: pageName(),
    };
    if (Number.isSafeInteger(line) && line >= 0) payload.line = line;
    if (Number.isSafeInteger(column) && column >= 0) payload.column = column;
    return payload;
  }

  function send(payload, at = Date.now()) {
    const report = api();
    if (!report) return false;
    const key = `${payload.kind}|${payload.name}|${payload.message.slice(0, 200)}`;
    if (at - (recent.get(key) || -Infinity) < LIMITS.repeatMs) return false;
    if (at - windowStart >= 60_000) { windowStart = at; sent = 0; }
    if (sent >= LIMITS.perMinute) return false;
    sent++;
    recent.set(key, at);
    if (recent.size > 100) recent.delete(recent.keys().next().value);
    try { Promise.resolve(report(payload)).catch(() => {}); } catch (_) { return false; }
    return true;
  }

  root.addEventListener?.("error", event => {
    // Resource load failures have no message/error; they are not script errors.
    if (!event || (!event.error && !event.message)) return;
    send(payloadFor("error", event.error || event.message, event.lineno, event.colno));
  });
  root.addEventListener?.("unhandledrejection", event => send(payloadFor("rejection", event?.reason)));

  const consoleRef = root.console;
  if (consoleRef && typeof consoleRef.error === "function") {
    const original = consoleRef.error;
    consoleRef.error = function (...args) {
      original.apply(this, args);
      const error = args.find(item => item instanceof Error);
      if (error) send(payloadFor("console", error));
    };
  }
  Object.defineProperty(root, "__petErrorReport", { value: true });
})(typeof window === "undefined" ? null : window);
