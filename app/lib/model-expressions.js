"use strict";
const { expressions, get } = require("./expression-catalog");

const modelEntries = expressions.filter(item => item.modelAllowed);
const accepts = id => get(id)?.modelAllowed === true;
const tag = id => accepts(id) ? `<<expr:${id}>>` : "";
const list = () => modelEntries.map(({ id, name, description }) => `${id} (${name}: ${description})`).join("; ");

function parse(text) {
  let expressionId = null;
  for (const match of String(text || "").matchAll(/<<\s*expr\s*[:：]\s*([a-z]+)\s*>>/gi)) {
    const id = match[1].toLowerCase();
    if (accepts(id)) expressionId = id;
  }
  return expressionId;
}

module.exports = { accepts, list, parse, tag };
