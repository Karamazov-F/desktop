"use strict";

// Only build metadata can select this product. Never infer it from an imported
// pack, an environment variable, a filename or a preference.
const path = require("node:path");
const isMochi = product => product?.id === "app.covekin.mochi";
const supported = ["zh", "en", "ja"];
const record = x => x && typeof x === "object" && !Array.isArray(x);
const reserved = /^(?:covekin|juzi|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
function validateProduct(value) {
  const reject = field => { throw new Error("Invalid independent product: " + field); };
  if (!record(value)) reject("metadata");
  if (!Object.keys(value).every(k => ["id", "roleId", "exe", "names", "languages", "collection"].includes(k))) reject("unknown field");
  const { id, roleId, exe, names, languages, collection } = value;
  if (typeof id !== "string" || !/^app\.covekin\.[a-z][a-z0-9-]{1,47}$/.test(id)) reject("id");
  if (typeof roleId !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(roleId) || reserved.test(roleId)) reject("roleId");
  if (typeof exe !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(exe) || reserved.test(exe)) reject("exe");
  if (!Array.isArray(languages) || !["zh", "en"].every(k => languages.includes(k)) ||
      new Set(languages).size !== languages.length || !languages.every(k => supported.includes(k))) reject("languages");
  if (!record(names) || Object.keys(names).length !== languages.length ||
      !languages.every(k => Object.hasOwn(names, k) && typeof names[k] === "string" &&
        names[k].trim() && names[k].length <= 32 && !/[\p{C}{}<>]/u.test(names[k]))) reject("names");
  if (typeof collection !== "boolean") reject("collection");
  return Object.freeze({ id, roleId, exe, names: Object.freeze({ ...names }), languages: Object.freeze([...languages]), collection });
}

const metadata = require("../package.json");
const product = Object.hasOwn(metadata, "independent") ? validateProduct(metadata.independent) : null;
function resourceDir() {
  if (!product) throw new Error("No independent product configured");
  return path.join(process.resourcesPath, "independent");
}

module.exports = { product, validateProduct, resourceDir, isMochi };
