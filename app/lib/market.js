"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { writeAtomic } = require("./durable-json");
const { getLanguage } = require("./i18n");

const isMarket = value => value === "cn" || value === "overseas";
let installMarket;

function resolveMarket(layout, { read = file => fs.readFileSync(file, "utf8"), write = writeAtomic,
  warn = error => console.warn("[market]", error.message) } = {}) {
  if (!layout?.portable || !layout.root || layout.error) return undefined;
  const file = path.join(layout.root, "market.json");
  const marked = isMarket(layout.market) ? layout.market : undefined;
  let recorded;
  try {
    const record = JSON.parse(read(file));
    if (record?.format === 1 && isMarket(record.market)) recorded = record.market;
    else warn(new Error("Invalid installation market record"));
  } catch (error) {
    if (error.code !== "ENOENT") warn(error);
  }
  if (marked && marked !== recorded) {
    try { write(file, JSON.stringify({ format: 1, market: marked }) + "\n"); }
    catch (error) { warn(error); }
  }
  return marked ?? recorded;
}

function initializeMarket(layout) {
  installMarket = resolveMarket(layout);
}

function tarotAvailable(market = installMarket, language = getLanguage()) {
  return isMarket(market) ? market === "cn" : language === "zh";
}

module.exports = { isMarket, resolveMarket, initializeMarket, tarotAvailable };
