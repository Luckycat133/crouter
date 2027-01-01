#!/usr/bin/env node
'use strict';
const {blockedModelSet, catalogOptions, declaredSeedModels, readCatalogCache, splitWords} = require('./catalog.js');
const {statePaths} = require('./model-state.js');
const {accountLiveEnabled, loadAccountLiveCatalog} = require('./account-live-catalog.js');
const env = process.env;
const name = env.CR_NAME || '';
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('invalid provider');
const keys = [];
for (const surface of ['PLAN', 'API']) for (const ref of splitWords(env[`CR_KEYS_${surface}`])) {
  if (/^[A-Za-z0-9._:@+-]+$/.test(ref)) keys.push({surface: surface.toLowerCase(), ref});
}
if (['env', 'keychain', 'keypool'].includes(env.CR_AUTH_MODE)) {
  for (const ref of splitWords(env.CR_KEYS_AUTH)) if (/^[A-Za-z0-9._:@+-]+$/.test(ref)) keys.push({surface: 'main', ref});
}
function writeInventory(status, catalog, models) {
  console.log(JSON.stringify({
    schema_version: 1, name, description: env.CR_DESC || '', status,
    model: env.CR_MODEL, hasPlan: env.CR_HAS_PLAN === '1', hasApi: env.CR_HAS_API === '1',
    authMode: env.CR_AUTH_MODE, keys, catalog, models,
    ...(env.CR_LOCAL_PROFILE_REVISION?{localProfileRevision:env.CR_LOCAL_PROFILE_REVISION}:{}),
  }));
}
async function main() {
  if (accountLiveEnabled(env)) {
    const live = await loadAccountLiveCatalog(env);
    writeInventory(live.status === 'available' ? 'ready' : live.status,
      {source: live.source, status: live.status, reason: live.reason}, live.models);
    return;
  }
  const cache = readCatalogCache({...catalogOptions(env), cacheFile: statePaths(name).cache, allowStale: true});
  const blocked = blockedModelSet(env.CR_MODEL_BLOCKED);
  const cached = (cache?.models || []).filter((m) => !blocked.has(m.id))
    .map((m) => ({...m, verification: cache.stale ? 'stale-catalog' : 'catalog-only'}));
  const cachedIds = new Set(cached.map((m) => m.id));
  const seeds = declaredSeedModels(env.CR_MODELS, blocked, cachedIds)
    .map((id) => ({id, name: '', context_length: 0, pricing: {}, verification: 'declared-only'}));
  const catalog = cache ? {source: cache.source, stale: cache.stale, fetchedAt: cache.fetched_at} : null;
  const rows=[...seeds,...cached];
  if(env.CR_LOCAL_PROFILE_REVISION){
    const profiles=require('./local-model-profiles.js');
    writeInventory(env.CR_STATUS,catalog,profiles.overlayCatalogRows(rows,profiles.selectedProfiles(name,env)));
  }else writeInventory(env.CR_STATUS,catalog,rows);
}
main().catch((error) => { console.error('catalog-inventory.js: ' + error.message); process.exitCode = 1; });
