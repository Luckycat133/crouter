'use strict';

const { execFile } = require('node:child_process');
const { URL } = require('url');
const { hasOwnSafe } = require('./http-proxy-utils.js');

const MAX_CONCURRENT_LSOF = 4;
const LSOF_CACHE_TTL_MS = 250;
const MAX_LSOF_CACHE_ENTRIES = 256;
let activeLsof = 0;
const lsofQueue = [];
const lsofCache = new Map();

function pruneLsofCache(now) {
  for (const [key, entry] of lsofCache.entries()) {
    if (!entry || entry.expiresAt <= now) lsofCache.delete(key);
  }
  while (lsofCache.size > MAX_LSOF_CACHE_ENTRIES) {
    const oldest = lsofCache.keys().next().value;
    if (oldest === undefined) break;
    lsofCache.delete(oldest);
  }
}

function setLsofCacheEntry(key, entry, now) {
  lsofCache.delete(key);
  lsofCache.set(key, entry);
  pruneLsofCache(now);
}

function runLsof(args, opts) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';
  const cacheKey = `${uid}\0${args.join('\0')}`;
  const now = Date.now();
  const cached = lsofCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    setLsofCacheEntry(cacheKey, cached, now);
    return Promise.resolve(cached.stdout);
  }
  if (cached) lsofCache.delete(cacheKey);
  pruneLsofCache(now);
  return new Promise((resolve) => {
    let queuedItem = null;
    const cleanupQueueAbort = () => {
      if (queuedItem && queuedItem.signal && queuedItem.onQueueAbort) {
        queuedItem.signal.removeEventListener('abort', queuedItem.onQueueAbort);
      }
    };
    const start = () => {
      cleanupQueueAbort();
      queuedItem = null;
      activeLsof++;
      const signal = opts && opts.signal;
      const onAbort = () => {
        // execFile honors signal, but resolving promptly avoids hanging queued callers.
      };
      if (signal && signal.aborted) {
        activeLsof--;
        const next = lsofQueue.shift();
        if (next) next.start();
        resolve('');
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      execFile('lsof', args, opts, (error, stdout) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        activeLsof--;
        const next = lsofQueue.shift();
        if (next) next.start();
        const out = error ? '' : stdout;
        if (!error && out) {
          const expiresAt = Date.now() + LSOF_CACHE_TTL_MS;
          setLsofCacheEntry(cacheKey, { stdout: out, expiresAt }, expiresAt);
        }
        resolve(out);
      });
    };
    const signal = opts && opts.signal;
    if (signal && signal.aborted) {
      resolve('');
      return;
    }
    if (activeLsof < MAX_CONCURRENT_LSOF) {
      start();
    } else {
      queuedItem = { start, resolve };
      if (signal) {
        const onQueueAbort = () => {
          const idx = lsofQueue.indexOf(queuedItem);
          if (idx !== -1) {
            lsofQueue.splice(idx, 1);
            resolve('');
          }
        };
        queuedItem.onQueueAbort = onQueueAbort;
        signal.addEventListener('abort', onQueueAbort, { once: true });
      }
      lsofQueue.push(queuedItem);
    }
  });
}

// Verify local peer UID owns the loopback client socket before forwarding.
async function ownsLocalPeer(socket, port, signal) {
  if (typeof process.getuid !== 'function' || socket.localAddress !== '127.0.0.1' ||
      socket.remoteAddress !== '127.0.0.1' || !socket.localPort) return false;
  if (signal && signal.aborted) return false;
  const name = 'n127.0.0.1:' + port + '->127.0.0.1:' + socket.localPort;
  for (let attempt = 0; attempt < 2 && !(signal && signal.aborted); attempt++) {
    const rows = await runLsof(
      ['-nP', '-i4TCP@127.0.0.1:' + port, '-sTCP:ESTABLISHED', '-Fpun'],
      { encoding: 'utf8', timeout: 500, maxBuffer: 64 * 1024, signal }
    );
    if (!rows) {
      if (attempt === 0 && !(signal && signal.aborted)) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      return false;
    }
    let owner;
    let inBlock = false;
    let matches = 0;
    let foreign = false;
    for (const rawLine of rows.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('p')) {
        inBlock = line.length > 1;
        owner = undefined;
      } else if (inBlock && /^u[0-9]+$/.test(line)) {
        owner = Number(line.slice(1));
      } else if (inBlock && line === name) {
        matches++;
        if (owner === undefined || owner !== process.getuid()) foreign = true;
      }
    }
    if (matches > 0) return matches === 1 && !foreign;
  }
  return false;
}

function endpointKey(target) {
  return target._proto + '//' + target._host + ':' + target._port + target._pathBase;
}

function parseRoutes(routes, createCandidateCooldown, cooldownMs, fail) {
  for (const r of routes) {
    if (r.blockedModels !== undefined &&
        (!Array.isArray(r.blockedModels) || !r.blockedModels.every((model) => typeof model === 'string'))) {
      fail('route ' + r.prefix + ' has invalid blockedModels');
    }
    r._blockedModels = new Set(r.blockedModels || []);
    if (r.exact_models === true && !Array.isArray(r.models)) fail('invalid model-scoped route for ' + r.prefix);
    if (!Array.isArray(r.candidates) || r.candidates.length === 0) {
      fail('route ' + r.prefix + ' has no candidates');
    }
    for (const c of r.candidates) {
      let u;
      try {
        u = new URL(c.url);
      } catch (e) {
        fail('bad candidate url for ' + r.prefix + ': ' + c.url);
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('only http/https: ' + c.url);
      if(r.prefix==='omlx'){
        try{require('./omlx-models.js').origin(c.url);}
        catch(_){fail('invalid oMLX native loopback route');}
        if(c.auth&&c.auth.type!=='none'||r.modelEndpoints!==undefined)fail('invalid oMLX native route binding');
      }
      if (c.local_owner === true && (r.prefix !== 'bonsai' || u.href !== 'http://127.0.0.1:11439/')) {
        fail('invalid local ownership guard for ' + r.prefix);
      }
      c._proto = u.protocol;
      c._host = u.hostname;
      c._port = u.port || (u.protocol === 'https:' ? 443 : 80);
      c._pathBase = u.pathname.replace(/\/+$/, '');
      c.auth = c.auth || { type: 'none', token: '' };
    }
    r._modelEndpoints = new Map();
    if (r.modelEndpoints !== undefined) {
      if (!r.modelEndpoints || Array.isArray(r.modelEndpoints) || typeof r.modelEndpoints !== 'object' ||
          r.auth_mode !== 'none' || r.candidates.some(c => c.auth.type !== 'none')) fail('model endpoints require an unauthenticated local provider');
      for (const [model, endpoint] of Object.entries(r.modelEndpoints)) {
        if (!hasOwnSafe(r.modelEndpoints, model)) continue;
        let u;
        try { u = new URL(endpoint); } catch { fail('invalid model endpoint'); }
        if (!Array.isArray(r.models) || !r.models.includes(model) || u.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(u.hostname) ||
            u.username || u.password || u.search || u.hash) fail('model endpoint must be an exact credential-free HTTP loopback route');
        r._modelEndpoints.set(model,{_proto:u.protocol,_host:u.hostname,_port:u.port || 80,_pathBase:u.pathname.replace(/\/+$/, '')});
      }
    }
    try {
      r._candidateCooldown = createCandidateCooldown(r.candidates.length, cooldownMs);
      // Local overrides may point at independent listeners. Keep aliases of
      // the same canonical endpoint (including the base URL) on one cooldown.
      const cooldowns = new Map();
      if (r.candidates.length === 1) cooldowns.set(endpointKey(r.candidates[0]), r._candidateCooldown);
      for (const target of r._modelEndpoints.values()) {
        const key = endpointKey(target);
        if (!cooldowns.has(key)) cooldowns.set(key, createCandidateCooldown(r.candidates.length, cooldownMs));
        target._candidateCooldown = cooldowns.get(key);
      }
    } catch (error) {
      fail(error.message);
    }
  }
}

function routeByModel(routes, prefix, model) {
  return routes.find((r) => r.prefix === prefix && r.exact_models === true && r.models.includes(model)) ||
    routes.find((r) => r.prefix === prefix && r.exact_models !== true);
}

function candidateModel(cand, requested) {
  if (
    cand.model_map &&
    typeof cand.model_map === 'object' &&
    hasOwnSafe(cand.model_map, requested)
  ) {
    return cand.model_map[requested];
  }
  return cand.model || requested;
}

function handleModels(routes, clientRes) {
  const data = [];
  for (const r of routes) {
    const catalogModels = new Set(r.catalogModels || []);
    const metadata = r.modelMetadata || {};
    for (const m of r.models) {
      if (r._blockedModels.has(m)) continue;
      const row = { id: r.prefix + '/' + m, type: 'model', object: 'model' };
      const meta = metadata[m];
      if (meta && typeof meta === 'object') {
        if (Number.isFinite(meta.context_length)) {
          row.context_length = meta.context_length;
          row.max_input_tokens = meta.context_length;
        }
        if (Number.isFinite(meta.max_output_tokens)) row.max_output_tokens = meta.max_output_tokens;
      }
      if (catalogModels.has(m)) row.verification = 'catalog-only';
      data.push(row);
    }
  }
  const body = JSON.stringify({ object: 'list', data: data, has_more: false });
  clientRes.writeHead(200, { 'content-type': 'application/json' });
  clientRes.end(body);
}


function rejectUnauthorized(res) {
  res.writeHead(401, {
    'content-type': 'application/json',
    'www-authenticate': 'Bearer realm="crouter-gateway"',
  });
  res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'invalid gateway token' } }));
}

function buildHeaders(cand, clientReq, forwardHeaders, applyAuth) {
  const headers = forwardHeaders(clientReq.headers, true);
  const a = cand.auth;
  return applyAuth(headers, a.type, a.token, true);
}

async function runCandidateChain({
  candidateOrder, maxRetries, stopped, clientRes, prefix, signal, delay, log,
  attemptCand, pipeUpstreamResponse, scope,
}) {
  for (let position = 0; position < candidateOrder.length; position++) {
    if (stopped() || clientRes.headersSent) return;
    const candidateIndex = candidateOrder[position];
    const hasNext = position + 1 < candidateOrder.length;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (stopped()) return;
      const result = await attemptCand(candidateIndex, attempt, hasNext);
      if (stopped() || result.kind === 'cancelled') return;
      if (result.kind === 'failover') break;
      if (result.kind === 'retry') {
        if (attempt < maxRetries) {
          if (result.delayMs) await delay(result.delayMs, undefined, { signal });
          if (stopped()) return;
          log('candidate ' + candidateIndex + ' on ' + prefix + ' transient, retry ' + (attempt + 1) + '/' + maxRetries);
          continue;
        }
        log('candidate ' + candidateIndex + ' on ' + prefix + ' exhausted retries -> failing over');
        break;
      }
      pipeUpstreamResponse(result.res, clientRes, scope);
      return;
    }
  }
  if (!stopped() && !clientRes.headersSent) {
    clientRes.writeHead(502, { 'content-type': 'application/json' });
    clientRes.end(
      JSON.stringify({
        error: { type: 'all_candidates_failed', message: 'no final upstream response available for ' + prefix },
      })
    );
  }
}

module.exports = {
  buildHeaders,
  rejectUnauthorized,
  runCandidateChain,
  candidateModel,
  handleModels,
  ownsLocalPeer,
  parseRoutes,
  routeByModel,
};
