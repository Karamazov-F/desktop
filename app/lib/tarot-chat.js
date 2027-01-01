const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { isSafePackId } = require("./safe-path");
const { t } = require("./i18n");
const { cardCaption } = require("./tarot-text");
const MAX_CHAT_BYTES = 20 * 1024 * 1024;

function saveTarotChat(directory, ownerId, packet, result, io = fs) {
  if (!isSafePackId(ownerId) || !packet?.sessionId || !result?.summary) throw new Error(t("tarot.error.chat_invalid"));
  const file = path.join(directory, "chats", `${ownerId}.json`);
  if (io.existsSync(file) && io.statSync(file).size > MAX_CHAT_BYTES) throw new Error(t("tarot.error.chat_file_large"));
  const raw = io.existsSync(file) ? io.readFileSync(file, "utf8") : null;
  if (raw !== null && Buffer.byteLength(raw) > MAX_CHAT_BYTES) throw new Error(t("tarot.error.chat_read_large"));
  let saved;
  try { saved = raw !== null ? JSON.parse(raw) : { messages: [] }; if (!Array.isArray(saved?.messages)) throw new Error(); }
  catch (_) {
    const backup = `${file}.corrupt-${crypto.randomUUID()}`;
    io.renameSync(file, backup);
    throw new Error(t("tarot.chat.corrupt", { backup }));
  }
  const prior = saved.messages.find(m => m.tarotSessionId === packet.sessionId);
  if (prior) return { saved: true, duplicate: true, text: prior.text };
  const lines = [t("tarot.chat.title"), packet.question,
    ...packet.cards.map((c, i) => `${t("tarot.chat.position_card", { place: c.place, card: cardCaption(c, t) })}\n${result.cards[i].text}`),
    result.summary, t("tarot.chat.action", { action: result.action }), t("tarot.chat.reflection", { reflection: result.reflection })];
  saved.messages.push({ role: "bot", text: lines.join("\n\n"), at: new Date().toISOString(), tarotSessionId: packet.sessionId });
  io.mkdirSync(path.dirname(file), { recursive: true });
  let backupFile = null;
  if (raw !== null) {
    const backup = path.join(directory, "tarot", "chat-backups");
    io.mkdirSync(backup, { recursive: true });
    backupFile = path.join(backup, `${crypto.createHash("sha256").update(ownerId).digest("hex")}-${crypto.randomUUID()}.json`);
    io.writeFileSync(backupFile, raw, { flag: "wx" });
  }
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    io.writeFileSync(tmp, JSON.stringify(saved, null, 2), { flag: "wx" });
    io.renameSync(tmp, file);
  } finally {
    if (io.existsSync(tmp)) io.unlinkSync(tmp);
  }
  return { saved: true, duplicate: false, text: lines.join("\n\n"), backupFile, chatFile: file };
}

module.exports = { saveTarotChat, MAX_CHAT_BYTES };
