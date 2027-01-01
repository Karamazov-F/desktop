const { readPrompt: readBundledOrOverride } = require("./prompt-overrides");

function readPrompt(name) {
  return readBundledOrOverride("", name).replace(/^\uFEFF/, "").trim();
}

function fill(template, vars) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (_, key) =>
    vars[key] == null ? "" : String(vars[key])
  );
}

function clampReplyChars(n) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return 40;
  return Math.min(400, Math.max(20, v));
}

function companionSpec() {
  return readPrompt("companion.md");
}

function lengthGuidance(replyChars) {
  return fill(readPrompt("length.md"), { n: clampReplyChars(replyChars) });
}

function personaFallback(name) {
  return fill(readPrompt("persona-fallback.md"), { name: name || "" });
}

function softenLengthPhrase() {
  return readPrompt("soften-length.md");
}

function turnLengthNote(userText, replyChars) {
  const n = clampReplyChars(replyChars);
  const asked = String(userText || "").match(/(\d+)\s*\u5b57/);
  const target = asked
    ? fill(readPrompt("turn-asked.md"), { count: asked[1], n })
    : fill(readPrompt("turn-open.md"), { n });
  return fill(readPrompt("turn.md"), { n, target });
}

function fillPrompt(name, vars) {
  const text = readPrompt(name);
  return vars ? fill(text, vars) : text;
}

module.exports = {
  companionSpec,
  lengthGuidance,
  personaFallback,
  softenLengthPhrase,
  turnLengthNote,
  clampReplyChars,
  fill,
  fillPrompt,
};
