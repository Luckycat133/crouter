'use strict';
const {isDeepStrictEqual} = require('node:util');
const MAX_ROWS = 50000;
// Pure metadata and filtering rules shared by remote, cached, account-live, and static catalogs.
const safeId = (s) => typeof s === 'string' && s.length <= 512 && /^[A-Za-z0-9._:\/@\[\]-]+$/u.test(s);
const splitWords = (value) => String(value || '').split(/\s+/).filter(Boolean);
const blockedModelSet = (raw) => new Set(splitWords(raw));

function declaredSeedModels(rawModels, blocked = new Set(), excludedIds = new Set()) {
  const unique = [...new Set(splitWords(rawModels))];
  return unique.filter((id) => safeId(id) && !blocked.has(id) && !excludedIds.has(id));
}

function positive(value) {
  // Model limits are evidence, not coercible data: true and [1] do not
  // describe one token, and an object must never abort the rest of a catalog.
  if (typeof value === 'string') {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null;
    value = Number(value);
  }
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value > 0 && value <= 100000000 ? value : null;
}

function firstPositive(...values) {
  for (const value of values) {
    const n = positive(value);
    if (n !== null) return n;
  }
  return null;
}

function rate(value) {
  if (typeof value === 'string') {
    const decimal = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:e[+-]?\d+)?$/i.exec(value.trim());
    if (!decimal) return null;
    value = Number(decimal[0]);
    // A nonzero decimal rounded down by floating point is not evidence of a zero rate.
    if (value === 0 && /[1-9]/.test(decimal[1])) return null;
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function tokenLimit(...values) {
  const limits = values.map(positive).filter(Boolean);
  return limits.length ? Math.min(...limits) : 0;
}

function pricingOf(model) {
  const p = model && model.pricing;
  const pair = (a, b) => ({prompt: rate(a), completion: rate(b)});
  if (p && !Array.isArray(p)) {
    for (const [a, b] of [['prompt', 'completion'], ['input', 'output'], ['per_input_token', 'per_output_token']]) {
      if (Object.hasOwn(p, a) || Object.hasOwn(p, b)) return pair(p[a], p[b]);
    }
  }
  if (Array.isArray(p) && p.length) {
    // Only an explicitly identified base tier can be displayed as the base
    // price. Preserve the original tiers; they are not a flat billing quote.
    const base = p.find((r) => r && rate(r.prompt_tokens_threshold) === 0);
    if (base) return pair(base.input_price, base.output_price);
  }
  return pair(null, null);
}

function hasZeroRates(price) {
  // Slugs and model names are not billing proof. Unknown means unknown.
  return price.prompt === 0 && price.completion === 0;
}

function isFree(model) {
  return hasZeroRates(pricingOf(model));
}

function fmtPrice(model) {
  const p = pricingOf(model);
  if (p.prompt === null || p.completion === null) return 'unknown';
  return hasZeroRates(p) ? 'FREE' : `$${(p.prompt * 1e6).toFixed(2)}/$${(p.completion * 1e6).toFixed(2)}`;
}

function modelIdentity(value) {
  const model = typeof value === 'string' ? {id:value} : value;
  if (!model || typeof model !== 'object' || Array.isArray(model) || !safeId(model.id || model.model)) return null;
  return {model, id:model.id || model.model};
}
function explicitlyUnavailable(model) {
  return model.disabled === true || model.enabled === false || model.available === false || model.retired === true ||
    (typeof model.status === 'string' && /^(?:disabled|retired|unsupported|unavailable)$/i.test(model.status));
}
function stringList(value, fallback) {
  const list=Array.isArray(value)?value:Array.isArray(fallback)?fallback:[];
  return [...new Set(list.filter(item=>typeof item==='string'&&item.length>0&&item.length<=512))];
}
function chatEndpoint(value) {
  const endpoint=typeof value==='string'?value:(value?.path || value?.type);
  if(typeof endpoint!=='string')return false;
  const segments=endpoint.toLowerCase().replace(/^\/+|\/+$/g,'').split('/');
  if(segments.some(segment=>segment==='batch'||segment==='batches'))return false;
  const last=segments.at(-1);
  return ['messages','chat','responses','chat_completions'].includes(last)||
    (last==='completions'&&segments.at(-2)==='chat');
}
function normalizeChatModel(m, id) {
  // Explicit negative modality and endpoint constraints cannot be bypassed by
  // a malformed alternative field or an incidental substring such as batch.
  const outputSources=[m.output_modalities,m.architecture?.output_modalities].filter(Array.isArray);
  if(outputSources.some(out=>out.length&&!out.includes('text')))return null;
  const type=typeof m.type==='string'?m.type.toLowerCase():'';
  if (['image','video','audio','embedding','embeddings','reranking'].includes(type)) return null;
  if (m.batch_only === true || /(?:^|[-/:])batch(?:$|[-/:])/i.test(id)) return null;
  if (explicitlyUnavailable(m)) return null;
  const operations = Array.isArray(m.operations) ? m.operations : [];
  const chat = operations.find(op=>op&&Array.isArray(op.endpoints)&&op.endpoints.some(chatEndpoint));
  if (operations.length && !chat) return null;
  const top=m.top_provider||{}, limits=chat?.limits||{};
  return {
    id,
    name: typeof (m.name || m.display_name) === 'string' ? (m.name || m.display_name).slice(0, 512) : '',
    context_length: tokenLimit(firstPositive(m.context_length, m.context_window, m.context_size, m.max_model_len, m.max_input_tokens), top.context_length, limits.context_window),
    max_output_tokens: tokenLimit(firstPositive(m.max_output_tokens, m.max_tokens), top.max_completion_tokens, limits.max_output_tokens),
    pricing: m.pricing && typeof m.pricing === 'object' ? m.pricing : {},
    supported_parameters: stringList(m.supported_parameters),
    input_modalities: stringList(m.input_modalities, m.architecture?.input_modalities),
    output_modalities: stringList(m.output_modalities, m.architecture?.output_modalities),
    effort_levels: stringList(m.effort?.supported_levels, m.effort_levels),
    // Catalog listing is never evidence of this account's model entitlement.
    verification: 'catalog-only',
  };
}
function modelArray(payload) {
  if(!payload||typeof payload!=='object')throw new Error('invalid catalog JSON');
  const rows=Array.isArray(payload)?payload:(payload.data??payload.models);
  if(!Array.isArray(rows))throw new Error('catalog must contain a model array');
  return rows;
}
function hasPricing(pricing){return Object.keys(pricing).length>0;}
function mergeLists(left,right){
  if(!left.length)return right;
  if(!right.length)return left;
  const values=new Set(right);return left.filter(value=>values.has(value));
}
// One collector spans all pages. A duplicate is not "last row wins": keep
// known tight bounds, and never let contradictory prices turn into FREE.
// A rejected representation suppresses that exact identity for the snapshot.
function createModelCollector() {
  const entries=new Map(),excluded=new Set();let count=0;
  function add(payload){
    const rows=modelArray(payload);count+=rows.length;
    if(count>MAX_ROWS)throw new Error('catalog model row limit exceeded');
    for(const value of rows){
      const found=modelIdentity(value);if(!found)continue;
      const {model,id}=found;
      if(excluded.has(id))continue;
      const normalized=normalizeChatModel(model,id);
      if(!normalized){excluded.add(id);entries.delete(id);continue;}
      const prior=entries.get(id);
      if(!prior){entries.set(id,{row:normalized,priceConflict:false});continue;}
      const row=prior.row;
      row.name=row.name||normalized.name;
      row.context_length=tokenLimit(row.context_length,normalized.context_length);
      row.max_output_tokens=tokenLimit(row.max_output_tokens,normalized.max_output_tokens);
      if(!prior.priceConflict&&hasPricing(normalized.pricing)){
        if(!hasPricing(row.pricing))row.pricing=normalized.pricing;
        else if(!isDeepStrictEqual(row.pricing,normalized.pricing)){
          prior.priceConflict=true;row.pricing={};
        }
      }
      for(const key of ['supported_parameters','input_modalities','output_modalities','effort_levels']){
        // A genuine intersection which became empty is sticky; do not let a
        // third duplicate revive capabilities that an earlier row denied.
        if(prior[key])continue;
        const merged=mergeLists(row[key],normalized[key]);
        if(row[key].length&&normalized[key].length&&!merged.length)prior[key]=true;
        row[key]=merged;
      }
    }
  }
  return {add,models:()=>[...entries.values()].map(entry=>entry.row)};
}
function normalizeModels(payload){const collector=createModelCollector();collector.add(payload);return collector.models();}
// Account-live filtering precedes effort-tier collapsing, but must retain
// evidence that another row with this same identity was explicitly denied.
function availableRows(rows){
  if(!Array.isArray(rows)||rows.length>MAX_ROWS)throw new Error('catalog model row limit exceeded');
  const excluded=new Set();
  for(const value of rows){const found=modelIdentity(value);if(found&&explicitlyUnavailable(found.model))excluded.add(found.id);}
  return rows.filter(value=>{const found=modelIdentity(value);return found&&!excluded.has(found.id);});
}

module.exports = {
  availableRows,
  createModelCollector,
  blockedModelSet,
  declaredSeedModels,
  fmtPrice,
  isFree,
  normalizeModels,
  positive,
  pricingOf,
  safeId,
  splitWords,
};
