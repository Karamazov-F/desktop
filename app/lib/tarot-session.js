const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DECK, SPREADS, getCard, getCardNameLabel, getSpreadPositions } = require("./tarot-deck");
const TarotQuestion = require("./tarot-question");
const { t } = require("./i18n");

const LIMIT = 1024 * 1024;
// 命令去重只需覆盖近期重发；更早的编号带着旧 revision，会按 STALE_REVISION 拒绝，不会重放。
const SEEN_LIMIT = 256;
const PHASES = new Set(["consent", "shuffle", "choose", "locked", "reading", "result", "error", "paused"]);
const ACTIONS = {
  confirm: ["question", "spread", "reversed"], shuffle: [], cut: ["index"],
  select: ["position"], undo: ["slot"], lock: [], reveal: ["slot"],
  reading: [], result: ["text", "requestEpoch"], error: ["message", "requestEpoch"],
  pause: [], resume: [], cancel: [],
};
const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
const plain = (v) => v && typeof v === "object" && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
function fail(code, message, snapshot) {
  const error = new Error(message);
  error.code = code;
  if (snapshot) error.snapshot = snapshot;
  throw error;
}
function textValue(v, label) {
  if (typeof v !== "string" || !v.trim()) fail("INVALID_INPUT", t("tarot.error.required", { field: label }));
  return v;
}
function indexValue(v, max, label) {
  if (!Number.isSafeInteger(v) || v < 0 || v >= max) fail("INVALID_INPUT", t("tarot.error.range", { field: label }));
  return v;
}
function ownerKey(ownerId) {
  if (typeof ownerId !== "string" || !ownerId || Buffer.byteLength(ownerId) > 1024) {
    fail("INVALID_OWNER", t("tarot.error.owner_invalid"));
  }
  return digest(ownerId);
}
function settings(input, base = {}) {
  const question = textValue(Object.hasOwn(input, "question") ? input.question : base.question, t("tarot.field.question"));
  const spread = Object.hasOwn(input, "spread") ? input.spread : base.spread;
  const reversed = Object.hasOwn(input, "reversed") ? input.reversed : base.reversed;
  if (!Object.hasOwn(SPREADS, spread) || typeof reversed !== "boolean") {
    fail("INVALID_INPUT", t("tarot.error.spread_invalid"));
  }
  return { question, spread, reversed };
}

class TarotSessionStore {
  constructor({ directory, io = fs, randomInt = crypto.randomInt, now = Date.now, id = crypto.randomUUID } = {}) {
    if (typeof directory !== "string" || !directory) fail("INVALID_INPUT", "塔罗目录无效"); // i18n-keep: 旧存储的构造参数诊断
    this.directory = path.resolve(directory);
    this.io = Object.assign({}, fs, io);
    this.randomInt = randomInt;
    this.now = now;
    this.id = id;
    this.cache = new Map();
    this.blocked = new Set();
    this.cancelled = new Map();
  }

  _file(key) { return path.join(this.directory, `${key}.json`); }
  _bad(file, reason) {
    const backup = `${file}.corrupt-${this.now()}-${crypto.randomUUID()}`;
    try { this.io.renameSync(file, backup); }
    catch (error) { fail("CORRUPT", t("tarot.error.backup_failed", { file, reason: error.message })); }
    fail("CORRUPT", t("tarot.error.backup_done", { backup, reason }));
  }
  _validate(s, ownerId) {
    const count = SPREADS[s?.spread]?.positions.length;
    if (!plain(s) || s.schemaVersion !== 1 || s.ownerId !== ownerId ||
        typeof s.sessionId !== "string" || !s.sessionId || !PHASES.has(s.phase) ||
        !count || typeof s.question !== "string" || !s.question.trim() ||
        typeof s.reversed !== "boolean" || !Number.isSafeInteger(s.revision) || s.revision < 0 ||
        !Number.isSafeInteger(s.requestEpoch) || s.requestEpoch < 0 ||
        !Array.isArray(s.deck) || !Array.isArray(s.selected) || !Array.isArray(s.revealed) ||
        !Array.isArray(s.seen) || typeof s.mixed !== "boolean" ||
        !(s.cutIndex === null || Number.isSafeInteger(s.cutIndex) && s.cutIndex >= 0 && s.cutIndex < 78)) {
      throw new Error(t("tarot.error.snapshot_invalid"));
    }
    if (s.deck.length !== 0 && (s.deck.length !== 78 ||
        new Set(s.deck.map((x) => x?.id)).size !== 78 ||
        s.deck.some((x) => getCardNameLabel(x?.id) === undefined || typeof x.reversed !== "boolean"))) {
      throw new Error(t("tarot.error.snapshot_deck_invalid"));
    }
    if (s.selected.length > count || new Set(s.selected).size !== s.selected.length ||
        s.selected.some((v) => !Number.isSafeInteger(v) || v < 0 || v >= 78) ||
        new Set(s.revealed).size !== s.revealed.length ||
        s.revealed.some((v) => !Number.isSafeInteger(v) || v < 0 || v >= s.selected.length) ||
        s.seen.some((v) => !plain(v) || typeof v.id !== "string" || typeof v.hash !== "string")) {
      throw new Error(t("tarot.error.snapshot_selection_invalid"));
    }
    if (s.phase !== "consent" && s.phase !== "shuffle" &&
        !(s.phase === "paused" && s.pausedFrom === "shuffle") && s.deck.length !== 78) throw new Error(t("tarot.error.snapshot_deck_missing"));
    if (s.phase === "paused" && !["shuffle", "choose", "locked", "reading", "error"].includes(s.pausedFrom)) {
      throw new Error(t("tarot.error.snapshot_pause_invalid"));
    }
    if (s.revealed.some((slot, i) => slot !== i) || new Set(s.seen.map((v) => v.id)).size !== s.seen.length) {
      throw new Error(t("tarot.error.snapshot_order_invalid"));
    }
    if (["locked", "reading", "result", "error"].includes(s.phase) && s.selected.length !== count) {
      throw new Error(t("tarot.error.snapshot_lock_invalid"));
    }
    if (["reading", "result", "error"].includes(s.phase) && s.revealed.length !== count) {
      throw new Error(t("tarot.error.snapshot_reveal_invalid"));
    }
  }
  _load(ownerId, key) {
    if (this.cache.has(key)) return this.cache.get(key);
    const file = this._file(key);
    if (!this.io.existsSync(file)) return null;
    if (this.io.statSync(file).size > LIMIT) this._bad(file, t("tarot.error.snapshot_large"));
    const raw = this.io.readFileSync(file, "utf8");
    if (Buffer.byteLength(raw) > LIMIT) this._bad(file, t("tarot.error.snapshot_large"));
    let data;
    try {
      const saved = JSON.parse(raw);
      if (!plain(saved) || !plain(saved.payload) || saved.checksum !== digest(JSON.stringify(saved.payload))) {
        throw new Error(t("tarot.error.snapshot_checksum"));
      }
      this._validate(saved.payload, ownerId);
      data = saved.payload;
    } catch (error) { this._bad(file, error.message); }
    this.cache.set(key, data);
    return data;
  }
  _save(key, next) {
    const payload = JSON.stringify(next);
    const encoded = JSON.stringify({ payload: next, checksum: digest(payload) });
    if (Buffer.byteLength(encoded) > LIMIT) fail("TOO_LARGE", t("tarot.error.session_large"));
    this.io.mkdirSync(this.directory, { recursive: true });
    const file = this._file(key);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      this.io.writeFileSync(temp, encoded, { encoding: "utf8", flag: "wx" });
      fd = this.io.openSync(temp, "r+");
      this.io.fsyncSync(fd);
      this.io.closeSync(fd);
      fd = undefined;
      this.io.renameSync(temp, file);
    } catch (error) {
      if (fd !== undefined) try { this.io.closeSync(fd); } catch (_) {}
      try { this.io.unlinkSync(temp); } catch (_) {}
      throw error;
    }
    this.cache.set(key, next);
    return this._public(next);
  }
  _public(s) {
    const revealed = s.revealed.map((slot) => {
      const picked = s.deck[s.selected[slot]];
      const card = getCard(picked.id);
      return { slot, position: s.selected[slot], place: SPREADS[s.spread].positions[slot],
        id: card.id, name: card.name, nameLabel: getCardNameLabel(card.id), reversed: picked.reversed,
        meaning: picked.reversed ? card.reversed : card.upright };
    });
    return { sessionId: s.sessionId, revision: s.revision, phase: s.phase, question: s.question,
      spread: s.spread, reversed: s.reversed, total: 78, mixed: s.mixed, cutIndex: s.cutIndex,
      selected: s.selected.map((position, slot) => ({ slot, position })), revealed,
      pausedFrom: s.pausedFrom, error: s.error, result: s.result, createdAt: s.createdAt };
  }
  get(ownerId) {
    const s = this._load(ownerId, ownerKey(ownerId));
    return s ? this._public(s) : null;
  }
  open(ownerId, input) {
    const key = ownerKey(ownerId);
    const existing = this._load(ownerId, key);
    if (existing) fail("SESSION_EXISTS", t("tarot.error.session_exists"), this._public(existing));
    if (!plain(input) || Object.keys(input).some((k) => !["question", "spread", "reversed"].includes(k))) {
      fail("INVALID_INPUT", t("tarot.error.request_fields"));
    }
    const opts = settings(input, { reversed: false });
    const next = { schemaVersion: 1, sessionId: String(this.id()), ownerId, phase: "consent",
      ...opts, deck: [], mixed: false, cutIndex: null, selected: [], revealed: [],
      revision: 0, requestEpoch: 0, pausedFrom: null, error: null, result: null,
      seen: [], createdAt: this.now() };
    this.blocked.delete(key);
    this.cancelled.delete(key);
    return this._save(key, next);
  }
  _args(action, args, s) {
    if (!plain(args) || Object.keys(args).some((k) => !ACTIONS[action].includes(k))) {
      fail("INVALID_INPUT", t("tarot.error.command_fields"));
    }
    if (action === "confirm") {
      // 开始占卜前按共用上限拒绝超长问题，不截断；打开会话时的预填问题不在此拦截，由页面提示用户删减。
      const confirmed = settings(args, s), over = TarotQuestion.over(confirmed.question);
      if (over) fail("QUESTION_TOO_LONG", t("tarot.question.limit", { max: TarotQuestion.MAX, over }));
      return { ...confirmed, question: confirmed.question.trim() };
    }
    if (action === "cut") return { index: indexValue(args.index, 78, t("tarot.field.cut_position")) };
    if (action === "select") return { position: indexValue(args.position, 78, t("tarot.field.select_position")) };
    if (action === "undo" || action === "reveal") return { slot: indexValue(args.slot, SPREADS[s.spread].positions.length, t("tarot.field.slot")) };
    if (action === "result" || action === "error") {
      const field = action === "result" ? "text" : "message";
      return { [field]: textValue(args[field], field), requestEpoch: indexValue(args.requestEpoch, Number.MAX_SAFE_INTEGER, t("tarot.field.request_epoch")) };
    }
    return {};
  }
  _random(max) {
    const n = this.randomInt(max);
    if (!Number.isSafeInteger(n) || n < 0 || n >= max) fail("RNG_FAILED", t("tarot.error.random_invalid"));
    return n;
  }
  _phase(s, ...allowed) {
    if (!allowed.includes(s.phase)) fail("WRONG_PHASE", t("tarot.error.phase", { phase: s.phase }), this._public(s));
  }
  command(ownerId, request) {
    const key = ownerKey(ownerId);
    if (!plain(request) || !Object.hasOwn(ACTIONS, request.action) ||
        typeof request.sessionId !== "string" || typeof request.commandId !== "string" ||
        !request.commandId || request.commandId.length > 128 ||
        !Number.isSafeInteger(request.revision) || request.revision < 0) fail("INVALID_INPUT", t("tarot.error.command_invalid"));
    const s = this._load(ownerId, key);
    if (!s && request.action === "cancel") {
      const last = this.cancelled.get(key);
      const emptyArgs = request.args === undefined || plain(request.args) && !Object.keys(request.args).length;
      if (last?.sessionId === request.sessionId && last.commandId === request.commandId && emptyArgs) {
        return { ...last.snapshot };
      }
    }
    if (!s || s.sessionId !== request.sessionId) fail("STALE_SESSION", t("tarot.error.session_stale"));
    const args = this._args(request.action, request.args ?? {}, s);
    const hash = digest(JSON.stringify([request.action, args]));
    const prior = s.seen.find((v) => v.id === request.commandId);
    if (prior) {
      if (prior.hash !== hash) fail("COMMAND_CONFLICT", t("tarot.error.command_conflict"));
      return this._public(s);
    }
    if (request.revision !== s.revision) fail("STALE_REVISION", t("tarot.error.revision_stale"), this._public(s));
    const n = JSON.parse(JSON.stringify(s));
    const action = request.action;
    if (action === "confirm") {
      this._phase(n, "consent"); Object.assign(n, args); n.phase = "shuffle";
    } else if (action === "shuffle") {
      this._phase(n, "shuffle");
      n.deck = DECK.map((card) => ({ id: card.id, reversed: n.reversed && this._random(2) === 1 }));
      for (let i = 77; i > 0; i--) { const j = this._random(i + 1); [n.deck[i], n.deck[j]] = [n.deck[j], n.deck[i]]; }
      n.mixed = true; n.cutIndex = null;
    } else if (action === "cut") {
      this._phase(n, "shuffle");
      if (!n.mixed) fail("WRONG_PHASE", t("tarot.error.shuffle_needed"));
      n.deck = n.deck.slice(args.index).concat(n.deck.slice(0, args.index));
      n.cutIndex = args.index; n.phase = "choose";
    } else if (action === "select") {
      this._phase(n, "choose");
      if (n.selected.includes(args.position) || n.selected.length >= SPREADS[n.spread].positions.length) fail("INVALID_SELECTION", t("tarot.error.selection_full"));
      n.selected.push(args.position);
    } else if (action === "undo") {
      this._phase(n, "choose");
      if (args.slot >= n.selected.length) fail("INVALID_SELECTION", t("tarot.error.undo_unavailable"));
      n.selected.splice(args.slot, 1);
    } else if (action === "lock") {
      this._phase(n, "choose");
      if (n.selected.length !== SPREADS[n.spread].positions.length) fail("INVALID_SELECTION", t("tarot.error.lock_incomplete"));
      n.phase = "locked";
    } else if (action === "reveal") {
      this._phase(n, "locked");
      if (args.slot !== n.revealed.length) fail("INVALID_SELECTION", t("tarot.error.reveal_order"));
      n.revealed.push(args.slot);
    } else if (action === "reading") {
      this._phase(n, "locked", "error");
      if (n.revealed.length !== SPREADS[n.spread].positions.length) fail("WRONG_PHASE", t("tarot.error.reveal_incomplete"));
      n.phase = "reading"; n.error = null; n.requestEpoch++;
    } else if (action === "result" || action === "error") {
      this._phase(n, "reading");
      if (this.blocked.has(key) || args.requestEpoch !== n.requestEpoch) fail("STALE_REQUEST", t("tarot.error.request_stale"));
      n.phase = action; n[action] = action === "result" ? args.text : args.message;
    } else if (action === "pause") {
      this._phase(n, "shuffle", "choose", "locked", "reading", "error");
      n.pausedFrom = n.phase; n.phase = "paused"; n.requestEpoch++;
    } else if (action === "resume") {
      this._phase(n, "paused");
      n.phase = n.pausedFrom === "reading" ? "error" : n.pausedFrom;
      if (n.pausedFrom === "reading") n.error = t("tarot.error.reading_interrupted");
      n.pausedFrom = null;
    } else if (action === "cancel") {
      this.blocked.add(key);
      this.io.unlinkSync(this._file(key));
      this.cache.delete(key);
      const snapshot = { sessionId: s.sessionId, revision: s.revision + 1, phase: "cancelled" };
      this.cancelled.set(key, { sessionId: s.sessionId, commandId: request.commandId, snapshot });
      return snapshot;
    }
    n.revision++;
    n.seen.push({ id: request.commandId, hash });
    if (n.seen.length > SEEN_LIMIT) n.seen.splice(0, n.seen.length - SEEN_LIMIT);
    const saved = this._save(key, n);
    if (action === "reading") this.blocked.delete(key);
    return saved;
  }
  sealed(ownerId, translate = t) {
    const s = this._load(ownerId, ownerKey(ownerId));
    if (!s) return null;
    const places = getSpreadPositions(s.spread, translate);
    if (s.revealed.length !== places.length) return null;
    return { sessionId: s.sessionId, ownerId, requestEpoch: s.requestEpoch,
      question: s.question, spread: s.spread, cards: s.selected.map((position, slot) => {
        const picked = s.deck[position], card = getCard(picked.id, translate);
        return { slot, position, place: places[slot], id: card.id,
          name: card.name, reversed: picked.reversed,
          meaning: picked.reversed ? card.reversed : card.upright,
          uprightMeaning: card.upright, reversedMeaning: card.reversed };
      }) };
  }
  clear(ownerId) {
    const key = ownerKey(ownerId);
    this.blocked.add(key);
    const file = this._file(key);
    if (this.io.existsSync(file)) this.io.unlinkSync(file);
    this.cache.delete(key);
    this.cancelled.delete(key);
    return null;
  }
}

module.exports = { TarotSessionStore, SEEN_LIMIT };
