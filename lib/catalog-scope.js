'use strict';
// A directory is a separately declared, read-only endpoint for one provider.
// Resolve its binding before obtaining a credential, and use the same scope
// in the picker, passive readers and unified route snapshots.
const crypto = require('node:crypto');
const AUTH_TYPES = new Set(['none', 'bearer', 'x-api-key', 'both']);
const SURFACES = new Set(['public','api','plan','auth']);
const ACCOUNT_LIVE_PROVIDERS = new Set(['antigravity','antigravity-claude']);
function safeUrl(value) {
  if (typeof value !== 'string' && !(value instanceof URL)) throw new Error('invalid catalog URL');
  if (typeof value === 'string' && (value.trim() !== value || /[\x00-\x1f\x7f]/.test(value))) throw new Error('invalid catalog URL');
  let u;
  try { u = new URL(value); } catch (_) { throw new Error('invalid catalog URL'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash) throw new Error('invalid catalog URL');
  return u;
}
function sourceEndpoint(value) {
  const u = safeUrl(value);
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.href;
}
function explicitOrigin(value) {
  const u = safeUrl(value);
  if (u.pathname !== '/' || u.search) throw new Error('invalid catalog auth origin');
  return u.origin;
}
function validCredential(token) {
  // Node only supports the HTTP header byte range. Reject rather than let a
  // malformed account key become a public GET, another token, or a raw error.
  return typeof token === 'string' && token.length > 0 && token.length <= 65536 &&
    !/[\s\x00-\x1f\x7f-\x9f]/u.test(token) && !/[^\x21-\xff]/u.test(token);
}
function accountLiveEnabled(env = process.env) {
  return env.CR_MODELS_ACCOUNT_LIVE === '1' && ACCOUNT_LIVE_PROVIDERS.has(env.CR_PROVIDER);
}
function catalogBinding(env = process.env) {
  const provider = env.CR_PROVIDER || '';
  const auth = env.CR_MODELS_API_AUTH || 'none';
  const surface = env.CR_MODELS_API_SURFACE || 'public';
  const sourceUrl = env.CR_CATALOG_SOURCE_URL || env.CR_BASE_URL || '';
  const options = {provider, urls:[], sourceUrl, auth, surface, accountLive:accountLiveEnabled(env),
    passiveMatch:env.CR_CATALOG_PASSIVE_MATCH !== '0',
    passiveExcluded:String(env.CR_CATALOG_PASSIVE_EXCLUDED||'').split(/\s+/).filter(Boolean)};
  if (['static','native'].includes(env.CR_MODELS_DISCOVERY)) return options;
  try {
    if (!AUTH_TYPES.has(auth) || !SURFACES.has(surface) || (auth !== 'none' && surface === 'public')) throw new Error('invalid catalog authentication binding');
    const source = safeUrl(sourceUrl);
    const directory = env.CR_MODELS_API_URL ? safeUrl(env.CR_MODELS_API_URL) : safeUrl(source);
    if (!env.CR_MODELS_API_URL) {
      const p = directory.pathname.replace(/\/+$/, '');
      directory.pathname = p.endsWith('/v1') ? `${p}/models` : `${p}/v1/models`;
    }
    // A declared catalog URL is not itself authorization to use an inference
    // credential on another origin. The default is the inference origin;
    // an intentional separate origin needs a trusted provider declaration.
    const origin = env.CR_MODELS_AUTH_ORIGIN ? explicitOrigin(env.CR_MODELS_AUTH_ORIGIN) :
      auth === 'none' ? directory.origin : source.origin;
    if (auth !== 'none' && directory.origin !== origin) throw new Error('catalog credential origin mismatch');
    return {...options, urls:[directory.href], authOrigin:origin};
  } catch (_) {
    return {...options, invalidBinding:true};
  }
}
function catalogOptions(env = process.env, token = env[env.CR_CATALOG_KEY_ENV] || '') {
  const binding = catalogBinding(env);
  if (binding.auth === 'none') return {...binding, token:''};
  return {...binding, token, urls:validCredential(token) ? binding.urls : []};
}
function scopeKey({provider, urls = [], sourceUrl = '', authOrigin = '', surface = '', token = '', auth = 'none'}) {
  // Schema-2 compatibility: all previously valid same-origin and public
  // snapshots keep their original digest. No cleartext token is serialized.
  const directory = urls.map(url => safeUrl(url).href);
  const endpoint = sourceUrl ? sourceEndpoint(sourceUrl) : '';
  const origin = authOrigin ? safeUrl(authOrigin).origin : '';
  return crypto.createHash('sha256').update(JSON.stringify([provider,directory,endpoint,origin,surface,auth,auth === 'none' ? '' : token])).digest('hex');
}
function usableScope(options) {
  const {urls = [], auth = 'none', token = '', authOrigin = '', invalidBinding} = options;
  if (invalidBinding || !Array.isArray(urls) || !urls.length || !AUTH_TYPES.has(auth)) return false;
  if (auth !== 'none' && (!validCredential(token) || !authOrigin)) return false;
  try {
    const origin = auth === 'none' ? null : explicitOrigin(authOrigin);
    return urls.every(url => {const parsed=safeUrl(url);return !origin||parsed.origin===origin;});
  } catch (_) { return false; }
}
function matchesCandidates(options, candidates) {
  if (!usableScope(options) || options.accountLive || !Array.isArray(candidates) || !candidates.length) return false;
  try {
    const endpoint = sourceEndpoint(options.sourceUrl);
    const isPublic = options.auth === 'none' && options.surface === 'public';
    return candidates.every(candidate => sourceEndpoint(candidate.url) === endpoint &&
      ((isPublic && ['auth','public'].includes(candidate.surface)) || candidate.surface === options.surface) &&
      (options.auth === 'none' || (candidate.auth?.type !== 'none' && candidate.auth?.token === options.token)));
  } catch (_) { return false; }
}
if (require.main === module) {
  // Metadata only: used by the POSIX wrapper before resolving Keychain.
  if (process.argv[2] !== 'validate-binding' || !catalogBinding().urls.length) process.exitCode = 1;
}
module.exports = {AUTH_TYPES, safeUrl, sourceEndpoint, explicitOrigin, validCredential, accountLiveEnabled,
  catalogBinding, catalogOptions, scopeKey, usableScope, matchesCandidates};
