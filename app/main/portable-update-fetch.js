"use strict";

const { Readable } = require("node:stream");
const { app, net } = require("electron");

// Electron's net.fetch cancels manual redirects without returning their target.
// Expose the target to the manifest reader before the next request is sent.
async function fetchPortableAsset(url, { signal }) {
  await app.whenReady();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const client = net.request({ url, redirect: "manual", credentials: "omit", useSessionCookies: false });
    let incoming;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    function onAbort() {
      incoming?.destroy(signal.reason);
      client.abort();
      cleanup();
      reject(signal.reason);
    }
    client.on("error", error => {
      cleanup();
      reject(error);
      incoming?.destroy(error);
    });
    client.on("redirect", (status, _method, destination) => {
      cleanup();
      resolve(new Response(null, { status, headers: { location: destination } }));
      client.abort();
    });
    client.on("response", response => {
      incoming = response;
      response.once("close", cleanup);
      response.once("end", cleanup);
      response.once("aborted", () => response.destroy(new Error("Portable update response interrupted")));
      const status = response.statusCode;
      const body = status === 204 || status === 205 || status === 304 ? null : Readable.toWeb(response);
      if (!body) response.resume();
      resolve(new Response(body, { status }));
    });
    signal.addEventListener("abort", onAbort, { once: true });
    client.end();
  });
}

module.exports = { fetchPortableAsset };
