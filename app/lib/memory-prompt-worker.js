"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { readMemoryForChatter } = require("./memory");

parentPort.postMessage(readMemoryForChatter(workerData.userData, workerData.packId));
