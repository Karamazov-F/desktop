"use strict";

/**
 * Windows QueryUserNotificationState via koffi (optional).
 * Maps official QUNS_* enums. Unknown / failure → forbid speech & screenshot
 * ("blocked"); basic standby remains allowed by the caller.
 *
 * Injectable query() for tests — never reads the real screen.
 */

const QUNS = Object.freeze({
  NOT_PRESENT: 1,
  BUSY: 2,
  RUNNING_D3D_FULL_SCREEN: 3,
  PRESENTATION_MODE: 4,
  ACCEPTS_NOTIFICATIONS: 5,
  QUIET_TIME: 6,
  APP: 7,
});

/** @returns {"accepts"|"app"|"not-present"|"busy"|"fullscreen"|"presentation"|"quiet"|"blocked"} */
function mapQuns(value) {
  switch (Number(value)) {
    case QUNS.ACCEPTS_NOTIFICATIONS:
      return "accepts";
    case QUNS.APP:
      return "app";
    case QUNS.NOT_PRESENT:
      return "not-present";
    case QUNS.BUSY:
      return "busy";
    case QUNS.RUNNING_D3D_FULL_SCREEN:
      return "fullscreen";
    case QUNS.PRESENTATION_MODE:
      return "presentation";
    case QUNS.QUIET_TIME:
      return "quiet";
    default:
      return "blocked";
  }
}

function createNativeQuery() {
  if (process.platform !== "win32") {
    return () => ({ ok: true, state: "accepts", raw: QUNS.ACCEPTS_NOTIFICATIONS });
  }
  try {
    const koffi = require("koffi");
    const shell32 = koffi.load("shell32.dll");
    // HRESULT SHQueryUserNotificationState(QUERY_USER_NOTIFICATION_STATE *pquns);
    const SHQueryUserNotificationState = shell32.func(
      "int __stdcall SHQueryUserNotificationState(_Out_ int *pquns)"
    );
    return () => {
      try {
        const out = [0];
        const hr = SHQueryUserNotificationState(out);
        if (hr !== 0) {
          return { ok: false, state: "blocked", raw: null, error: "hresult:" + hr };
        }
        const raw = out[0];
        return { ok: true, state: mapQuns(raw), raw };
      } catch (err) {
        return {
          ok: false,
          state: "blocked",
          raw: null,
          error: String(err && err.message || err),
        };
      }
    };
  } catch (err) {
    return () => ({
      ok: false,
      state: "blocked",
      raw: null,
      error: String(err && err.message || err),
    });
  }
}

function createUserNotificationState(options = {}) {
  const query =
    typeof options.query === "function" ? options.query : createNativeQuery();

  function read() {
    try {
      const result = query();
      if (!result || typeof result !== "object") {
        return { ok: false, state: "blocked", raw: null, error: "bad-query-result" };
      }
      if (result.ok === false) {
        return {
          ok: false,
          state: "blocked",
          raw: result.raw ?? null,
          error: result.error || "query-failed",
        };
      }
      const state = result.state || mapQuns(result.raw);
      return { ok: true, state, raw: result.raw ?? null, error: null };
    } catch (err) {
      return {
        ok: false,
        state: "blocked",
        raw: null,
        error: String(err && err.message || err),
      };
    }
  }

  function allowsSpeech(state) {
    return state === "accepts" || state === "app";
  }

  function allowsScreenshot(state) {
    return state === "accepts" || state === "app";
  }

  return { QUNS, read, mapQuns, allowsSpeech, allowsScreenshot };
}

module.exports = {
  createUserNotificationState,
  mapQuns,
  QUNS,
};
