const { t } = require("./i18n");

function localizedMessage(key, params) {
  return { message: t(key, params), messageI18n: { key, params } };
}

class UpdateError extends Error {
  constructor(key, params, options) {
    super(t(key, params), options);
    this.messageI18n = { key, params };
  }
}

module.exports = { localizedMessage, UpdateError };
