'use strict';

const { execFile } = require('node:child_process');
const { URL } = require('url');
const { hasOwnSafe } = require('./http-proxy-utils.js');

const MAX_CONCURRENT_LSOF = 4;
const LSOF_CACHE_TTL_MS = 250;
let activeLsof = 0;
const lsofQueue = [];
const lsofCache = new Map();

function runLsof(args, opts) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';
  const cacheKey = `${uid}\0${args.join('\0')}`;
  const now = Date.now();
  const cached = lsofCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return Promise.resolve(cached.stdout);
  }
  return new Promise((resolve) => {
    const start = () => {
      activeLsof++;
      const signal = opts && opts.signal;
      const onAbort = () => {
        // execFile honors signal, but resolving promptly avoids hanging queued callers.
      };
      if (signal && signal.aborted) {
        activeLsof--;
        const next = lsofQueue.shift();
        if (next) next();
        resolve('');
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      execFile('lsof', args, opts, (error, stdout) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        activeLsof--;
        const next = lsofQueue.shift();
        if (next) next();
        const out = error ? '' : stdout;
        if (!error && out) {
          lsofCache.set(cacheKey, { stdout: out, expiresAt: Date.now() + LSOF_CACHE_TTL_MS });
        }
        resolve(out);
      });
    };
    if (activeLsof < MAX_CONCURRENT_LSOF) start();
    else lsofQueue.push(start);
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
    let matches = 0;
    let foreign = false;
    for (const line of rows.split('\n')) {
      if (line.startsWith('p')) owner = undefined;
      else if (/^u[0-9]+$/.test(line)) owner = Number(line.slice(1));
      else if (line === name) {
        matches++;
        foreign ||= owner !== process.getuid();
      }
    }
    if (matches > 0) return matches === 1 && !foreign;
  }
  return false;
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
        let u;
        try { u = new URL(endpoint); } catch { fail('invalid model endpoint'); }
        if (!r.models.includes(model) || u.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(u.hostname) ||
            u.username || u.password || u.search || u.hash) fail('model endpoint must be an exact credential-free HTTP loopback route');
        r._modelEndpoints.set(model,{_proto:u.protocol,_host:u.hostname,_port:u.port || 80,_pathBase:u.pathname.replace(/\/+$/, '')});
      }
    }
    try {
      r._candidateCooldown = createCandidateCooldown(r.candidates.length, cooldownMs);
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
