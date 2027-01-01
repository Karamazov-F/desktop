'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { writeAtomic } = require('./durable-json');
const { providerById, resolveProviderConnection } = require('./model-providers');

const MAX_CACHE_BYTES = 32 * 1024;
const MAX_ENTRIES = 256;

function loadEntries(file) {
  if (!file) return new Map();
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_CACHE_BYTES) return new Map();
      // Read at most one extra byte to detect growth since fstat.
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (bytes !== stat.size) return new Map();
      const parsed = JSON.parse(buffer.toString('utf8', 0, bytes));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
      return new Map(Object.entries(parsed).filter(([key, value]) =>
        /^[a-f0-9]{64}$/.test(key) && (value === 'yes' || value === 'no')).slice(-MAX_ENTRIES));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return new Map();
  }
}

function toolCapability(userData, settings) {
  settings ??= {};
  const connection = settings.modelConnection;
  const provider = connection?.providerId || settings.modelProvider || 'deepseek';
  const declared = connection?.tools === 'no' ? 'no' : providerById(provider)?.tools;
  const baseUrl = settings.deepseekBaseUrl || connection?.baseUrl || '';
  const route = resolveProviderConnection(provider, { ...connection, baseUrl });
  const model = settings.deepseekModel || connection?.model || '';
  // Fingerprint the effective route, including headers and credential that can select a different backend.
  const key = createHash('sha256').update(JSON.stringify([
    provider, model, route.baseUrl ?? baseUrl, route.protocol ?? connection?.protocol ?? '',
    route.region ?? connection?.region ?? '', connection?.organization || '',
    connection?.project || '', connection?.workspaceId || '', connection?.appId || '',
    settings.deepseekApiKey ?? connection?.apiKey ?? '',
  ])).digest('hex');
  const file = typeof userData === 'string' && path.isAbsolute(userData) && connection?.providerId && model
    ? path.join(userData, 'model-capabilities.json') : null;
  const saved = loadEntries(file).get(key);
  return {
    status: declared === 'yes' || declared === 'no' ? declared
      : saved === 'yes' || saved === 'no' ? saved : 'unknown',
    record(value) {
      if (!file || (value !== 'yes' && value !== 'no')) return;
      const entries = loadEntries(file);
      if (entries.get(key) === value) return;
      entries.delete(key);
      if (entries.size === MAX_ENTRIES) entries.delete(entries.keys().next().value);
      entries.set(key, value);
      try { writeAtomic(file, JSON.stringify(Object.fromEntries(entries))); }
      catch { /* The current turn can still continue if the optional cache cannot be written. */ }
    },
  };
}

function rejectsTools(error) {
  if (error?.status !== 400) return false;
  const body = error.body?.error;
  const message = String(body?.message || error.message || '');
  if (body?.param && body.param !== 'tools') return false;
  if (/tool_choice|function_calling_config|tool_config|tools\[|tool schema|function schema/i.test(message)) return false;
  const subject = '(?:tools|functions|function calling|tool calling|tool use|function calls)';
  const rejection = '(?:is not supported|are not supported|not supported|is unsupported|is not allowed|are not allowed)';
  return new RegExp('\\b' + subject + '[\`"\']? (?:parameter )?' + rejection + '\\b', 'i').test(message) ||
    new RegExp('(?:does not support|unsupported (?:parameter|field)|unknown (?:parameter|field)|unexpected (?:parameter|field))[: ]+[\`"\']?' + subject + '\\b', 'i').test(message) ||
    /\u4e0d\u652f\u6301(?:\u5de5\u5177\u8c03\u7528|\u51fd\u6570\u8c03\u7528)|(?:\u5de5\u5177\u8c03\u7528|\u51fd\u6570\u8c03\u7528)\u4e0d\u53d7\u652f\u6301/.test(message);
}

module.exports = { toolCapability, rejectsTools };
