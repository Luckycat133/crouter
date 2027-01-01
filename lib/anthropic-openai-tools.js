'use strict';

// Shared JSON/SSE tool-batch validation. A batch is not executable until
// every call is associated, identity-checked and normalized as a JSON object.
const {randomUUID}=require('node:crypto');
const {DEFAULT_MAX_BODY_BYTES,createTextBuffer}=require('./proxy-common.js');
const {isObject,isIdentifier,hasRepresentableNumbers}=require('./local-message-protocol.js');

const MAX_BUFFERED_TOOL_CALLS=1024;
const MAX_BUFFERED_TOOL_BYTES=DEFAULT_MAX_BODY_BYTES;

function decodeToolInput(value) {
  return typeof value==='string'?JSON.parse(value||'{}'):value;
}

function normalizeToolArguments(value,truncated) {
  try {
    // Some compatible backends omit arguments for parameterless tools.
    if (value===undefined || typeof value==='string'&&!value.trim()) return {input:{},wire:''};
    const input=decodeToolInput(value);
    if (!isObject(input)||!hasRepresentableNumbers(input)) throw Error('not a representable object');
    return {input,wire:typeof value==='string'?value:JSON.stringify(input)};
  } catch (_) {
    if (truncated) return {input:{},wire:''};
    throw Error('Invalid tool arguments: expected a complete JSON object');
  }
}

function parseInput(value) {
  try {
    const input=decodeToolInput(value);
    return input&&typeof input==='object'?input:{};
  } catch (_) { return {}; }
}

function validateFragment(item) {
  if (!isObject(item) || item.type!=null&&item.type!=='function' ||
      item.function!=null&&!isObject(item.function) ||
      item.id!=null&&item.id!==''&&!isIdentifier(item.id) ||
      item.function?.name!=null&&typeof item.function.name!=='string' ||
      item.index!=null&&(!Number.isSafeInteger(item.index)||item.index<0)) {
    throw Error('Invalid tool delta or completion identity');
  }
  const args=item.function?.arguments;
  if (!hasRepresentableNumbers(args)) throw Error('Invalid tool arguments: unrepresentable number');
  const wire=args===undefined?'':typeof args==='string'?args:JSON.stringify(args);
  return {index:item.index??null,id:item.id||'',name:item.function?.name||'',wire};
}

function bytes(fragment) {
  return Buffer.byteLength(fragment.id)+Buffer.byteLength(fragment.name)+Buffer.byteLength(fragment.wire);
}

function finalizeCalls(entries,finishReason) {
  const ids=new Set();
  // Validate explicit identities before synthesizing missing provider IDs.
  // A complete batch with duplicates is ambiguous even if its JSON is valid.
  for (const call of entries) {
    if (call.id) {
      if (!isIdentifier(call.id)||ids.has(call.id)) throw Error('Duplicate or invalid tool call identity');
      ids.add(call.id);
    }
  }
  const truncated=finishReason==='length';
  return entries.flatMap(call=>{
    if (!isIdentifier(call.name)) {
      // A token limit may interrupt generation before the name exists. Such
      // an unfinished identity is not an executable tool_use block.
      if (truncated) return [];
      throw Error('Invalid or missing tool name');
    }
    const normalized=normalizeToolArguments(call.wire,truncated);
    let id=call.id;
    if (!id) {
      // Compatible engines may omit IDs. Use a fresh identity, never a block
      // index that collides with a previous response in the same history.
      do { id='call_'+randomUUID(); } while (ids.has(id));
      ids.add(id);
    }
    return [{id,name:call.name,...normalized}];
  });
}

// Keep older clients that omitted the tools field compatible, but never
// disregard an explicitly declared tool set or selection constraint when an
// upstream server fails to honor the request. Validate before any emission.
function responseToolPolicy(request) {
  const choice=request.tool_choice;
  if (!Object.hasOwn(request,'tools')&&choice==null) return null;
  const allowed=Object.hasOwn(request,'tools')
    ? new Set((request.tools??[]).map(tool=>tool.name)) : null;
  return {
    allowed,
    none:choice?.type==='none',
    required:['any','tool'].includes(choice?.type),
    exact:choice?.type==='tool'?choice.name:null,
    single:choice?.disable_parallel_tool_use===true,
  };
}
function validateToolPolicy(calls,finishReason,policy) {
  if (!policy) return;
  if (policy.none&&calls.length || policy.single&&calls.length>1 ||
      policy.required&&!calls.length&&finishReason!=='length' ||
      calls.some(call=>policy.allowed&&!policy.allowed.has(call.name)||policy.exact&&policy.exact!==call.name)) {
    throw Error('Completion violates the requested tool policy');
  }
}

function completedToolCalls(items,finishReason) {
  if (items==null) return [];
  if (!Array.isArray(items)) throw Error('Invalid tool call batch');
  if (items.length>MAX_BUFFERED_TOOL_CALLS) throw Error('MLX buffered tool-call count exceeds limit');
  let total=0;
  const explicitIndexes=new Set();
  const entries=items.map(item=>{
    const call=validateFragment(item);
    if (call.index!==null) {
      if (explicitIndexes.has(call.index)) throw Error('Duplicate tool call index');
      explicitIndexes.add(call.index);
    }
    total+=bytes(call);
    if (total>MAX_BUFFERED_TOOL_BYTES) throw Error('MLX buffered tool arguments exceed byte limit');
    return call;
  });
  return finalizeCalls(entries,finishReason);
}

function createPendingToolBatch() {
  const calls=new Map(),byId=new Map();
  let retainedBytes=0;

  function chooseIndex(fragment) {
    if (fragment.index!==null) return fragment.index;
    if (fragment.id&&byId.has(fragment.id)) return byId.get(fragment.id);
    if (calls.size===1) {
      const [onlyIndex,only]=calls.entries().next().value;
      // The single unindexed continuation is unambiguous if its name/ID
      // isn't introducing a different invocation.
      if (!fragment.id||!only.id) return onlyIndex;
    }
    if (calls.size>1&&(!fragment.id||[...calls.values()].some(call=>!call.id))) {
      throw Error('Ambiguous unindexed tool continuation');
    }
    if (calls.size>=MAX_BUFFERED_TOOL_CALLS) throw Error('MLX buffered tool-call count exceeds limit');
    // A new unindexed ID after already identified calls is a new call in
    // arrival order, not an invitation to reuse an earlier sparse index.
    const next=calls.size?Math.max(...calls.keys())+1:0;
    if (!Number.isSafeInteger(next)) throw Error('Implicit tool index cannot be determined');
    return next;
  }

  function consume(items) {
    if (items==null) return;
    if (!Array.isArray(items)) throw Error('Invalid tool deltas');
    const packetIndexes=new Set();
    for (const item of items) {
      const fragment=validateFragment(item);
      const index=chooseIndex(fragment);
      if (packetIndexes.has(index)) throw Error('Ambiguous multiple tool deltas for one index');
      packetIndexes.add(index);
      let call=calls.get(index);
      if (!call) {
        if (calls.size>=MAX_BUFFERED_TOOL_CALLS) throw Error('MLX buffered tool-call count exceeds limit');
        call={id:'',name:createTextBuffer(),arguments:createTextBuffer()};
      }
      if (fragment.id) {
        if (call.id&&call.id!==fragment.id || byId.has(fragment.id)&&byId.get(fragment.id)!==index) {
          throw Error('Tool call identity changed or belongs to another index');
        }
      }
      const newId=fragment.id||call.id;
      retainedBytes+=bytes({...fragment,id:newId})-Buffer.byteLength(call.id);
      if (retainedBytes>MAX_BUFFERED_TOOL_BYTES) throw Error('MLX buffered tool arguments exceed byte limit');
      call.id=newId;
      if (newId) byId.set(newId,index);
      call.name.append(fragment.name);
      call.arguments.append(fragment.wire);
      calls.set(index,call);
    }
  }
  function clear() {
    for (const call of calls.values()) {call.name.clear();call.arguments.clear();}
    calls.clear();byId.clear();retainedBytes=0;
  }
  function finish(finishReason) {
    try {
      return finalizeCalls([...calls.entries()].sort(([a],[b])=>a-b).map(([,call])=>({
        id:call.id,name:call.name.take(),wire:call.arguments.take(),
      })),finishReason);
    } finally { clear(); }
  }
  return {consume,finish,clear};
}

module.exports={completedToolCalls,createPendingToolBatch,parseInput,responseToolPolicy,validateToolPolicy};
