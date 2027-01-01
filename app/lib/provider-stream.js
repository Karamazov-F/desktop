const { t } = require("./i18n");

function streamError(message, body) {
  return Object.assign(new Error(message), { code: "ESTREAM", body });
}

function chatDecoder(visible) {
  const message = { role: "assistant", content: "" };
  const choice = { index: 0, message, finish_reason: null };
  const result = { choices: [choice] };
  const calls = new Map();
  return {
    push(data) {
      for (const key of ["id", "created", "model", "system_fingerprint", "usage"]) {
        if (data[key] != null) result[key] = data[key];
      }
      const chunk = data.choices?.find(item => item.index === 0) || data.choices?.[0];
      if (!chunk || (chunk.index != null && chunk.index !== 0)) return;
      if (chunk.finish_reason) choice.finish_reason = chunk.finish_reason;
      const delta = chunk.delta || {};
      if (delta.content) {
        message.content += delta.content;
        visible(delta.content);
      }
      for (const key of ["reasoning_content", "refusal"]) {
        if (delta[key]) message[key] = (message[key] || "") + delta[key];
      }
      for (const item of delta.tool_calls || []) {
        const call = calls.get(item.index) || { type: "function", function: { name: "", arguments: "" } };
        if (item.id) call.id = item.id;
        if (item.function?.name) call.function.name += item.function.name;
        if (item.function?.arguments) call.function.arguments += item.function.arguments;
        calls.set(item.index, call);
      }
    },
    finish() {
      if (!choice.finish_reason) throw streamError(t('errors.model.stream_incomplete'));
      if (calls.size) message.tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
      return result;
    },
  };
}

function responsesDecoder(visible) {
  let result;
  return {
    push(data, type) {
      if (type === "response.output_text.delta") visible(data.delta);
      if (type === "response.completed" || type === "response.incomplete") result = data.response;
      if (type === "response.failed") throw streamError(t('errors.model.stream_failed'), data.response);
    },
    finish() {
      if (!result) throw streamError(t('errors.model.stream_incomplete'));
      return result;
    },
  };
}

function messagesDecoder(visible) {
  let message;
  let ended = false;
  const blocks = [];
  const partialInput = new Map();
  return {
    push(data, type) {
      if (type === "message_start") message = { ...data.message, content: blocks };
      else if (type === "content_block_start") {
        blocks[data.index] = { ...data.content_block };
        if (data.content_block.type === "text") visible(data.content_block.text);
      } else if (type === "content_block_delta") {
        const block = blocks[data.index];
        const delta = data.delta;
        if (!block) throw streamError(t('errors.model.stream_block_order'));
        if (delta.type === "input_json_delta") {
          partialInput.set(data.index, (partialInput.get(data.index) || "") + delta.partial_json);
        } else if (delta.type === "text_delta") {
          block.text = (block.text || "") + delta.text;
          visible(delta.text);
        } else if (delta.type === "thinking_delta") {
          block.thinking = (block.thinking || "") + delta.thinking;
        } else if (delta.type === "signature_delta") {
          block.signature = (block.signature || "") + delta.signature;
        }
      } else if (type === "content_block_stop" && partialInput.has(data.index)) {
        blocks[data.index].input = JSON.parse(partialInput.get(data.index));
        partialInput.delete(data.index);
      } else if (type === "message_delta" && message) {
        Object.assign(message, data.delta);
        message.usage = { ...message.usage, ...data.usage };
      } else if (type === "message_stop") ended = true;
    },
    finish() {
      if (!ended || !message?.stop_reason || partialInput.size) throw streamError(t('errors.model.stream_incomplete'));
      return message;
    },
  };
}

function interactionsDecoder(visible) {
  let result;
  const steps = [];
  const partialArguments = new Map();
  const open = new Set();
  return {
    push(data, type) {
      if (type === "step.start") {
        steps[data.index] = { ...data.step };
        open.add(data.index);
      } else if (type === "step.delta") {
        const step = steps[data.index];
        if (!step || !open.has(data.index)) throw streamError(t('errors.model.stream_step_order'));
        const delta = data.delta;
        if (delta.type === "text" && step.type === "model_output") {
          const content = step.content ||= [];
          const last = content[content.length - 1];
          if (last?.type === "text") last.text += delta.text;
          else content.push({ type: "text", text: delta.text });
          visible(delta.text);
        } else if (["image", "audio", "video", "document"].includes(delta.type) && step.type === "model_output") {
          (step.content ||= []).push(delta);
        } else if (delta.type === "thought_signature") {
          step.signature = delta.signature;
        } else if (delta.type === "thought_summary") {
          (step.summary ||= []).push(delta.content);
        } else if (delta.type === "arguments_delta") {
          partialArguments.set(data.index, (partialArguments.get(data.index) || "") + delta.arguments);
        }
      } else if (type === "step.stop") {
        if (partialArguments.has(data.index)) {
          steps[data.index].arguments = JSON.parse(partialArguments.get(data.index));
          partialArguments.delete(data.index);
        }
        open.delete(data.index);
      } else if (type === "interaction.completed") result = data.interaction;
    },
    finish() {
      if (!result || open.size) throw streamError(t('errors.model.stream_incomplete'));
      return { ...result, steps };
    },
  };
}

function createProviderStream(wire, onTextDelta) {
  const visible = text => { if (typeof text === "string" && text) onTextDelta?.(text); };
  const decoder = ({ responses: responsesDecoder, messages: messagesDecoder, interactions: interactionsDecoder }[wire] || chatDecoder)(visible);
  let buffer = "", trailingCR = false;
  function readFrame(frame) {
    const lines = frame.split("\n");
    const eventType = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
    const payload = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!payload || payload === "[DONE]") return;
    const data = JSON.parse(payload);
    const type = data.event_type || eventType || data.type;
    if (type === "error" || data.error) throw streamError(t('errors.model.stream_failed'), data);
    decoder.push(data, type);
  }
  return {
    push(text) {
      if (!text) return;
      // Each SSE line may use CR, LF or CRLF. A split CRLF is still one newline.
      if (trailingCR && text.startsWith("\n")) text = text.slice(1);
      trailingCR = text.endsWith("\r");
      buffer += text.replace(/\r\n?/g, "\n");
      const frames = buffer.split("\n\n");
      buffer = frames.pop();
      for (const frame of frames) readFrame(frame);
    },
    finish() {
      // SSE events are dispatched only after their terminating blank line.
      return decoder.finish();
    },
  };
}

module.exports = { createProviderStream };
