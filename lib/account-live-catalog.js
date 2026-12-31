'use strict';
// Account-scoped local App catalogs must never be reconstructed from static
// provider seeds or a cache captured before the App's account changed.
const {accountLiveEnabled, availableRows, blockedModelSet, checkCancelled, normalizeModels, pagination, requestJson, safeUrl, sourceEndpoint} = require('./catalog.js');

const ACCOUNT_LIVE_DEADLINE_MS = 7000;
const TIER_SUFFIX = /(?:-tiered)?-(low|medium|high|xhigh|max)$/;
const TIER_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

function collapseEffortTiers(rows) {
  const hasGemini4 = rows.some((model) => model.id.startsWith('gemini-4-'));
  const filtered = hasGemini4 ? rows.filter((model) => !/^gemini-3\./.test(model.id)) : rows;
  const bareIds = new Set(filtered.map((model) => model.id).filter((id) => !TIER_SUFFIX.test(id)));
  const tiersByFamily = new Map();
  const kept = [];
  for (const model of filtered) {
    const match = model.id.match(TIER_SUFFIX);
    if (match) {
      const family = model.id.slice(0, -match[0].length);
      if (bareIds.has(family)) {
        let levels = tiersByFamily.get(family);
        if (!levels) {
          levels = new Set();
          tiersByFamily.set(family, levels);
        }
        levels.add(match[1]);
        continue;
      }
    }
    kept.push(model);
  }
  return kept.map((model) => {
    const levels = tiersByFamily.get(model.id);
    if (!levels || (Array.isArray(model.effort_levels) && model.effort_levels.length) ||
        (Array.isArray(model.effort?.supported_levels) && model.effort.supported_levels.length)) {
      return model;
    }
    const ordered = TIER_ORDER.filter((lvl) => levels.has(lvl));
    return {...model, effort_levels: ordered};
  });
}
function empty(status, reason) {
  return {models: [], source: 'account-live', stale: false, status, reason};
}
function liveEndpoint(env, candidateUrls) {
  const source = safeUrl(env.CR_CATALOG_SOURCE_URL || '');
  // This policy is for an already-running, local Antigravity proxy only. Do
  // not turn account detection into a remote request or send auth headers.
  if (source.protocol !== 'http:' || source.hostname !== '127.0.0.1' || !source.port ||
      source.username || source.password || source.search || source.hash ||
      !['', '/'].includes(source.pathname)) throw new Error('invalid local endpoint');
  const expected = `${source.origin}/v1/models`;
  if (env.CR_MODELS_API_AUTH !== 'none' || env.CR_MODELS_API_URL !== expected) throw new Error('invalid local directory binding');
  if (candidateUrls && (!candidateUrls.length || !candidateUrls.every((url) => sourceEndpoint(url) === sourceEndpoint(source.href)))) {
    throw new Error('inference endpoint differs from local directory');
  }
  return expected;
}
function acceptedModel(model, env, blocked) {
  const id = model && typeof model === 'object' && model.id;
  if (typeof id !== 'string' || id.endsWith('-disabled') || /orchestrator/i.test(id)) return false;
  if (model.disabled === true || model.enabled === false || model.available === false || model.retired === true ||
      /^(?:disabled|retired|unsupported|unavailable)$/i.test(String(model.status || ''))) return false;
  if (blocked.has(id)) return false;
  if (env.CR_PROVIDER === 'antigravity') return id.startsWith('gemini-');
  if (env.CR_PROVIDER === 'antigravity-claude') return id.startsWith('claude-');
  return false;
}
async function loadAccountLiveCatalog(env = process.env, {candidateUrls, signal, timeoutMs = ACCOUNT_LIVE_DEADLINE_MS} = {}) {
  if (!accountLiveEnabled(env)) throw new Error('account-live policy is not enabled for this provider');
  checkCancelled(signal);
  let url;
  try { url = liveEndpoint(env, candidateUrls); }
  catch (_) { return empty('unknown', 'invalid-local-binding'); }
  if (env.CR_ACCOUNT_LIVE_NETWORK === '0') return empty('unknown', 'not-queried');
  try {
    // One GET, no retries, redirects or provider secrets. The proxy bounds its
    // cold account check to 6s and reuses its account metadata cache for 5min.
    // Allow 7s here so its first eligible response can reach this consumer.
    const payload = await requestJson(url, {auth: 'none', timeoutMs, maxBytes: 2 * 1024 * 1024, signal});
    if (!payload || !Array.isArray(payload.data)) return empty('unknown', 'invalid-directory');
    // This account contract is one complete local response. A partial page
    // is not authority to publish a subset or revive static/old account rows.
    try { if (pagination(payload) !== null) return empty('unknown','incomplete-directory'); }
    catch (_) { return empty('unknown','invalid-directory'); }
    const blocked = blockedModelSet(env.CR_MODEL_BLOCKED);
    const rows=availableRows(payload.data).filter(model=>acceptedModel(model,env,blocked));
    const normalized=normalizeModels({data:rows.map(model=>({...model,
      name:model.name||model.display_name||model.description||''}))});
    const models=collapseEffortTiers(normalized).map(model=>({...model,verification:'account-directory'}));
    return {models, source: 'account-live', stale: false, status: models.length ? 'available' : 'unavailable',
      reason: models.length ? '' : 'no-available-models'};
  } catch (error) {
    if (signal?.aborted) throw new Error('catalog cancelled');
    return empty(error.status === 401 || error.status === 403 || error.status === 503 ? 'unavailable' : 'unknown',
      error.status ? `catalog-http-${error.status}` : 'local-directory-unreachable');
  }
}
module.exports = {ACCOUNT_LIVE_DEADLINE_MS, accountLiveEnabled, loadAccountLiveCatalog};
