'use strict';
// Shared directory API. Transport, scope, pure metadata and derived cache
// publication are deliberately separate, with one orchestration policy here.
const models=require('./catalog-models.js');
const scope=require('./catalog-scope.js');
const transport=require('./catalog-transport.js');
const cache=require('./catalog-cache.js');
const {checkCancelled,totalDeadline,responseBudget,remaining}=transport;
async function loadCatalog(options) {
  const {provider,urls=[],staticModels=[],cacheFile,force=false,now=Date.now(),signal}=options;
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(provider||''))throw new Error('invalid provider name');
  checkCancelled(signal);
  // Account-live directories are never backed by ordinary file caches. Their
  // caller must use the one-shot, local account policy instead.
  if(options.accountLive)throw new Error('account-live directory requires its live policy');
  const usable=scope.usableScope(options);
  const key=usable?scope.scopeKey(options):null;
  const cached=cache.readCatalogCache({...options,allowStale:true,now});
  checkCancelled(signal);
  if(!force&&cached&&!cached.stale)return cached;
  const deadline=totalDeadline(options),budget=responseBudget(options);
  for(const url of usable?urls:[]){
    try {
      remaining(deadline,signal);
      const rows=await transport.fetchCatalog(url,options,deadline,budget);
      remaining(deadline,signal);
      if(!rows.length)throw new Error('empty catalog');
      const result={schema_version:2,scope:key,fetched_at:now,models:rows,source:'remote',stale:false};
      // Disk and in-memory views share one snapshot-size ceiling. Never
      // replace a usable cache with a normalized document readers will reject.
      const bytes=cache.catalogBytes(result);
      checkCancelled(signal);
      if(cacheFile){
        try{await cache.publishCatalogCache(cacheFile,result,{signal,bytes});}
        catch(_){checkCancelled(signal);result.cache_write_failed=true;options.onWarning?.('catalog cache could not be saved');}
      }
      checkCancelled(signal);
      return result;
    }catch(error){
      checkCancelled(signal);options.onWarning?.(error.message);
      // A credential rejection must not send that same key to another URL.
      if(error.status===401||error.status===403){
        if(cacheFile)try{await cache.recordCatalogRejection(cacheFile,key,now,error.status,signal);}
        catch(_){checkCancelled(signal);options.onWarning?.('catalog rejection marker could not be saved');}
        break;
      }
    }
  }
  checkCancelled(signal);
  // A concurrent successful refresh may have published after our initial
  // read. Use the newest complete same-scope fallback, never a different
  // account or a partially published response.
  const latest=cache.readCatalogCache({...options,allowStale:true,now:Date.now()});
  if(latest||cached)return {...(latest&&(!cached||latest.fetched_at>=cached.fetched_at)?latest:cached),source:'cache',stale:true};
  return {schema_version:2,scope:key,fetched_at:null,models:models.normalizeModels(staticModels),source:'static',stale:false};
}
module.exports={...models,...scope,...transport,...cache,loadCatalog};
