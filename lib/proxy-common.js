'use strict';

const httpProxyUtils = require('./http-proxy-utils.js');

// Shared request/auth/failover/SSE primitives for local proxies (`bin/gateway`,
// `bin/keypool-proxy`, `lib/anthropic-openai-proxy.mjs`, `lib/ollama-heartbeat-proxy.mjs`).

const { createProxySse } = require('./proxy-sse.js');
const { createProxyLifecycle } = require('./proxy-lifecycle.js');

const STRIPPED_HEADERS = new Set([
  'host',
  'authorization',
  'x-api-key',
  'anthropic-auth-token',
  'connection',
  'proxy-connection',
]);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'transfer-encoding',
  'trailer',
]);

function parseListenPort(name, value) {
  const raw = String(value ?? '');
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be an integer from 1 to 65535`);
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535`);
  }
  return parsed;
}

function parsePositiveNumber(name, value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return parsed;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    if (typeof block === 'string') return block;
    if (!block || typeof block !== 'object') return '';
    return block.type === 'text' ? (block.text || '') : '';
  }).filter(Boolean).join('\n');
}


function applyAuth(headers, type, token, noneAsBearer) {
  if (type === 'none') {
    if (noneAsBearer) headers.authorization = 'Bearer ' + (token || 'crouter');
  } else if (type === 'x-api-key') {
    headers['x-api-key'] = token;
  } else if (type === 'bearer') {
    headers.authorization = 'Bearer ' + token;
  } else if (type === 'both') {
    headers.authorization = 'Bearer ' + token;
    headers['x-api-key'] = token;
  } else {
    throw new Error('unsupported candidate auth type: ' + type);
  }
  return headers;
}

const {
  configureLongLivedServer,
  headerValue,
  requestToken,
} = httpProxyUtils;

const sse = createProxySse({ headerValue });
const lifecycle = createProxyLifecycle({ headerValue });

module.exports = {
  ...sse,
  ...lifecycle,
  ...httpProxyUtils,
  applyAuth,
  contentText,
  parseListenPort,
  parsePositiveNumber,
};
