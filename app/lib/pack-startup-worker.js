"use strict";
const { workerData, parentPort } = require("node:worker_threads");
const path = require("node:path");
const { roots, session, portable, language } = workerData;
require("./i18n").setLanguage(language);
require("./dpet-cache-lifecycle").cleanExitedSessions(path.dirname(session));
const seed = portable ? require("./pack-seed").seedBundledPacks({ from: roots[0], to: roots[1] }) : null;
parentPort.postMessage({ seed, ...require("./packs").scanStartupPacks(roots, session) });
