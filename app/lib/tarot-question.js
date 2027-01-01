/**
 * Tarot question limit, shared by the main process (require) and the tarot page (TarotQuestion).
 * Length counts characters (code points) of the trimmed question. Over-long text is never cut:
 * the page shows the count and blocks starting; the session store rejects it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TarotQuestion = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const MAX = 500, SHOW_COUNT = 450;
  const length = text => [...String(text).trim()].length;
  const over = text => Math.max(0, length(text) - MAX);
  return Object.freeze({ MAX, SHOW_COUNT, length, over });
});
