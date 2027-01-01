const { atomicTempTarget } = require("./memory-transaction");

const CORRUPT_NAME = /\.corrupt-\d{8}T\d{9}(?:-\d+)?$/;
const HISTORY_SEQUENCE_FILES = [".sequence", ".sequence-reserved"];

function isFormalMemoryData(entry) {
  return !entry.name.startsWith(".") && !atomicTempTarget(entry) && !/\.corrupt-[^.]*$/i.test(entry.name);
}

module.exports = { isFormalMemoryData, CORRUPT_NAME, HISTORY_SEQUENCE_FILES };
