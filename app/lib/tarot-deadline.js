// A hung provider must not leave the selected cards in the waiting state forever.
function withDeadline(promise, abort, milliseconds) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { abort(); } catch (_) {}
      const error = new Error("解读超时"); // i18n-keep: AbortError 由统一的解读失败提示映射，内部超时原因不展示
      error.name = "AbortError";
      reject(error);
    }, milliseconds);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { withDeadline };
