const { TarotSessionStore } = require("./tarot-session");
const { t } = require("./i18n");

// Reuse the validated shuffle/state machine without reading or writing its disk store.
// A fresh instance has no recovery path, including for legacy saved sessions.
class VolatileTarotSessionStore extends TarotSessionStore {
  constructor(options = {}) { super({ ...options, directory: "volatile-tarot" }); this.failures = new Map(); }
  open(ownerId, input) {
    const emptyDraft = input?.question === "";
    const snapshot = super.open(ownerId, { ...input, question: emptyDraft ? "待填写的问题" : input?.question }); // i18n-keep: 通过会话内部验证后立即移除，页面收到空草稿
    // Only the unconfirmed draft can be empty. confirm still validates a real question.
    if (emptyDraft) {
      const state = [...this.cache.values()].find(value => value.ownerId === ownerId);
      state.question = "";
      return this._public(state);
    }
    return snapshot;
  }
  _load(_ownerId, key) {
    const state = this.cache.get(key), failure = this.failures.get(key);
    if (!state) return null;
    // A bounded diagnostic lives separately when adding it would exceed the state limit.
    // Retrying drops internal command deduplication history, never the user's question/cards.
    return failure ? { ...state, phase: "error", error: failure, revision: state.revision + 1, seen: [] } : state;
  }
  _save(key, next) {
    if (Buffer.byteLength(JSON.stringify(next)) > 1024 * 1024) {
      throw new Error(t("tarot.error.data_large"));
    }
    this.cache.set(key, next);
    this.failures.delete(key);
    return this._public(next);
  }
  failReading(ownerId, requestEpoch, message) {
    this.get(ownerId);
    for (const [key, state] of this.cache) {
      if (state.ownerId === ownerId && state.phase === "reading" && state.requestEpoch === requestEpoch) {
        this.failures.set(key, typeof message === "string" && Buffer.byteLength(message) <= 512 ? message : t("tarot.error.reading_hidden"));
        return this.get(ownerId);
      }
    }
    throw new Error(t("tarot.error.reading_ended"));
  }
  _public(state) {
    const snapshot = super._public(state);
    if (state.phase === "reading") snapshot.phase = "waiting";
    if (state.phase !== "result") snapshot.revealed = [];
    return snapshot;
  }
  command(ownerId, request) {
    // Legacy cancel deletes a disk file. Closing this runtime uses clear() instead.
    if (request?.action === "cancel") throw new Error(t("tarot.error.close_instead"));
    return super.command(ownerId, request);
  }
  clear(ownerId) {
    this.get(ownerId); // Apply the same owner validation as every other operation.
    for (const [key, state] of this.cache) {
      if (state.ownerId === ownerId) {
        this.cache.delete(key); this.blocked.delete(key); this.cancelled.delete(key); this.failures.delete(key);
      }
    }
    return null;
  }
}

module.exports = { VolatileTarotSessionStore };
