/**
 * Short-lived open_diary capability for the current user turn.
 * Not a fixed-sentence regex classifier — callers supply intent from CHAT-N2 / clarified chat.
 */
"use strict";

function createOpenCapRegistry() {
  /** packId -> { turnId, grantedAt, memoryEpoch, sessionEpoch } */
  const caps = new Map();

  function grant(packId, { turnId, memoryEpoch, sessionEpoch }) {
    if (!packId || !turnId) return { ok: false, error: "missing" };
    caps.set(String(packId), {
      turnId: String(turnId),
      memoryEpoch,
      sessionEpoch,
      grantedAt: Date.now(),
    });
    return { ok: true };
  }

  function revoke(packId) {
    caps.delete(String(packId));
  }

  function clear() {
    caps.clear();
  }

  function consume(packId, { turnId, memoryEpoch, sessionEpoch }) {
    const cap = caps.get(String(packId));
    if (!cap) return { ok: false, error: "no-cap" };
    if (cap.turnId !== String(turnId)) return { ok: false, error: "turn-mismatch" };
    if (cap.memoryEpoch !== memoryEpoch || cap.sessionEpoch !== sessionEpoch) {
      return { ok: false, error: "epoch-mismatch" };
    }
    caps.delete(String(packId));
    return { ok: true };
  }

  function peek(packId) {
    return caps.get(String(packId)) || null;
  }

  /**
   * Heuristic assist only — production should prefer explicit CHAT-N2 intent.
   * Rejects negation / mere existence questions; accepts clear view requests.
   */
  function inferViewIntent(userText) {
    const t = String(userText || "").trim();
    if (!t) return { intent: "none", confidence: 0 };
    if (/(不要|别|不准|别打开|不要打开|先别)/.test(t) && /日记/.test(t)) { // i18n-keep: 识别用户输入的中文模式
      return { intent: "deny", confidence: 0.9 };
    }
    if (/(有没有日记|写日记了吗|日记里写了什么命令)/.test(t)) { // i18n-keep: 识别用户输入的中文模式
      return { intent: "ask", confidence: 0.7 };
    }
    if (/(看看你的日记|打开日记|把(?:你的)?日记拿给我|给我看日记|读一下日记|翻开日记)/.test(t)) { // i18n-keep: 识别用户输入的中文模式
      return { intent: "view", confidence: 0.85 };
    }
    if (/日记/.test(t) && /(看|打开|读|翻)/.test(t)) { // i18n-keep: 识别用户输入的中文模式
      return { intent: "ambiguous", confidence: 0.5 };
    }
    return { intent: "none", confidence: 0 };
  }

  return { grant, revoke, clear, consume, peek, inferViewIntent };
}

module.exports = { createOpenCapRegistry };
