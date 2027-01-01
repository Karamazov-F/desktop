const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const paths = require("./paths");

const WORKER_NAME = "sherpa-stt-worker.js";
const REQUEST_TIMEOUT_MS = 25000;
const READY_TIMEOUT_MS = 60000;

function runtimePaths() {
  const root = paths.voiceRuntimeDir();
  return {
    root,
    node: path.join(root, "node.exe"),
    modelDir: path.join(root, "models", "sensevoice-small"),
    worker: path.join(root, WORKER_NAME),
    modules: path.join(root, "node_modules"),
    dllDir: path.join(root, "node_modules", "sherpa-onnx-win-x64"),
  };
}

function assertRuntime(rt = runtimePaths()) {
  const model = path.join(rt.modelDir, "model.int8.onnx");
  const tokens = path.join(rt.modelDir, "tokens.txt");
  if (
    !fs.existsSync(rt.node) ||
    !fs.existsSync(rt.worker) ||
    !fs.existsSync(model) ||
    !fs.existsSync(tokens) ||
    !fs.existsSync(path.join(rt.modules, "sherpa-onnx-node", "sherpa-onnx.js")) ||
    !fs.existsSync(path.join(rt.dllDir, "sherpa-onnx.node"))
  ) {
    throw new Error("语音组件未随安装包提供，请重新安装 Covekin。"); // i18n-keep: 内部语音运行时错误，经 sttFailureMessage 映射为已有界面 key
  }
  return rt;
}

function createSupervisor(options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  let proc = null;
  let starting = null;
  let seq = 0;
  const pending = new Map();
  let lineBuf = "";
  let stderrTail = "";

  function handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.ready) {
      if (pending.has("ready")) {
        pending.get("ready").resolve(msg);
        pending.delete("ready");
      }
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const item = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.ok) item.resolve(msg);
      else item.reject(new Error(msg.error || "stt failed"));
    }
  }

  function attach(child) {
    const fail = (error) => failChild(child, error);
    child.stdin?.on?.("error", fail);
    child.on("error", fail);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (proc !== child) return;
      lineBuf += chunk;
      let idx;
      while ((idx = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (line) handleLine(line);
      }
    });
    child.stderr.on("data", (data) => {
      if (proc !== child) return;
      const text = data.toString();
      stderrTail = (stderrTail + text).slice(-2000);
      if (text) console.warn("[sherpa]", text.trim().slice(0, 300));
    });
    child.on("exit", (code) => {
      if (proc !== child) return;
      const detail = stderrTail.trim();
      const reason = new Error(`sherpa worker exited (${code ?? "unknown"})${detail ? `: ${detail}` : ""}`);
      failChild(child, reason, false);
    });
  }

  function failChild(child, error, kill = true) {
    if (proc !== child) return;
    proc = null;
    starting = null;
    lineBuf = "";
    stderrTail = "";
    for (const item of pending.values()) item.reject(error);
    pending.clear();
    try { if (kill && !child.killed) child.kill(); } catch (_) {}
  }

  function ensureWorker() {
    if (starting) return starting;
    if (proc) return Promise.resolve();
    const startup = new Promise((resolve, reject) => {
      let rt;
      try {
        rt = options.runtime || assertRuntime();
      } catch (err) {
        reject(err);
        return;
      }
      const pathKey = process.platform === "win32" ? "Path" : "PATH";
      const child = spawnImpl(rt.node, [rt.worker, rt.modelDir], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        cwd: rt.root,
        env: {
          ...process.env,
          NODE_PATH: rt.modules,
          [pathKey]: [rt.dllDir, rt.root, process.env[pathKey] || process.env.PATH || ""]
            .filter(Boolean)
            .join(path.delimiter),
        },
      });
      proc = child;
      attach(child);
      const timer = setTimeout(() => {
        failChild(child, new Error("SenseVoice 启动超时")); // i18n-keep: 内部语音运行时错误，经 sttFailureMessage 映射为已有界面 key
      }, readyTimeoutMs);
      pending.set("ready", {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    }).finally(() => {
      if (starting === startup) starting = null;
    });
    starting = startup;
    return startup;
  }

  function shutdown() {
    if (proc) failChild(proc, new Error("sherpa worker restarted"));
  }

  function sendRequest(obj) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const child = proc;
      if (!child || pending.has("ready")) {
        reject(new Error("sherpa worker not ready"));
        return;
      }
      const timer = setTimeout(() => {
        failChild(child, new Error("语音识别超时")); // i18n-keep: 内部语音运行时错误，经 sttFailureMessage 映射为已有界面 key
      }, requestTimeoutMs);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        child.stdin.write(JSON.stringify({ ...obj, id }) + "\n", error => {
          if (error) failChild(child, error);
        });
      } catch (error) { failChild(child, error); }
    });
  }

  function pendingCount() {
    return pending.size;
  }

  return { ensureWorker, sendRequest, shutdown, pendingCount };
}

function tempWavPath() {
  return path.join(
    os.tmpdir(),
    `pet-rec-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.wav`
  );
}

const shared = createSupervisor();

// Preserve common technical tokens while fixing SenseVoice 2024 ITN missing spaces
// between English words and numbers (e.g. "At5 pm" -> "At 5 pm").
const ITN_KEEP_PREFIXES = new Set(["mp", "utf", "sha", "md", "win", "base", "ipv", "http", "css", "html", "es", "ts", "js", "py", "ps", "rtx", "av"]);
function normalizeItnSpacing(text) {
  if (typeof text !== "string") return "";
  return text.trim().replace(/\b([A-Za-z][a-z]+)(\d+(?:st|nd|rd|th|am|pm)?)\b/g,
    (match, word, num) => ITN_KEEP_PREFIXES.has(word.toLowerCase()) ? match : `${word} ${num}`);
}

async function transcribeBuffer(buffer) {
  await shared.ensureWorker();
  const wav = tempWavPath();
  fs.writeFileSync(wav, buffer);
  try {
    const result = await shared.sendRequest({ path: wav });
    return normalizeItnSpacing(result.text);
  } finally {
    try {
      fs.unlinkSync(wav);
    } catch (_) {}
  }
}

function warmup() {
  return shared.ensureWorker().catch((err) => {
    console.warn("sherpa warmup failed", err.message);
    return null;
  });
}

module.exports = {
  runtimePaths,
  assertRuntime,
  transcribeBuffer,
  warmup,
  shutdown: () => shared.shutdown(),
  ensureWorker: () => shared.ensureWorker(),
  tempWavPath,
  normalizeItnSpacing,
  createSupervisor,
  REQUEST_TIMEOUT_MS,
};
