'use strict';

// Pure cryptographic envelope (AES-256-GCM + scrypt), static shell literal
// assignment parser/expander, path rebaser, and manifest schema validation
// for device migration packages. No filesystem or Keychain side effects.

const path = require('path');
const crypto = require('crypto');
const {SERVICE, REGISTRY_SURFACES, parseRegistryTsv} = require('./credential-registry.js');
const {userStateKind,validateUserState,recordLimits,modelRecord}=require('./state-schema.js');

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const own = (obj, key) => Boolean(obj) && !UNSAFE_KEYS.has(key) && Object.prototype.hasOwnProperty.call(obj, key);

const MAX = 16 * 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV = /^[A-Z][A-Z0-9_]{0,127}$/;
const SCRYPT_OPTS = {N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const MAGIC = Buffer.from('CROUTER-MIGRATE-1\n');
const REBASABLE_KEYS = new Set([
  'STATE_DIR',
  'LOG_DIR',
  'CLAUDE_BIN',
  'NODE_BIN',
  'INSTALL_DIR',
  'ANTIGRAVITY_PROXY_DIR',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLAUDE_CONFIG_DIR',
]);

const fail = (message) => { throw new Error(message); };
const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";
const environmentShell = (p) => p.env.map((x) => (
  'if [ "${' + x.name + '+set}" != set ]; then export ' + x.name + '=' + quote(x.value) + '; fi\n'
)).join('');

function isUserStateFile(name) {
  return Boolean(userStateKind(name));
}

function normalizedUserState(files){
  const result=new Map(),groups=new Map();
  for(const f of files.filter(file=>file.area==='user')){
    const info=userStateKind(f.name),bytes=Buffer.from(f.data,'base64'),value=validateUserState(f.name,bytes);
    if(info.kind==='target'){result.set(f.name,bytes);continue;}
    const group=groups.get(info.provider)||{};group[info.kind]={bytes,value};groups.set(info.provider,group);
  }
  for(const [provider,g] of groups){
    if(!g.model&&!g.record)fail('invalid orphaned migration model context');
    let record,recordBytes;
    if(g.record){
      record=g.record.value;const caps=recordLimits(record);
      if(g.model&&g.model.value!==record.model||g.context&&g.context.value!==caps.context)fail('invalid conflicting migration model state');
      record=modelRecord(provider,record.model,caps.context,caps.output,Number.isSafeInteger(record.updated_at)&&record.updated_at>=0?record.updated_at:0);recordBytes=Buffer.from(JSON.stringify(record,null,2)+'\n');
    }else{
      record=modelRecord(provider,g.model.value,g.context?.value??null,null,0);recordBytes=Buffer.from(JSON.stringify(record,null,2)+'\n');
    }
    const caps=recordLimits(record);
    result.set(`last-model-${provider}`,Buffer.from(record.model+'\n'));
    result.set(`${provider}-context`,caps.context===null?null:Buffer.from(String(caps.context)));
    result.set(`selection-${provider}.json`,recordBytes);
  }
  return result;
}

function isAllowedMigrationFile(area, name) {
  return (area === 'root' && name === 'config.sh') ||
    (area === 'provider' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.sh$/.test(name)) ||
    (area === 'registry' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.tsv$/.test(name)) ||
    (area === 'user' && isUserStateFile(name));
}

function seal(payload, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32, SCRYPT_OPTS);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(MAGIC);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
    return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), bytes]);
  } finally {
    key.fill(0);
  }
}

function open(bytes, password) {
  if (!Buffer.isBuffer(bytes) || bytes.length < MAGIC.length + 44 || !bytes.subarray(0, MAGIC.length).equals(MAGIC)) {
    fail('not a crouter migration package');
  }
  const start = MAGIC.length;
  const key = crypto.scryptSync(password, bytes.subarray(start, start + 16), 32, SCRYPT_OPTS);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(start + 16, start + 28));
    decipher.setAAD(MAGIC);
    decipher.setAuthTag(bytes.subarray(start + 28, start + 44));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(start + 44)), decipher.final()]).toString('utf8'));
  } catch (_) {
    fail('incorrect password or damaged package; nothing imported');
  } finally {
    key.fill(0);
  }
}

// Literal shell assignments only. Conditional/dynamic assignments are inventoried,
// not evaluated. Raw bytes still travel in the authenticated package unchanged.
function assignments(text) {
  return parseAssignments(text);
}

// Literal single-line shell assignments only. Multiline assignments and
// escaped line continuations or escaped quotes are intentionally rejected
// (not matched) so dynamic/ambiguous constructs are inventoried, not evaluated.
function parseAssignments(text, starts) {
  const result = Object.create(null);
  const rx = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=(?:"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|([^\s;#]+))\s*(?:#.*)?$/gm;
  let m;
  while ((m = rx.exec(text))) {
    if (starts) starts[m[1]] = m.index + m[0].indexOf('=') + 1;
    result[m[1]] = {
      text: m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4],
      quote: m[3] !== undefined ? 'single' : m[2] !== undefined ? 'double' : 'bare',
      original: m[0],
    };
  }
  return result;
}

function expand(value, vars) {
  if (value === undefined) return null;
  if (value.quote === 'single') return value.text;
  let text = value.text;
  if (/[`]|\$\(/.test(text)) return null;
  text = text.replace(/\\([\s\S])/g, (_, char) => {
    if (char === '$') return '\x00DOLLAR\x00';
    if (['"', '\\', '`', '\n'].includes(char) || value.quote === 'bare') return char === '\n' ? '' : char;
    return '\\' + char;
  });
  let unresolved = false;
  const out = text.replace(/\$\{([A-Z][A-Z0-9_]*)(?::([-+])([^}]*))?\}|\$([A-Z][A-Z0-9_]*)|(\$)/g, (_, k, op, fallback, bare, unknown) => {
    if (unknown) { unresolved = true; return ''; }
    const key = k || bare;
    if (own(vars, key) && vars[key] !== '') return op === '+' ? fallback : vars[key];
    if (op === '-') return fallback;
    if (op === '+') return '';
    unresolved = true;
    return '';
  });
  return unresolved ? null : out.replace(/\x00DOLLAR\x00/g, '$');
}

// Compare state paths lexically: internal "/" repeats and "." are harmless,
// but never resolve files, collapse ".." or reinterpret a leading "//".
function pathSuffix(value, dir, allowDots) {
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  if (value === dir || value.startsWith(dir + '/')) return value.slice(dir.length);
  if (!allowDots) return null;
  const parts = dir.split('/').filter(Boolean);
  if (!parts.length) return value;
  let i = 0;
  for (const part of value.matchAll(/[^/]+/g)) {
    if (part[0] === '.') continue;
    if (part[0] !== parts[i++]) return null;
    if (i === parts.length) return value.slice(part.index + part[0].length);
  }
  return null;
}

function remapPaths(text, source, destination, explicitState = false) {
  const starts = Object.create(null);
  const parsed = parseAssignments(text, starts);
  const state = [source.state, destination.state];
  // A fixed nested directory masks moved ancestors. For exact aliases keep
  // the old preference for the first moving role, except for explicit state.
  const pairs = [
    [source.root, destination.root],
    [source.home, destination.home],
    state,
    [source.userState, destination.userState],
  ].sort((a, b) => b[0].length - a[0].length || Number(a[0] === a[1]) - Number(b[0] === b[1]));
  const shared = pairs.some((pair) => pair !== state && pair[0] === source.state);
  const otherPaths = explicitState && shared ? pairs.filter((pair) => pair !== state) : pairs;

  // Edit only the last parsed value per key, working backwards so that
  // earlier offsets stay valid. Identical text can appear in a comment.
  const keys = [...REBASABLE_KEYS].filter((key) => own(parsed, key));
  for (const key of keys.sort((a, b) => starts[b] - starts[a])) {
    const item = parsed[key];
    if (item.quote !== 'single' && /[$`\\]/.test(item.text)) continue;
    const stateKey = key === 'STATE_DIR' || key === 'LOG_DIR';
    const preferState = explicitState && stateKey && !item.text.split('/').includes('..');
    for (const [oldDir, mapped] of stateKey ? pairs : otherPaths) {
      const tail = pathSuffix(item.text, oldDir, preferState);
      if (tail === null) continue;
      const newDir = preferState && oldDir === source.state ? destination.state : mapped;
      if (newDir === oldDir) break;
      const start = starts[key];
      const end = start + item.text.length + (item.quote === 'bare' ? 0 : 2);
      const replacement = quote(newDir === '/' ? '/' + tail.replace(/^\/+/, '') : newDir + tail);
      text = text.slice(0, start) + replacement + text.slice(end);
      break;
    }
  }
  return text;
}

// Validate the manifest as data, not via RegExp's implicit coercion of
// arbitrary JSON values. Registry rows must be accompanied by their actual
// credential record, just as a successful export promises.
function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function validateCredentialRecords(items, field, rx, count) {
  if (!Array.isArray(items) || items.length > count) fail('invalid migration credential records');
  const identities = new Set();
  for (const item of items) {
    if (!record(item) || typeof item[field] !== 'string' || !rx.test(item[field]) ||
        identities.has(item[field]) || typeof item.value !== 'string' ||
        !item.value || item.value.length > 65536 || /[\x00]/.test(item.value)) {
      fail('invalid/duplicate credential record');
    }
    identities.add(item[field]);
  }
  return identities;
}
function validate(p) {
  if (!record(p) || p.format !== 1 || !record(p.source) || !Array.isArray(p.files) ||
      !Array.isArray(p.notes) || p.files.length > 1024) {
    fail('invalid migration manifest');
  }
  for (const k of ['root', 'home', 'state', 'userState']) {
    if (typeof p.source[k] !== 'string' || !path.isAbsolute(p.source[k])) fail('invalid source directories');
  }
  const seen = new Set(), required = new Set();
  let total = 0, decoded = 0;
  for (const f of p.files) {
    if (!record(f) || typeof f.area !== 'string' || typeof f.name !== 'string' || !isAllowedMigrationFile(f.area, f.name)) fail('invalid migration file path');
    const id = f.area + '/' + f.name;
    if (seen.has(id)) fail('duplicate migration file');
    seen.add(id);
    if (typeof f.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.data)) {
      fail('invalid file encoding');
    }
    total += f.data.length;
    if (total > Math.ceil(MAX / 3) * 4 + p.files.length * 4) fail('migration content is too large');
    const bytes = Buffer.from(f.data, 'base64');
    if (bytes.toString('base64') !== f.data) fail('invalid file encoding');
    decoded += bytes.length;
    if (decoded > MAX) fail('migration content is too large');
    if (f.area === 'registry') for (const item of parseRegistryTsv(bytes.toString(), 'invalid registry entry')) required.add(item.service);
    if (f.area === 'user') validateUserState(f.name,bytes);
  }
  normalizedUserState(p.files);
  const keys = validateCredentialRecords(p.keys, 'service', SERVICE, 4096);
  validateCredentialRecords(p.env, 'name', ENV, 1024);
  for (const service of required) if (!keys.has(service)) fail('invalid migration registry: missing packaged credential');
  if (p.notes.some((n) => typeof n !== 'string' || n.length > 4096)) fail('invalid handoff note');
}

module.exports = {
  ENV,
  MAGIC,
  MAX,
  NAME,
  REGISTRY_SURFACES,
  SERVICE,
  assignments,
  environmentShell,
  expand,
  fail,
  isAllowedMigrationFile,
  isUserStateFile,
  normalizedUserState,
  open,
  own,
  parseRegistryTsv,
  quote,
  remapPaths,
  seal,
  validate,
  validateCredentialRecords,
};
