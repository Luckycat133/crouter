#!/usr/bin/env node
'use strict';
// Environment -> route JSON. Account-live App policies may read only their
// existing loopback directory; --check disables those reads. Inspect hides secrets.
const fs = require('node:fs');
const {blockedModelSet, catalogOptions, matchesCandidates, positive, readCatalogCache, sourceEndpoint, splitWords} = require('./catalog.js');
const {safeJsonParse} = require('./http-proxy-utils.js');
const {statePaths} = require('./model-state.js');
const {accountLiveEnabled, loadAccountLiveCatalog} = require('./account-live-catalog.js');
const env = (name) => process.env[name] || '';

function localGuard(override) {
  return env('CR_BONSAI_LOCAL_GUARD') === '1' && !env(override) ? {local_owner: true} : {};
}

// Pool transport uses one ASCII-space separator between already validated
// credentials. Do not reinterpret Unicode whitespace or controls as more
// credentials, and do not silently normalize an empty segment.
function credentialTokens(value) {
  if (!value) return [];
  const tokens = value.split(' ');
  if (tokens.some(token => !token || /[\s\x00-\x1f\x7f]/u.test(token))) throw new Error('invalid pooled credential');
  return tokens;
}
function dualSourceEntries() {
  const entries = [];
  if (env('CR_DEFAULT_TOKEN')) {
    entries.push({
      url: env('CR_DEFAULT_URL'),
      type: env('CR_DEFAULT_TYPE') || 'bearer',
      token: env('CR_DEFAULT_TOKEN'),
      label: 'default-account',
      surface: 'default',
      explicitOverride: 'CR_BONSAI_EXPLICIT_DEFAULT_URL',
    });
  }
  if (env('CR_API_KEY')) {
    entries.push({
      url: env('CR_API_URL'),
      type: env('CR_API_TYPE') || env('CR_AUTH_SCHEME') || 'both',
      token: env('CR_API_KEY'),
      label: env('CR_AUTH_MODE') === 'static' ? 'static-placeholder' : 'api-key',
      surface: env('CR_EXPLICIT_API') ? 'api' : 'auth',
      explicitOverride: 'CR_BONSAI_EXPLICIT_API_URL',
    });
  }
  return entries;
}

function dualCandidates() {
  return dualSourceEntries().map(({url, type, token, label}) => ({url, type, token, label}));
}

function buildCandidates() {
  if (env('CR_SURFACE_CANDIDATES')) {
    const supplied = safeJsonParse(env('CR_SURFACE_CANDIDATES'));
    if (!Array.isArray(supplied)) throw new Error('CR_SURFACE_CANDIDATES must be an array');
    return supplied.map((c) => ({url: c.url, auth: {type: c.type, token: c.token}, model_map: c.model_map || {}, label: c.label || '', surface: c.surface || 'auth', extra_env: []}));
  }
  const apiUrl = env('CR_API_URL');
  const localApi = localGuard('CR_BONSAI_EXPLICIT_API_URL');
  const keys = credentialTokens(env('CR_KEYPOOL_KEYS'));
  if (keys.length) return keys.map((token, index) => ({url: apiUrl, auth: {type: 'x-api-key', token}, label: `key-${index + 1}`, extra_env: [], ...localApi}));
  const entries = dualSourceEntries();
  if (entries.length) {
    return entries.map(({url, type, token, label, surface, explicitOverride}) => ({
      url,
      auth: {type, token},
      label,
      surface,
      extra_env: [],
      ...localGuard(explicitOverride),
    }));
  }
  if (env('CR_AUTH_MODE') === 'none') {
    return [{url: apiUrl, auth: {type: 'none', token: env('CR_NONE_TOKEN')}, label: 'no-auth', surface: 'public', extra_env: [], ...localApi}];
  }
  return [];
}
function surfaceCandidates() {
  const candidates = [];
  const modelMap = (prefix) => {
    const map = {};
    const def = env(`CR_${prefix}_MODEL`);
    for (const suffix of ['', '_OPUS', '_SONNET', '_HAIKU', '_SUBAGENT']) {
      const logical = env('CR_MODEL' + suffix);
      const upstream = env(`CR_${prefix}_MODEL${suffix}`) || (suffix ? def : '');
      if (!logical || !upstream) continue;
      if (Object.hasOwn(map, logical) && map[logical] !== upstream) throw new Error(`${prefix.toLowerCase()} model map is ambiguous for ${JSON.stringify(logical)}`);
      map[logical] = upstream;
    }
    return map;
  };
  const append = (surface, prefix, tokens, map) => {
    const url = env(`CR_${prefix}_URL`);
    if (!url) return;
    credentialTokens(tokens).forEach((token, i) => candidates.push({url, type: env(`CR_${prefix}_TYPE`) || 'bearer', token, model_map: map,
      label: `${surface}-${i + 1}`, surface: prefix.toLowerCase()}));
  };
  const plan = modelMap('PLAN');
  const api = modelMap('API');
  append('token-plan', 'PLAN', env('CR_PLAN_TOKENS'), plan);
  const hasPlan = candidates.length > 0;
  const paidAllowed = !hasPlan || env('CROUTER_ALLOW_PAID_FALLBACK') === '1';
  // An explicit fee opt-in is not permission to silently substitute a
  // different upstream model. Compare every declared logical tier, not names.
  const sameMapping = Object.keys(plan).every((key) => Object.hasOwn(api, key) && api[key] === plan[key]);
  const modelAllowed = !hasPlan || sameMapping || env('CROUTER_ALLOW_CROSS_MODEL_FALLBACK') === '1';
  if (paidAllowed && modelAllowed) append('api-key', 'API', env('CR_API_TOKENS'), api);
  return candidates;
}
function catalogBinding(candidates) {
  const opts=catalogOptions(process.env,candidates[0].auth.token);
  return opts.provider&&matchesCandidates(opts,candidates)?opts:null;
}
function cachedCatalogRows(candidates) {
  const opts=catalogBinding(candidates);
  if(!opts)return [];
  const cached=readCatalogCache({...opts,cacheFile:statePaths(opts.provider).cache});
  return cached?.models||[];
}
function compatibleCatalogRow(row,candidates,endpoints) {
  // The directory enumerated exact upstream IDs, not the logical names of
  // another mapping/adapter. Leave the declared route, but not foreign caps.
  if(candidates.some(c=>Object.hasOwn(c.model_map||{},row.id)&&c.model_map[row.id]!==row.id))return false;
  if(Object.hasOwn(endpoints,row.id)){
    try{return candidates.every(c=>sourceEndpoint(c.url)===sourceEndpoint(endpoints[row.id]));}
    catch(_){return false;}
  }
  return true;
}
// Whitespace-separated name=value pairs, matching provider override semantics:
// exact match first, then a trailing ':' name matches that id family.
function parseModelOverrides(value) {
  const map = new Map();
  for (const pair of splitWords(value)) {
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    const name = pair.slice(0, eq);
    const limit = positive(pair.slice(eq + 1));
    if (name && limit) map.set(name, limit);
  }
  return map;
}
function overrideLimit(map, model) {
  if (map.has(model)) return map.get(model);
  for (const [name, limit] of map) {
    if (name.endsWith(':') && model.startsWith(name)) return limit;
  }
  return null;
}
function declaredModelLimits() {
  return {
    context: positive(env('CR_CONTEXT_TOKENS')),
    output: positive(env('CR_MAX_OUTPUT_TOKENS')),
    overrides: parseModelOverrides(env('CR_MODEL_CONTEXT_OVERRIDES')),
    primary: env('CR_PRIMARY_MODEL') || splitWords(env('CR_MODELS'))[0] || '',
  };
}
function modelMetadataMap(models, limits, catalog, profiles = new Map()) {
  const meta = {};
  for (const m of models) {
    const entry = {};
    const profile=profiles.get(m);
    if(profile){
      if(profile.contextTokens!==null)entry.context_length=profile.contextTokens;
      if(profile.maxOutputTokens!==null)entry.max_output_tokens=profile.maxOutputTokens;
      if(Object.keys(entry).length)Object.defineProperty(meta,m,{value:entry,enumerable:true,configurable:true});
      continue; // no legacy preset or unbound cached directory caps
    }
    const overridden = overrideLimit(limits.overrides, m);
    if (overridden !== null) entry.context_length = overridden;
    else if (m === limits.primary && limits.context) entry.context_length = limits.context;
    if (limits.output && m === limits.primary) entry.max_output_tokens = limits.output;
    const row = catalog.get(m);
    if (row) {
      if (row.context_length) entry.context_length = Math.min(entry.context_length || row.context_length, row.context_length);
      if (row.max_output_tokens) entry.max_output_tokens = Math.min(entry.max_output_tokens || row.max_output_tokens, row.max_output_tokens);
    }
    if (Object.keys(entry).length) Object.defineProperty(meta,m,{value:entry,enumerable:true,configurable:true});
  }
  return meta;
}
// Model-specific local endpoints are allowed only on unauthenticated loopback
// routes. They must never send a remote credential to a different origin.
function modelEndpoints(models, candidates, profiles = new Map()) {
  const entries = splitWords(env('CR_MODEL_ENDPOINT_OVERRIDES'));
  if (!entries.length && !profiles.size) return {};
  if (env('CR_AUTH_MODE') !== 'none' || candidates.some(c => (c.auth?.type || 'none') !== 'none')) throw new Error('model endpoints require an unauthenticated local provider');
  const endpoints = {};
  const add=(model,url)=>{
    if (!models.includes(model) || Object.hasOwn(endpoints, model)) throw new Error('invalid exact model endpoint');
    const u = new URL(url);
    if (u.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(u.hostname) || u.username || u.password || u.search || u.hash) throw new Error('model endpoint must be credential-free HTTP loopback');
    Object.defineProperty(endpoints,model,{value:u.toString().replace(/\/$/,''),enumerable:true,configurable:true});
  };
  for (const entry of entries) {
    const eq=entry.indexOf('='),model=entry.slice(0,eq),url=entry.slice(eq+1);
    if(eq<1)throw new Error('invalid exact model endpoint');
    if(!profiles.has(model))add(model,url);
  }
  for(const profile of profiles.values())add(profile.id,profile.url);
  return endpoints;
}
function preferredRoute(routes) {
  // A live account directory can be empty or intentionally offline (--check).
  // Keep the route for inspection, but never choose a bare "provider/".
  const available = routes.filter((r) => Array.isArray(r.models) && typeof r.models[0] === 'string' && r.models[0].trim());
  return available.find((r) => r.prefix === 'anthropic') ||
    available.find((r) => r.auth_mode && !['none', 'static'].includes(r.auth_mode)) || available[0];
}
function redactedUrl(value) {
  const u = new URL(value); u.username = ''; u.password = ''; u.search = ''; u.hash = '';
  return u.toString().replace(/\/$/, u.pathname === '/' ? '/' : '');
}
function inspect(routes) {
  if (!Array.isArray(routes) || !routes.length) throw new Error('no configured HTTP routes');
  const selected = preferredRoute(routes);
  console.log('default: ' + (selected ? selected.prefix + '/' + selected.models[0] : '(no advertised models)'));
  console.log(`summary: ${routes.length} configured HTTP route(s), ${routes.reduce((s, r) => s + r.candidates.length, 0)} credential candidate(s)`);
  for (const route of routes) {
    if (!route.prefix || !Array.isArray(route.models) || !Array.isArray(route.candidates)) throw new Error('invalid route shape');
    console.log(`${route.prefix}: ${route.models.length} model(s), ${route.candidates.length} candidate(s)`);
    for (const [model, endpoint] of Object.entries(route.modelEndpoints || {})) console.log(`  model endpoint: ${model} | ${redactedUrl(endpoint)}`);
    console.log(`  account model availability: ${route.accountCatalog?.status || 'unknown'} (${route.accountCatalog?.reason || 'not-queried'})`);
    route.candidates.forEach((c, i) => console.log(`  ${i + 1}. ${c.label || 'candidate-' + (i + 1)} | ${c.auth?.type || 'none'} | ${redactedUrl(c.url)} | model-map=${Object.keys(c.model_map || {}).length}`));
  }
  console.log('secrets: redacted; network requests: 0; Claude launches: 0');
}
module.exports = {buildCandidates, dualCandidates, surfaceCandidates, preferredRoute, redactedUrl, modelMetadataMap};
async function main() {
  try {
    const [cmd, ...args] = process.argv.slice(2);
    switch (cmd) {
      case 'surface-candidates': process.stdout.write(JSON.stringify(surfaceCandidates())); break;
      case 'candidates': {
        const candidates = buildCandidates();
        if (candidates.length) {
          const blocked = blockedModelSet(env('CR_MODEL_BLOCKED'));
          const profiles=new Map((env('CR_LOCAL_PROFILE_REVISION')?
            require('./local-model-profiles.js').selectedProfiles(env('CR_PREFIX')):[]).map(p=>[p.id,p]));
          for(const id of profiles.keys())blocked.delete(id);
          const models=[...new Set([...splitWords(env('CR_MODELS')),...profiles.keys()])].filter(model=>!blocked.has(model));
          const live = accountLiveEnabled(process.env)
            ? await loadAccountLiveCatalog(process.env, {candidateUrls: candidates.map((candidate) => candidate.url)}) : null;
          const exact = env('CR_EXACT_MODELS') === '1';
          const catalogRows = live ? live.models : cachedCatalogRows(candidates);
          // A directory can annotate this adapter's models, but cannot expand its scope.
          const rows = (exact ? catalogRows.filter(row=>models.includes(row.id)) : catalogRows).filter(row=>!blocked.has(row.id)&&!profiles.has(row.id));
          const available = [...new Set([...models,...rows.map(row=>row.id)])];
          const endpoints = modelEndpoints(available,candidates,profiles);
          const scoped = rows.filter(row=>compatibleCatalogRow(row,candidates,endpoints));
          const catalog = new Map(scoped.map(row=>[row.id,row]));
          const excluded = live ? blocked : new Set([...blocked,...models,...Object.keys(endpoints)]);
          const catalogModels = scoped.map(row=>row.id).filter(id=>!excluded.has(id));
          const advertised = live ? catalogModels : [...new Set([...models,...Object.keys(endpoints),...catalogModels])];
          const limits = declaredModelLimits();
          console.log(JSON.stringify({prefix: env('CR_PREFIX'), auth_mode: env('CR_AUTH_MODE'),
            base_url: env('CR_API_URL') || env('CR_PLAN_URL') || env('CR_DEFAULT_URL'), candidates, models: advertised, catalogModels,
            ...(Object.keys(endpoints).length ? {modelEndpoints:endpoints} : {}),
            ...(blocked.size ? {blockedModels: [...blocked]} : {}),
            modelMetadata: modelMetadataMap(advertised, limits, catalog, profiles),
            ...(exact ? {exact_models: true} : {}),
            ...(live ? {accountCatalog: {status: live.status, reason: live.reason}} : {})}));
        }
        break;
      }
      case 'dual-candidates': process.stdout.write(JSON.stringify(dualCandidates())); break;
      case 'combine': {
        const routes = fs.readFileSync(args[0], 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
        fs.writeFileSync(args[1], JSON.stringify(routes, null, 2)); break;
      }
      case 'default-model': {
        const route = preferredRoute(JSON.parse(fs.readFileSync(args[0], 'utf8')));
        if (!route) throw new Error('no advertised models for the unified gateway');
        process.stdout.write(route.prefix + '/' + route.models[0]); break;
      }
      case 'inspect': inspect(JSON.parse(fs.readFileSync(args[0], 'utf8'))); break;
      default: throw new Error('unknown subcommand ' + JSON.stringify(cmd || ''));
    }
  } catch (e) { console.error('route-build.js: ' + e.message); process.exitCode = 1; }
}

if (require.main === module) main();
