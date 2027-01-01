"use strict";

// Electron can read only login items pointing at a particular executable.
// Enumerate HKCU Run for earlier copies. All writes still go through Electron.
function createRegistry(koffi = require("koffi")) {
  const kernel = koffi.load("kernel32.dll");
  const adv = koffi.load("advapi32.dll");
  const create = kernel.func("void * __stdcall CreateMutexW(void *, int, const char16_t *)");
  const wait = kernel.func("uint32_t __stdcall WaitForSingleObject(void *, uint32_t)");
  const release = kernel.func("int __stdcall ReleaseMutex(void *)");
  const close = kernel.func("int __stdcall CloseHandle(void *)");
  const open = adv.func("int __stdcall RegOpenKeyExW(intptr_t, const char16_t *, uint32_t, uint32_t, _Out_ void **)");
  const next = adv.func("int __stdcall RegEnumValueW(void *, uint32_t, void *, _Inout_ uint32_t *, void *, _Out_ uint32_t *, void *, _Inout_ uint32_t *)");
  const closeKey = adv.func("int __stdcall RegCloseKey(void *)");

  // HKCU is shared across login sessions. Use the account SID, not a session-local name.
  const info = adv.func("int __stdcall GetTokenInformation(intptr_t, int, void *, uint32_t, _Out_ uint32_t *)");
  const sidLength = adv.func("uint32_t __stdcall GetLengthSid(void *)");
  const token = Buffer.alloc(256); // TOKEN_USER including the SID (at most 68 bytes).
  if (!info(-4, 1, token, token.length, [0])) throw new Error("Cannot identify login startup user");
  const sid = koffi.decode(token, "void *"); // GetCurrentProcessToken(), TokenUser
  // Decode from our own buffer. Electron cannot wrap external memory as an ArrayBuffer.
  const offset = Number(sid - koffi.address(token)), size = sidLength(sid);
  if (offset < 0 || !size || offset + size > token.length) throw new Error("Invalid login startup SID");
  const account = token.toString("hex", offset, offset + size);
  const lockName = "Global\\Covekin.LoginStartup." + account;

  function exclusive(fn) {
    // Serialize the ownership check and removal, even when several copies start together.
    const mutex = create(null, 0, lockName);
    if (!mutex) throw new Error("Cannot lock login startup");
    try {
      const result = wait(mutex, 500);
      if (result !== 0 && result !== 0x80) throw new Error("Login startup busy");
      try { return fn(); } finally { release(mutex); }
    } finally { close(mutex); }
  }

  function list() {
    const key = [null];
    const status = open(-2147483647, "Software\\Microsoft\\Windows\\CurrentVersion\\Run", 0, 1, key); // HKCU, KEY_QUERY_VALUE
    if (status === 2) return [];
    if (status !== 0) throw new Error("Cannot read login startup");
    try {
      const rows = [], name = Buffer.alloc(32768), data = Buffer.alloc(65536);
      for (let index = 0; ; index++) {
        const chars = [name.length / 2], bytes = [data.length], type = [0];
        const code = next(key[0], index, name, chars, null, type, data, bytes);
        if (code === 259) return rows; // ERROR_NO_MORE_ITEMS
        if (code === 234) continue; // Too large for a Windows startup command.
        if (code !== 0) throw new Error("Cannot enumerate login startup");
        const id = name.toString("utf16le", 0, chars[0] * 2);
        if (/^(Juzi-[a-f0-9]{16}|(?:Covekin|app\.covekin\.[a-z][a-z0-9-]{1,47})\.AutoStart)$/i.test(id)) {
          const command = type[0] === 1 ? data.toString("utf16le", 0, bytes[0]).replace(/\0$/, "") : null;
          rows.push({ name: id, command });
        }
      }
    } finally { closeKey(key[0]); }
  }
  return { exclusive, list };
}

module.exports = { createRegistry };
