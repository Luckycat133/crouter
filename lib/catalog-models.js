'use strict';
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

function normalizeChatModel(m, id) {
  // Explicit modality / endpoint restrictions take precedence over names.
  const out = m.output_modalities || (m.architecture && m.architecture.output_modalities);
  if (Array.isArray(out) && out.length && !out.includes('text')) return null;
  if (m.type && ['image', 'video', 'audio', 'embedding', 'embeddings', 'reranking'].includes(m.type)) return null;
  if (m.batch_only === true || /(?:^|[-/:])batch(?:$|[-/:])/i.test(id)) return null;
  const operations = Array.isArray(m.operations) ? m.operations : [];
  const chat = operations.find((op) => {
    if (!op || typeof op !== 'object') return false;
    const endpoints = Array.isArray(op.endpoints) ? op.endpoints : [];
    return endpoints.some((e) => {
      const endpoint = typeof e === 'string' ? e : (e?.path || e?.type);
      return typeof endpoint === 'string' && /messages|chat|responses/.test(endpoint);
    });
  });
  if (operations.length && !chat) return null;
  const top = m.top_provider || {};
  const limits = (chat && chat.limits) || {};
  return {
    id,
    name: typeof (m.name || m.display_name) === 'string' ? (m.name || m.display_name).slice(0, 512) : '',
    context_length: tokenLimit(firstPositive(m.context_length, m.context_window, m.context_size, m.max_input_tokens), top.context_length, limits.context_window),
    max_output_tokens: tokenLimit(firstPositive(m.max_output_tokens, m.max_tokens), top.max_completion_tokens, limits.max_output_tokens),
    pricing: m.pricing && typeof m.pricing === 'object' ? m.pricing : {},
    supported_parameters: Array.isArray(m.supported_parameters) ? m.supported_parameters.filter((x) => typeof x === 'string') : [],
    input_modalities: Array.isArray(m.input_modalities) ? m.input_modalities : (m.architecture?.input_modalities || []),
    output_modalities: Array.isArray(out) ? out : [],
    effort_levels: Array.isArray(m.effort?.supported_levels) ? m.effort.supported_levels : (Array.isArray(m.effort_levels) ? m.effort_levels : []),
    // Catalog listing is never evidence of this account's model entitlement.
    verification: 'catalog-only',
  };
}

function normalizeModels(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('invalid catalog JSON');
  const rows = Array.isArray(payload) ? payload : (payload.data || payload.models);
  if (!Array.isArray(rows)) throw new Error('catalog must contain a model array');
  const seen = new Set();
  const models = [];
  for (const value of rows) {
    const m = typeof value === 'string' ? {id: value} : value;
    if (!m || typeof m !== 'object' || !safeId(m.id || m.model)) continue;
    const id = m.id || m.model;
    if (seen.has(id)) continue;
    const model = normalizeChatModel(m, id);
    if (model) {
      seen.add(id);
      models.push(model);
    }
  }
  return models;
}

module.exports = {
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
