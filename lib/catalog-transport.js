'use strict';
// One request owner, a monotonic total deadline, and bounded directory pages.
// Account-live reads use requestJson directly (one GET, no retry); normal
// directories use the same transport with finite retries and pagination.
const http = require('node:http');
const https = require('node:https');
const {performance} = require('node:perf_hooks');
const {AUTH_TYPES,safeUrl,explicitOrigin,validCredential} = require('./catalog-scope.js');
const {safeId,createModelCollector} = require('./catalog-models.js');
const MAX_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8000;
const DEADLINE_MS = 12000;
const PAGE_LIMIT = 10;
const ATTEMPTS = 3;
const cancelError = () => new Error('catalog cancelled');
function checkCancelled(signal) { if (signal?.aborted) throw cancelError(); }
function parseCatalogJson(bytes) {
  return JSON.parse(new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes));
}
function boundedInteger(value, fallback, ceiling) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid catalog request limit');
  return Math.min(value, ceiling);
}
function totalDeadline(options) {
  return performance.now() + boundedInteger(options.deadlineMs, DEADLINE_MS, DEADLINE_MS);
}
function responseBudget(options) {return {remaining:boundedInteger(options.maxBytes,MAX_BYTES,MAX_BYTES)};}
function remaining(deadline,signal) {
  checkCancelled(signal);
  const left = Math.floor(deadline - performance.now());
  if (left <= 0) throw new Error('catalog deadline exceeded');
  return left;
}
async function requestPage(url, options = {}, onRead) {
  const u = safeUrl(url);
  const {auth = 'none', token = '', signal} = options;
  const timeoutMs = boundedInteger(options.timeoutMs,REQUEST_TIMEOUT_MS,REQUEST_TIMEOUT_MS);
  const maxBytes = boundedInteger(options.maxBytes,MAX_BYTES,MAX_BYTES);
  checkCancelled(signal);
  if (!AUTH_TYPES.has(auth)) throw new Error('unsupported catalog auth');
  const headers = {Accept:'application/json','User-Agent':'crouter/catalog'};
  if (auth !== 'none') {
    if (!validCredential(token)) throw new Error('invalid catalog credential');
    if (!options.authOrigin || u.origin !== explicitOrigin(options.authOrigin)) throw new Error('catalog credential origin mismatch');
    if (auth === 'bearer' || auth === 'both') headers.Authorization = `Bearer ${token}`;
    if (auth === 'x-api-key' || auth === 'both') headers['x-api-key'] = token;
  }
  if (auth === 'x-api-key' && u.hostname === 'api.anthropic.com') headers['anthropic-version'] = '2023-06-01';
  if (u.hostname === 'api.naga.ac') headers['x-naga-supported-endpoint'] = 'messages';
  return new Promise((resolve,reject) => {
    let done = false, timer, req, response;
    const finish = (error,result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if (error) {
        // A rejected status/body/cancel is terminal for this transport, even
        // if a malicious or broken server leaves its response open forever.
        response?.destroy(); req?.destroy(); reject(error);
      } else resolve(result);
    };
    const abort = () => finish(cancelError());
    const onResponse = res => {
      response = res;
      if (done) { res.destroy(); return; }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const error = new Error(`catalog HTTP ${res.statusCode}`); error.status = res.statusCode;
        finish(error); return;
      }
      const declaredLength = res.headers['content-length'];
      if (declaredLength !== undefined && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
        finish(new Error('catalog response too large')); return;
      }
      const chunks = []; let size = 0;
      const interrupted = () => finish(new Error('catalog response interrupted'));
      res.on('aborted',interrupted);
      res.on('error',()=>finish(new Error('catalog response failed')));
      res.on('close',()=>{ if (!done) interrupted(); });
      res.on('data',chunk => {
        if (done) return;
        size += chunk.length;
        onRead?.(chunk.length);
        if (size > maxBytes) { finish(new Error('catalog response too large')); return; }
        chunks.push(chunk);
      });
      res.on('end',()=>{
        if (done) return;
        if (!res.complete) { interrupted(); return; }
        let payload;
        try { payload = parseCatalogJson(Buffer.concat(chunks,size)); }
        catch (_) { finish(new Error('invalid catalog JSON')); return; }
        finish(null,{payload,bytes:size});
      });
    };
    try { req = (u.protocol === 'https:' ? https : http).request(u,{method:'GET',headers},onResponse); }
    catch (_) { finish(new Error('invalid catalog request')); return; }
    req.on('error',()=>finish(new Error('catalog connection failed')));
    req.on('close',()=>{if(!done&&!response)finish(new Error('catalog connection failed'));});
    // Install cancellation and deadlines before writing any bytes.
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) { abort(); return; }
    timer=setTimeout(()=>finish(new Error('catalog deadline exceeded')),timeoutMs);
    req.end();
  });
}
async function requestJson(url,options={}) { return (await requestPage(url,options)).payload; }
function retryable(error) {
  return (error.status >= 500 && error.status <= 599) || /connection failed|deadline exceeded|response (?:interrupted|failed)/.test(error.message);
}
function backoff(ms,signal) {
  return new Promise((resolve,reject)=>{
    let timer;
    const finish=error=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);if(error)reject(error);else resolve();};
    const abort=()=>finish(cancelError());
    if(signal?.aborted){abort();return;}
    timer=setTimeout(()=>finish(),ms);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
  });
}
async function readWithRetry(url,options,deadline,budget) {
  for (let attempt=0; attempt<ATTEMPTS; attempt++) {
    const left=remaining(deadline,options.signal);
    if(budget.remaining<=0)throw new Error('catalog response budget exhausted');
    try {
      return await requestPage(url,{...options,maxBytes:budget.remaining,timeoutMs:Math.min(left,boundedInteger(options.timeoutMs,REQUEST_TIMEOUT_MS,REQUEST_TIMEOUT_MS))},
        size=>{budget.remaining=Math.max(0,budget.remaining-size);});
    } catch (error) {
      checkCancelled(options.signal);
      if(budget.remaining<=0)throw new Error('catalog response budget exhausted');
      if (!retryable(error) || attempt===ATTEMPTS-1) throw error;
      await backoff(Math.min(200*(attempt+1),remaining(deadline,options.signal)),options.signal);
    }
  }
  throw new Error('catalog retry limit exceeded');
}
function pagination(payload) {
  if (!Object.hasOwn(payload,'has_more')) return null;
  if (typeof payload.has_more !== 'boolean') throw new Error('invalid catalog pagination flag');
  if (!payload.has_more) return null;
  if (!safeId(payload.last_id)) throw new Error('unsupported catalog pagination');
  return payload.last_id;
}
async function fetchCatalog(url,options={},deadline=totalDeadline(options),budget=responseBudget(options)) {
  if(options.provider==='omlx'){
    const native=require('./omlx-models.js');
    native.modelsOrigin(String(url));
    budget.remaining=Math.min(budget.remaining,2*1024*1024);
    const result=await readWithRetry(url,options,deadline,budget);
    const snapshot=native.catalogRows(result.payload);
    if(snapshot.incomplete)throw new Error('invalid oMLX model directory');
    return snapshot.rows;
  }
  const initial=safeUrl(url); let next=initial;
  const cursors=new Set(initial.searchParams.getAll('after_id'));
  const collector=createModelCollector();
  for(let page=0;page<PAGE_LIMIT;page++) {
    const result=await readWithRetry(next,options,deadline,budget);
    remaining(deadline,options.signal);
    collector.add(result.payload);
    remaining(deadline,options.signal);
    const cursor=pagination(result.payload);
    if(cursor===null)return collector.models();
    if(cursors.has(cursor))throw new Error('catalog pagination cursor repeated');
    cursors.add(cursor);
    // Never follow arbitrary next URLs. Keep the originally sealed origin,
    // path and query, changing only the supported Anthropic after_id cursor.
    next=new URL(initial);next.searchParams.set('after_id',cursor);
  }
  throw new Error('catalog page limit exceeded');
}
module.exports={MAX_BYTES,REQUEST_TIMEOUT_MS,DEADLINE_MS,parseCatalogJson,requestJson,fetchCatalog,checkCancelled,totalDeadline,responseBudget,remaining,pagination};
