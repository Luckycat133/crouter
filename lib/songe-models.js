'use strict';
const {safeId} = require('./catalog.js');

function modelId(item) {
  if (!item || !safeId(item.id)) return null;
  if (Object.hasOwn(item, 'root')) return safeId(item.root) ? item.root : null;
  return item.id;
}

function publicIdCounts(rows) {
  const counts=new Map();
  for(const item of rows)if(item&&safeId(item.id))counts.set(item.id,(counts.get(item.id)||0)+1);
  return counts;
}
function catalogRows(payload) {
  if(!Array.isArray(payload?.data)||payload.data.length>2048)return {rows:[],incomplete:true};
  const counts=publicIdCounts(payload.data);
  const rows=payload.data.filter(item=>modelId(item)&&counts.get(item.id)===1);
  return {rows,incomplete:rows.length!==payload.data.length};
}

function resolveModel(payload, requested, preferred = requested) {
  if (!safeId(requested) || !safeId(preferred) || !Array.isArray(payload?.data) || payload.data.length > 2048) {
    throw new Error('invalid Songe model metadata');
  }
  // A duplicate public ID is ambiguous even if one row has malformed root
  // metadata. Filtering invalid rows first could hide a conflicting learner.
  const counts=publicIdCounts(payload.data);
  if ([...counts.values()].some(count=>count>1)) throw new Error('ambiguous Songe public model identity');
  const rows = payload.data.filter(item => modelId(item));
  if (preferred !== requested) {
    const exact = rows.filter(item => item.id === preferred);
    if (exact.length === 1 && (!Object.hasOwn(exact[0], 'root') || exact[0].root === requested)) return preferred;
    throw new Error('configured Songe alias does not match the selected model');
  }
  const matched = rows.filter(item => item.root === requested);
  if (matched.length > 1) throw new Error('ambiguous Songe model binding');
  if (matched.length === 1) return matched[0].id;
  if (rows.some(item=>item.id===requested&&!Object.hasOwn(item,'root'))) return requested;
  throw new Error('selected model is not exposed by Songe');
}

function contextLimit(payload, requested, preferred, ceiling) {
  const selected = resolveModel(payload, requested, preferred);
  const value = payload.data.find(item => item.id === selected)?.context_length;
  if (!Number.isSafeInteger(value) || value <= 0 || value > 1_000_000_000) return undefined;
  const maximum = Number(ceiling);
  return Number.isSafeInteger(maximum) && maximum > 0 ? Math.min(value, maximum) : value;
}

if (require.main === module) {
  (async () => {
    if (!['resolve', 'context'].includes(process.argv[2])) throw new Error('unsupported Songe metadata operation');
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error('Songe metadata exceeds its limit');
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const value = process.argv[2] === 'resolve'
      ? resolveModel(payload, process.argv[3], process.argv[4])
      : contextLimit(payload, process.argv[3], process.argv[4], process.argv[5]);
    process.stdout.write(value === undefined ? '' : String(value));
  })().catch(error => { process.stderr.write('Songe: ' + error.message + '\n'); process.exitCode = 1; });
}
module.exports = {modelId, catalogRows, resolveModel, contextLimit};
