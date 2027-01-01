/**
 * Encrypted character pack (.dpet)
 *
 * Layout:
 *   magic[4] = "DPET"
 *   version[1] = 1
 *   headerLen[4] LE
 *   header JSON { alg, kdf, salt, id, name, version, size }
 *   iv[12]
 *   ciphertext (gzip of DP01 payload)
 *   tag[16]
 *
 * Payload DP01:
 *   magic[4] = "DP01"
 *   count[4] LE
 *   repeated: nameLen[2] LE, name utf8, dataLen[4] LE, bytes
 *
 * This is distribution wrapping (stops casual unzip), not strong DRM.
 */
const crypto = require("crypto");
const MAGIC = Buffer.from("DPET");
const PAYLOAD_MAGIC = Buffer.from("DP01");
const VERSION = 1;
const INFO = Buffer.from("dpet-v1");
function wrapKey() {
  return crypto.createHash("sha256").update("desktop-pet-custom.dpet.v1").digest();
}

function deriveKey(salt) {
  return crypto.hkdfSync("sha256", wrapKey(), salt, INFO, 32);
}

module.exports = { MAGIC, PAYLOAD_MAGIC, VERSION, deriveKey };
