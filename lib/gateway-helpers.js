'use strict';

const { URL } = require('url');
const { hasOwnSafe } = require('./http-proxy-utils.js');
const {ownsLocalPeer}=require('./gateway-local-peer.js');

// WHATWG URL.hostname contains brackets for IPv6; the Node socket host must
// not. Keep one canonical target for dispatch, endpoint aliases and proofs.
function httpTarget(url){
  const hostname=url.hostname;
  return {_proto:url.protocol,_host:hostname.startsWith('[')?hostname.slice(1,-1):hostname,
    _port:url.port||(url.protocol==='https:'?443:80),_pathBase:url.pathname.replace(/\/+$/,'')};
}

function endpointKey(target) {
  return JSON.stringify([target._proto,target._host,String(target._port),target._pathBase]);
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
      Object.assign(c,httpTarget(u));
      c.auth = c.auth || { type: 'none', token: '' };
    }
    r._modelEndpoints = new Map();
    if (r.modelEndpoints !== undefined) {
      if (!r.modelEndpoints || Array.isArray(r.modelEndpoints) || typeof r.modelEndpoints !== 'object' ||
          r.auth_mode !== 'none' || r.candidates.some(c => c.auth.type !== 'none')) fail('model endpoints require an unauthenticated local provider');
      for (const [model, endpoint] of Object.entries(r.modelEndpoints)) {
        // These are already own enumerable JSON fields and the destination
        // is a Map. Literal registered IDs such as constructor/__proto__
        // must not be silently discarded into a default route.
        let u;
        try { u = new URL(endpoint); } catch { fail('invalid model endpoint'); }
        if (!Array.isArray(r.models) || !r.models.includes(model) || u.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(u.hostname) ||
            u.username || u.password || u.search || u.hash) fail('model endpoint must be an exact credential-free HTTP loopback route');
        r._modelEndpoints.set(model,httpTarget(u));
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

// Resolve every attempt's actual destination and its ownership policy from
// the same immutable request selection. An exact configured local endpoint
// replaces the implicit candidate transport; it cannot borrow a proof of
// the candidate's default socket or be silently routed to that socket.
function dispatchForModel(route,requested){
  const endpoint=route._modelEndpoints.get(requested);
  return {cooldown:(endpoint||route)._candidateCooldown,candidates:route.candidates.map(candidate=>{
    const target=endpoint||candidate;
    // An explicit alias on the very same implicit socket retains its prior
    // owner guard. A distinct configured endpoint never borrows that proof.
    const sameSocket=target._proto===candidate._proto&&target._host===candidate._host&&Number(target._port)===Number(candidate._port);
    return Object.freeze({candidate,target,model:candidateModel(candidate,requested),localOwner:sameSocket&&candidate.local_owner===true});
  })};
}

function handleModels(routes, clientRes) {
  const data = [];
  for (const r of routes) {
    const catalogModels = new Set(r.catalogModels || []);
    const metadata = r.modelMetadata || {};
    for (const m of r.models) {
      if (r._blockedModels.has(m)) continue;
      const row = { id: r.prefix + '/' + m, type: 'model', object: 'model' };
      const meta = Object.hasOwn(metadata,m)?metadata[m]:null;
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
  dispatchForModel,
  handleModels,
  ownsLocalPeer,
  parseRoutes,
  routeByModel,
};
