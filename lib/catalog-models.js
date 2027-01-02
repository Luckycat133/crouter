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

function tokenLimit(...values) {
  const limits = values.map(positive).filter(Boolean);
  return limits.length ? Math.min(...limits) : 0;
}

// Directory pricing is a typed schedule, independent of account entitlements.
// Retain raw pricing for catalog/JSON consumers and derive all labels here.

const FLAT_PAIRS = [
  ['prompt', 'completion'], ['input', 'output'], ['per_input_token', 'per_output_token'],
];
const TIER_PAIRS = [['input_price', 'output_price']];
const UNIT_KEYS = new Set(['unit', 'units', 'rate_unit', 'price_unit']);
// Recognize additional metered components without assuming their units are
// per token. Other fields are retained as unknown pricing metadata, not
// invented charges (even when their value happens to be numeric).
const FEE_KEYS = new Set([
  'request', 'image', 'image_output', 'audio', 'audio_output',
  'web_search', 'internal_reasoning', 'input_cache_read', 'input_cache_write',
  'cache_read', 'cache_write', 'cache_creation',
  'request_price', 'image_price', 'audio_price', 'cache_read_price', 'cache_write_price',
  'cache_creation_price', 'input_cache_read_price', 'input_cache_write_price',
  'per_request', 'per_image', 'per_audio',
]);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const UNKNOWN = {prompt:null, completion:null};
const EMPTY = {base:UNKNOWN,incomplete:true,tiered:false,fee:false,unknownFee:false,free:false,signature:null};
const ZERO = {digits:'0', power:0, value:0, identity:'0'};

// Numeric strings carry more evidence than binary64 can represent (including
// positive sub-cent prices and two distinct strings that round to one Number).
// Keep a canonical decimal identity alongside the compatible numeric view.
function decimal(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  const match = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/i.exec(text);
  if (!match) return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  const dot = match[2].indexOf('.');
  const fractionLength = dot === -1 ? 0 : match[2].length - dot - 1;
  const significant = match[2].replace('.', '').replace(/^0+/, '');
  if (!significant) return ZERO;
  // Keep the existing numeric range contract. A nonzero price that
  // underflowed into binary zero is unknown, never free.
  if (!numeric || match[1] === '-') return null;
  const digits = significant.replace(/0+$/, '');
  const power = Number(match[3] || 0) - fractionLength + significant.length - digits.length;
  if (!Number.isSafeInteger(power)) return null;
  return {digits, power, value:numeric, identity:digits+'e'+power};
}

function sameRate(a, b) {
  return Boolean(a && b && a.identity === b.identity);
}

function compatibleMetadata(key, value) {
  if (key === 'currency') return typeof value === 'string' && value.trim().toUpperCase() === 'USD';
  return typeof value === 'string' &&
    ['token', 'per_token', 'per-token', 'usd/token'].includes(value.trim().toLowerCase());
}

function readPair(row, pairs) {
  const declared = pairs.filter(pair => pair.some(key => Object.hasOwn(row,key)));
  if (!declared.length) return UNKNOWN;
  const ownRate = key => Object.hasOwn(row,key) ? decimal(row[key]) : null;
  const primary = declared.find(pair => pair.every(ownRate)) || declared[0];
  // A complete pair must belong to one documented pricing shape. Don't
  // join two unrelated half shapes to manufacture a zero-price quote.
  const read = index => {
    const initial = ownRate(primary[index]);
    if (!initial) return null;
    for (const pair of declared) {
      const key = pair[index];
      if (Object.hasOwn(row,key) && !sameRate(initial,ownRate(key))) return null;
    }
    return initial;
  };
  return {prompt:read(0), completion:read(1)};
}

function band(row, pairs, thresholdKey) {
  const consumed = new Set(pairs.flat());
  if (thresholdKey) consumed.add(thresholdKey);
  let usableUnits = true;
  const extra = Object.create(null);
  let fee = false, unknownFee = false;
  for (const [key,value] of Object.entries(row)) {
    if (consumed.has(key)) continue;
    if (key === 'currency' || UNIT_KEYS.has(key)) {
      if (!compatibleMetadata(key,value)) usableUnits = false;
      continue;
    }
    // Pricing payloads can carry metered components beyond text input and
    // output. Do not assume unspecified shapes are zero. The original data
    // is retained, so we do not need to guess the units of an extra charge.
    const parsed = FEE_KEYS.has(key) ? decimal(value) : null;
    if (!parsed) unknownFee = true;
    else {
      extra[key] = parsed.identity;
      fee ||= parsed.value > 0;
    }
  }
  const pair = usableUnits ? readPair(row,pairs) : UNKNOWN;
  const complete = pair.prompt !== null && pair.completion !== null;
  return {
    pair, fee, unknownFee,
    complete:complete && !unknownFee,
    free:complete && !unknownFee && !fee && pair.prompt.value === 0 && pair.completion.value === 0,
    signature:complete && !unknownFee ? [pair.prompt.identity,pair.completion.identity,extra] : null,
  };
}

function tierThreshold(value) {
  const parsed = decimal(value);
  return parsed && parsed.power >= 0 && Number.isSafeInteger(parsed.value) ? parsed.value : null;
}

function pricingEvidence(model) {
  const pricing = model && model.pricing;
  if (object(pricing)) {
    const base = band(pricing,FLAT_PAIRS);
    // A single flat price and a one-band zero-threshold declaration have
    // precisely the same known text-rate schedule.
    return {base:base.pair, incomplete:!base.complete, tiered:false, fee:base.fee,
      unknownFee:base.unknownFee,free:base.free,signature:base.complete ? [[0,base.signature]] : null};
  }
  if (!Array.isArray(pricing) || !pricing.length) return EMPTY;
  const byThreshold = new Map();
  let incomplete = false, unknownFee = false, fee = false;
  for (const row of pricing) {
    if (!object(row)) {incomplete = true;continue;}
    const threshold = tierThreshold(row.prompt_tokens_threshold);
    if (threshold === null) {incomplete = true;continue;}
    const quote = band(row,TIER_PAIRS,'prompt_tokens_threshold');
    fee ||= quote.fee;
    unknownFee ||= quote.unknownFee;
    incomplete ||= !quote.complete;
    if (!byThreshold.has(threshold)) byThreshold.set(threshold,quote);
    else {
      const previous = byThreshold.get(threshold);
      if (!previous?.signature || !quote.signature || !isDeepStrictEqual(previous.signature,quote.signature)) {
        // Identical repeated tiers are harmless. Conflicting/incomplete
        // declarations at the same threshold stay ambiguous even if a
        // third row happens to agree with one of the first two.
        byThreshold.set(threshold,null);
        incomplete = true;
      }
    }
  }
  const base = byThreshold.get(0);
  const rows = [...byThreshold.values()];
  incomplete ||= !base;
  const free = !incomplete && rows.every(row=>row.free);
  return {
    base:base?.pair || UNKNOWN, incomplete, tiered:byThreshold.size > 1 || incomplete,
    fee,unknownFee,free,
    signature:incomplete ? null :
      [...byThreshold].sort(([a],[b])=>a-b).map(([threshold,quote])=>[threshold,quote.signature]),
  };
}

function pricingOf(model) {
  const {base} = pricingEvidence(model);
  return {prompt:base.prompt?.value ?? null, completion:base.completion?.value ?? null};
}

function isFree(model) {
  return pricingEvidence(model).free;
}

function roundedPrefix(digits, length) {
  const prefix = digits.slice(0,length).padEnd(length,'0');
  return (BigInt(prefix) + (digits[length] >= '5' ? 1n : 0n)).toString();
}

function scientific(digits, exponent) {
  let value = roundedPrefix(digits,5);
  if (value.length > 5) {exponent++;value=value.slice(0,5);}
  const fractional = value.slice(1).replace(/0+$/,'');
  return value[0]+(fractional?'.'+fractional:'')+'e'+(exponent>=0?'+':'')+exponent;
}

function perMillion(rate) {
  if (rate.value === 0) return '0.00';
  const power = rate.power+6, exponent = rate.digits.length-1+power;
  // For ordinary dollar amounts round the supplied decimal to cents. Avoid
  // binary half-cent ties (1.005 -> 1.00) and overflow from value * 1e6.
  if (exponent >= -2 && exponent < 12) {
    const cents = roundedPrefix(rate.digits,rate.digits.length+power+2).padStart(3,'0');
    return cents.slice(0,-2)+'.'+cents.slice(-2);
  }
  if (exponent >= -6 && exponent < -2) {
    // Keep sub-cent values visibly positive with up to six decimal places.
    const fraction = roundedPrefix(rate.digits,rate.digits.length+power+6).padStart(7,'0');
    return fraction.slice(0,-6)+'.'+fraction.slice(-6).replace(/0+$/,'');
  }
  return scientific(rate.digits,exponent);
}

function priceDisplay(model) {
  const p = pricingEvidence(model);
  if (!p.base.prompt || !p.base.completion) return {full:'unknown',compact:'unknown'};
  if (p.free) return {full:'FREE',compact:'FREE'};
  const tokens = '$'+perMillion(p.base.prompt)+'/$'+perMillion(p.base.completion);
  if (p.tiered) {
    return {full:'tiered base '+tokens+(p.fee?' +fees':'')+(p.unknownFee?' (fees unknown)':'')+
      (p.incomplete?' (incomplete)':''),compact:'tiered'};
  }
  if (p.fee) return {full:'fees + '+tokens+(p.unknownFee?' (other fees unknown)':''),compact:'fees'};
  if (p.unknownFee) return {full:'fees unknown '+tokens,compact:'fees?'};
  return {full:tokens,compact:'paid'};
}

function fmtPrice(model) {
  return priceDisplay(model).full;
}

function samePricing(left,right) {
  if (isDeepStrictEqual(left,right)) return true;
  const a = pricingEvidence({pricing:left}).signature;
  const b = pricingEvidence({pricing:right}).signature;
  return a !== null && b !== null && isDeepStrictEqual(a,b);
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
        else if(!samePricing(row.pricing,normalized.pricing)){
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
  priceDisplay,
  safeId,
  splitWords,
};
