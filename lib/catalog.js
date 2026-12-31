'use strict';
// Model catalogs are data. No provider code, credentials store, or inference
// is executed here. HTTP reads are bounded and bound to one explicit origin.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const {
  blockedModelSet,
  declaredSeedModels,
  fmtPrice,
  isFree,
  normalizeModels,
  positive,
  pricingOf,
  safeId,
  splitWords,
} = require('./catalog-models.js');

const TTL = 86400000;
const MAX_BYTES = 8 * 1024 * 1024;

function parseCatalogJson(bytes) {
  // Reject broken transport/cache bytes before model rows are normalized or saved.
  return JSON.parse(new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes));
}
function safeUrl(value) {
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash) throw new Error('invalid catalog URL');
  return u;
}
function requestJson(url, options = {}) {
  const u = safeUrl(url);
  const {auth = 'none', token = '', signal, timeoutMs = 8000, maxBytes = MAX_BYTES} = options;
  if (!['none', 'bearer', 'x-api-key', 'both'].includes(auth)) return Promise.reject(new Error('unsupported catalog auth'));
  const headers = {Accept: 'application/json', 'User-Agent': 'crouter/catalog'};
  if (auth !== 'none' && token) {
    if (!options.authOrigin || u.origin !== new URL(options.authOrigin).origin) return Promise.reject(new Error('catalog credential origin mismatch'));
    if (auth === 'bearer' || auth === 'both') headers.Authorization = `Bearer ${token}`;
    if (auth === 'x-api-key' || auth === 'both') headers['x-api-key'] = token;
  }
  if (auth === 'x-api-key' && u.hostname === 'api.anthropic.com') headers['anthropic-version'] = '2023-06-01';
  if (u.hostname === 'api.naga.ac') headers['x-naga-supported-endpoint'] = 'messages';
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('catalog cancelled'));
    let done = false;
    let timer;
    const finish = (err, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      if (err) reject(err); else resolve(result);
    };
    const req = (u.protocol === 'https:' ? https : http).request(u, {method: 'GET', headers}, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        // Never follow redirects with credentials, and never parse an error
        // body as a valid model list. Do not include URL queries in errors.
        const error = new Error(`catalog HTTP ${res.statusCode}`);
        error.status = res.statusCode;
        // This status is final. Draining a body that never ends would keep
        // route discovery alive after finish() has cancelled its deadline.
        res.destroy();
        finish(error);
        return;
      }
      const chunks = []; let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { finish(new Error('catalog response too large')); req.destroy(); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('aborted', () => finish(new Error('catalog response interrupted')));
      res.on('error', () => finish(new Error('catalog response failed')));
      res.on('end', () => {
        try { finish(null, parseCatalogJson(Buffer.concat(chunks))); }
        catch (_) { finish(new Error('invalid catalog JSON')); }
      });
    });
    function abort() { finish(new Error('catalog cancelled')); req.destroy(); }
    if (signal) signal.addEventListener('abort', abort, {once: true});
    req.on('error', () => finish(new Error('catalog connection failed')));
    timer = setTimeout(() => { finish(new Error('catalog deadline exceeded')); req.destroy(); }, timeoutMs);
    req.end();
  });
}
async function fetchCatalog(url, options = {}) {
  const start = Date.now();
  const deadline = options.deadlineMs || 12000;
  let next = safeUrl(url); const origin = next.origin;
  let all = [];
  for (let page = 0; page < 10; page++) {
    const left = deadline - (Date.now() - start);
    if (left <= 0) throw new Error('catalog deadline exceeded');
    let payload;
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - (Date.now() - start);
      if (remaining <= 0 || options.signal?.aborted) throw new Error('catalog deadline exceeded or cancelled');
      try {
        payload = await requestJson(next, {...options, timeoutMs: Math.min(remaining, options.timeoutMs || 8000)});
        break;
      } catch (error) {
        const retryable = (error.status >= 500 && error.status <= 599) || /connection failed|deadline exceeded|interrupted/.test(error.message);
        if (!retryable || attempt === 2 || options.signal?.aborted) throw error;
        await new Promise((resolve) => {
          const abort = () => { clearTimeout(timer); resolve(); };
          const timer = setTimeout(() => { options.signal?.removeEventListener('abort', abort); resolve(); }, Math.min(200 * (attempt + 1), remaining));
          if (options.signal?.aborted) abort(); else options.signal?.addEventListener('abort', abort, {once: true});
        });
      }
    }
    all.push(...normalizeModels(payload));
    if (!payload.has_more) return [...new Map(all.map((m) => [m.id, m])).values()];
    // Anthropic pagination; an advertised arbitrary next URL is not trusted.
    if (!safeId(payload.last_id)) throw new Error('unsupported catalog pagination');
    next = new URL(url);
    if (next.origin !== origin) throw new Error('catalog origin changed');
    next.searchParams.set('after_id', payload.last_id);
  }
  throw new Error('catalog page limit exceeded');
}
function catalogOptions(env = process.env, token = env[env.CR_CATALOG_KEY_ENV] || '') {
  const provider = env.CR_PROVIDER || '';
  const auth = env.CR_MODELS_API_AUTH || 'none';
  const surface = env.CR_MODELS_API_SURFACE || 'public';
  const sourceUrl = env.CR_CATALOG_SOURCE_URL || env.CR_BASE_URL || '';
  const urls = [];
  if (['static', 'native'].includes(env.CR_MODELS_DISCOVERY) || (auth !== 'none' && !token)) {
    return {provider, urls, sourceUrl, auth, surface, token};
  }
  try {
    safeUrl(sourceUrl);
    if (env.CR_MODELS_API_URL) urls.push(safeUrl(env.CR_MODELS_API_URL).href);
    else {
      const u = safeUrl(sourceUrl);
      const p = u.pathname.replace(/\/+$/, '');
      u.pathname = p.endsWith('/v1') ? `${p}/models` : `${p}/v1/models`;
      urls.push(u.href);
    }
  } catch (_) { /* An invalid directory address has no usable scope. */ }
  const authOrigin = env.CR_MODELS_AUTH_ORIGIN || (urls[0] ? new URL(urls[0]).origin : '');
  return {provider, urls, sourceUrl, authOrigin, auth, surface, token};
}
function sourceEndpoint(value) {
  const u = safeUrl(value);
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.href;
}
function scopeKey({provider, urls = [], sourceUrl = '', authOrigin = '', surface = '', token = '', auth = 'none'}) {
  // Secret never appears in cache or filenames. A digest isolates catalog
  // entitlements after credential rotation (API keys must be high entropy).
  const directory = urls.map((url) => safeUrl(url).href);
  const endpoint = sourceUrl ? sourceEndpoint(sourceUrl) : '';
  const origin = authOrigin ? safeUrl(authOrigin).origin : '';
  return crypto.createHash('sha256').update(JSON.stringify([provider, directory, endpoint, origin, surface, auth, auth === 'none' ? '' : token])).digest('hex');
}
function readCatalogCache(options) {
  const {cacheFile, now = Date.now(), urls = [], auth = 'none', token = '', allowStale = false} = options;
  if (!cacheFile || !urls.length || (auth !== 'none' && !token)) return null;
  try {
    const stat = fs.lstatSync(cacheFile);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const cached = parseCatalogJson(fs.readFileSync(cacheFile));
    if (cached.schema_version !== 2 || cached.scope !== scopeKey(options) || !Array.isArray(cached.models)) return null;
    if (!Number.isSafeInteger(cached.fetched_at) || cached.fetched_at <= 0 || cached.fetched_at > now) return null;
    const stale = now - cached.fetched_at >= TTL;
    if (stale && !allowStale) return null;
    const models = normalizeModels(cached.models);
    return models.length ? {...cached, models, source: 'cache', stale} : null;
  } catch (_) { return null; }
}
function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    fs.renameSync(tmp, file);
  } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}
async function loadCatalog(options) {
  const {provider, urls = [], staticModels = [], cacheFile, force = false, now = Date.now()} = options;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(provider || '')) throw new Error('invalid provider name');
  const usable = urls.length && ((options.auth || 'none') === 'none' || options.token);
  const scope = usable ? scopeKey(options) : null;
  const cached = readCatalogCache({...options, allowStale: true, now});
  if (!force && cached && !cached.stale) return cached;
  const start = Date.now(); const deadlineMs = options.deadlineMs || 12000;
  for (const url of usable ? urls : []) {
    const left = deadlineMs - (Date.now() - start);
    if (left <= 0 || options.signal?.aborted) break;
    try {
      const models = await fetchCatalog(url, {...options, deadlineMs: left});
      if (!models.length) throw new Error('empty catalog');
      const result = {schema_version: 2, scope, fetched_at: now, models, source: 'remote', stale: false};
      if (cacheFile) {
        try { atomicJson(cacheFile, result); }
        catch (_) { result.cache_write_failed = true; if (options.onWarning) options.onWarning('catalog cache could not be saved'); }
      }
      return result;
    } catch (error) {
      if (options.signal?.aborted) throw new Error('catalog cancelled');
      if (options.onWarning) options.onWarning(error.message);
      // A credential rejection is not a reason to send the same secret to
      // another guessed URL. Static/offline fallback remains available.
      if (error.status === 401 || error.status === 403) break;
    }
  }
  if (cached) return {...cached, source: 'cache', stale: true};
  return {schema_version: 2, scope, fetched_at: null, models: normalizeModels(staticModels), source: 'static', stale: false};
}
module.exports = {
  atomicJson,
  blockedModelSet,
  catalogOptions,
  declaredSeedModels,
  fetchCatalog,
  fmtPrice,
  isFree,
  loadCatalog,
  normalizeModels,
  positive,
  pricingOf,
  readCatalogCache,
  requestJson,
  safeId,
  safeUrl,
  scopeKey,
  sourceEndpoint,
  splitWords,
};
