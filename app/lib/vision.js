const promptConfig = require("./prompt-config");
const { chatCompletionsRetry } = require("./deepseek");
const { stripModelProtocol } = require("./control-tags");

function sniffMime(buf) {
  if (buf && buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  return "image/jpeg";
}

function imageDataUrl(buf) {
  const mime = sniffMime(buf);
  return `data:${mime};base64,${Buffer.from(buf).toString("base64")}`;
}

async function describeScreenshot({
  connection,
  apiKey,
  baseUrl,
  model,
  jpegBuffer,
  extraHint = "",
  signal,
  complete = chatCompletionsRetry,
}) {
  if (!jpegBuffer || !jpegBuffer.length) {
    throw new Error(promptConfig.loadJson("vision-responses.json").emptyScreenshot);
  }
  const userText = extraHint
    ? promptConfig.loadText("vision-with-hint.md", { instruction: promptConfig.loadText("vision-describe.md"), extraHint })
    : promptConfig.loadText("vision-describe.md");
  const result = await complete({
    audit: { source: "vision" },
    ...(connection ? { connection } : {}),
    apiKey,
    baseUrl,
    model,
    thinking: "disabled",
    maxTokens: 240,
    signal,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: userText },
          { type: "image_url", image_url: { url: imageDataUrl(jpegBuffer) } },
        ],
      },
    ],
  });
  return stripModelProtocol(result.content || "").trim();
}

module.exports = { describeScreenshot, imageDataUrl, jpegDataUrl: imageDataUrl, get VISION_PROMPT() { return promptConfig.loadText("vision-describe.md"); } };
