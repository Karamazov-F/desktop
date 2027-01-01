"use strict";

const FETCH_TIMEOUT_MS = 15_000;

async function readUpdateBytes(url, fetchImpl, { limit, options, httpError, missingBody, tooLarge, makeError = message => new Error(message) }) {
  const signal = options.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetchImpl(url, { ...options, signal });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw makeError(httpError(response.status));
  }
  if (!response.body) throw makeError(missingBody);

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw makeError(tooLarge);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

module.exports = { FETCH_TIMEOUT_MS, readUpdateBytes };
