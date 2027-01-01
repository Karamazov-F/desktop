"use strict";

const { createHash } = require("node:crypto");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { UPDATE_SOURCES, sourceHosts, trustedUpdateUrl } = require("./update-sources");
const MAX_REDIRECTS = 5;
const IDLE_MS = 30_000;

function downloadError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function responseOffset(response, offset, size) {
  const status = response.statusCode;
  if (status === 200) return 0;
  if (status === 206 && offset > 0) {
    const expected = "bytes " + offset + "-" + (size - 1) + "/" + size;
    const range = response.headers["content-range"];
    if (range === expected || (Array.isArray(range) && range.length === 1 && range[0] === expected)) return offset;
  }
  if (offset > 0 && (status === 206 || status === 416)) {
    throw downloadError("PORTABLE_RESTART_PART", "The server could not resume this update part");
  }
  throw downloadError("PORTABLE_DOWNLOAD_HTTP", "Unexpected part download status: " + status);
}

function receivePart({ request, io, url, file, offset, size, onBytes, signal, idleMs, hosts }) {
  if (!trustedUpdateUrl(url, hosts)) throw downloadError("PORTABLE_DOWNLOAD_REDIRECT", "Untrusted update download URL");
  signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    const headers = { "User-Agent": "Juzi-Updater", "Accept-Encoding": "identity" };
    if (offset > 0) headers.Range = "bytes=" + offset + "-";

    const client = request({ url, redirect: "manual", credentials: "omit", useSessionCookies: false, headers });
    const controller = new AbortController();
    let timer;
    let stopReason;
    let redirects = 0;
    let transferring = false;

    function finish(error) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    }

    function stop(error) {
      if (stopReason) return;
      stopReason = error;
      controller.abort(error);
      client.abort();
      if (!transferring) finish(error);
    }

    function onAbort() {
      stop(signal.reason);
    }

    function resetTimer() {
      clearTimeout(timer);
      timer = setTimeout(() => stop(downloadError("PORTABLE_DOWNLOAD_TIMEOUT", "No update bytes received within the idle timeout")), idleMs);
    }

    client.on("error", error => stop(downloadError("PORTABLE_DOWNLOAD_INTERRUPTED", "Update connection interrupted", error)));
    client.on("redirect", (_status, _method, destination) => {
      if (++redirects > MAX_REDIRECTS || !trustedUpdateUrl(destination, hosts)) {
        stop(downloadError("PORTABLE_DOWNLOAD_REDIRECT", "Invalid update download redirect"));
        return;
      }
      client.followRedirect();
    });
    client.on("response", async response => {
      if (stopReason) {
        response.destroy();
        return;
      }
      transferring = true;
      response.on("aborted", () => stop(downloadError("PORTABLE_DOWNLOAD_INTERRUPTED", "Update response was interrupted")));
      try {
        let bytes = responseOffset(response, offset, size);
        const destination = io.createWriteStream(file, { flags: bytes ? "a" : "w" });
        await pipeline(response, async function* (chunks) {
          onBytes(bytes, 0);
          for await (const chunk of chunks) {
            if (bytes + chunk.length > size) {
              throw downloadError("PORTABLE_DOWNLOAD_SIZE", "Update part exceeds its signed size");
            }
            bytes += chunk.length;
            resetTimer();
            yield chunk;
            onBytes(bytes, chunk.length);
          }
        }, destination, { signal: controller.signal });
        if (bytes !== size) throw downloadError("PORTABLE_DOWNLOAD_INTERRUPTED", "Update response ended before completing the part");
        finish();
      } catch (error) {
        finish(stopReason || error);
        client.abort();
        response.destroy();
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    resetTimer();
    client.end();
  });
}

async function fileLength(io, file) {
  try {
    const stat = await io.promises.lstat(file);
    if (!stat.isFile()) throw downloadError("PORTABLE_PART_CACHE", "Update part cache entry must be a regular file");
    return stat.size;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function hasSignedBytes(io, file, { size, sha256 }) {
  if (await fileLength(io, file) !== size) return false;
  const hash = createHash("sha256");
  for await (const chunk of io.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex") === sha256;
}

async function downloadPart({ part, version, directory, io, request, sources = UPDATE_SOURCES, signal, onProgress = () => {},
  idleMs = IDLE_MS }) {
  signal?.throwIfAborted();
  const file = path.join(directory, part.sha256);
  const partial = file + ".part";
  if (await hasSignedBytes(io, file, part)) {
    onProgress({ source: null, received: part.size, transferred: 0 });
    return file;
  }
  await io.promises.rm(file, { force: true });

  let lastError;
  for (const source of sources) {
    signal?.throwIfAborted();
    const removePartial = () => io.promises.rm(partial, { force: true });
    let offset = await fileLength(io, partial) ?? 0;
    if (offset === part.size && await hasSignedBytes(io, partial, part)) {
      await io.promises.rename(partial, file);
      onProgress({ source: null, received: part.size, transferred: 0 });
      return file;
    }
    if (offset >= part.size) {
      await removePartial();
      offset = 0;
    }
    const hosts = sourceHosts(source);
    const transfer = start => receivePart({
      request, io, url: source.componentUrl(version, part.name), file: partial, offset: start, size: part.size, signal, idleMs, hosts,
      onBytes: (received, transferred) => onProgress({ source: source.id, received, transferred }),
    });
    try {
      try {
        await transfer(offset);
      } catch (error) {
        if (error.code !== "PORTABLE_RESTART_PART") throw error;
        await removePartial();
        await transfer(0);
      }
      if (!await hasSignedBytes(io, partial, part)) {
        throw downloadError("PORTABLE_DOWNLOAD_HASH", "Update part does not match its signed hash");
      }
      signal?.throwIfAborted();
      await io.promises.rename(partial, file);
      return file;
    } catch (error) {
      signal?.throwIfAborted();
      lastError = error;
      // A dropped connection leaves resumable bytes. A rejected response or
      // failed integrity check discards only this part before trying another source.
      if (error.code !== "PORTABLE_DOWNLOAD_INTERRUPTED") await removePartial();
    }
  }
  throw lastError || downloadError("PORTABLE_DOWNLOAD_SOURCE", "No update download source is available");
}

module.exports = { downloadPart, hasSignedBytes };
