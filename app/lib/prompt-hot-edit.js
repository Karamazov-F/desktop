"use strict";
// The editor is only installed in the private development checkout.
const { existsSync } = require("node:fs");
const path = require("node:path");
module.exports = !require("./paths").isPackaged() && existsSync(path.join(__dirname, "prompt-hot-edit.private.js"))
  ? require("./prompt-hot-edit.private") : null;
