function switchToPack(packId) {
  return require("./ipc").switchPack(packId);
}

module.exports = { switchToPack };
