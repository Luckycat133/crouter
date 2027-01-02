'use strict';

// OpenAI Chat Completions -> Anthropic Messages response and SSE stream
// translation for the local MLX / OpenAI-compatible adapters.

const {randomUUID}=require('node:crypto');
const {
  formatEmbeddedUpstreamError,
  writeAnthropicError,
  writeSseEvent,
}=require('./proxy-common.js');
const {isObject,isIdentifier}=require('./local-message-protocol.js');
const {completedToolCalls,createPendingToolBatch,parseInput,validateToolPolicy}=require('./anthropic-openai-tools.js');

function finishReasonOf(value) {
  if (value==null) return null;
  if (!['stop','length','tool_calls'].includes(value)) throw Error('Unsupported completion finish reason');
  return value;
}

function stopReason(finishReason,hasTools) {
  if (finishReason==='length') return 'max_tokens';
  if (finishReason==='tool_calls'&&!hasTools) throw Error('Tool completion has no valid tool call');
  if (hasTools) return 'tool_use';
  return 'end_turn';
}

const MAX_TOKENS = Number.MAX_SAFE_INTEGER;
const INPUT = 'prompt_tokens', OUTPUT = 'completion_tokens', TOTAL = 'total_tokens';

function parseUsage(update) {
  if (!isObject(update)) throw Error('Invalid completion usage');
  const values = {};
  function take(key,value) {
    if (value==null) return;
    if (!Number.isSafeInteger(value)||value<0) throw Error('Invalid completion token count');
    values[key]=value===0?0:value;
  }
  function details(value,label) {
    if(value!=null&&!isObject(value)) throw Error('Invalid '+label+' token details');
    return value;
  }
  take(INPUT,update.prompt_tokens);
  take(OUTPUT,update.completion_tokens);
  take(TOTAL,update.total_tokens);
  take('cached_tokens',details(update.prompt_tokens_details,'prompt')?.cached_tokens);
  take('reasoning_tokens',details(update.completion_tokens_details,'completion')?.reasoning_tokens);
  return values;
}

function coherentTotal(usage) {
  const prompt=usage[INPUT],completion=usage[OUTPUT],total=usage[TOTAL];
  return prompt!==undefined&&completion!==undefined&&total!==undefined&&
    prompt<=total&&completion===total-prompt;
}

function inferComplement(usage,known) {
  const remaining=usage[TOTAL]-usage[known];
  // A later partial packet can repair this contradiction before terminal
  // publication. Never retain an older companion as though it still came
  // from this new total snapshot.
  usage[known===INPUT?OUTPUT:INPUT]=remaining>=0?remaining:undefined;
}

function mergeUsage(previous,update) {
  if (update==null) return previous;
  const incoming=parseUsage(update),next={...previous,...incoming};
  const has=key=>Object.hasOwn(incoming,key);
  const explicitInput=has(INPUT),explicitOutput=has(OUTPUT);
  const changed=[INPUT,OUTPUT].some(key=>has(key)&&previous[key]!==undefined&&incoming[key]!==previous[key]);
  if(has(TOTAL)){
    // A total co-reported with exactly one side establishes the other side
    // at this snapshot too, even if an earlier packet reported a different
    // cumulative completion count.
    if(explicitInput!==explicitOutput)inferComplement(next,explicitInput?INPUT:OUTPUT);
    next.detachedTotal=!explicitInput&&!explicitOutput&&!coherentTotal(next);
  }else if(previous.detachedTotal&&(explicitInput||explicitOutput)){
    // A separate total can be reconciled with later partial side counters.
    // When both sides were already known, don't use a detached aggregate to
    // silently rewrite the other measured side. A newer changed component
    // makes an older, still-disagreeing aggregate stale.
    if(coherentTotal(next))next.detachedTotal=false;
    else if(changed&&previous[INPUT]!==undefined&&previous[OUTPUT]!==undefined&&
      next[INPUT]!==undefined&&next[OUTPUT]!==undefined){
      delete next[TOTAL];delete next.detachedTotal;
    }
  }else if(coherentTotal(previous)&&changed){
    // A later component update advanced/corrected an already accounted-for
    // snapshot. A total from that earlier snapshot is stale; retain its
    // other known component, but don't compare the obsolete aggregate.
    delete next[TOTAL];
    delete next.detachedTotal;
  }
  if(next[TOTAL]!==undefined){
    if((next[INPUT]===undefined)!==(next[OUTPUT]===undefined)){
      inferComplement(next,next[INPUT]!==undefined?INPUT:OUTPUT);
      if(coherentTotal(next))next.detachedTotal=false;
    }
  }
  return next;
}

function usagePayload(usage) {
  const cached=usage.cached_tokens??0,reasoning=usage.reasoning_tokens??0;
  const prompt=usage[INPUT],completion=usage[OUTPUT],total=usage[TOTAL];
  if(prompt!==undefined&&cached>prompt) throw Error('Invalid cached token count');
  if(completion!==undefined&&reasoning>completion) throw Error('Invalid reasoning token count');
  // Cached tokens and reasoning tokens are subsets of opposite sides, not
  // extra charges. Even when their parent totals are absent they establish
  // an observed minimum; never overflow or certify an impossible aggregate.
  const promptFloor=prompt??cached,completionFloor=completion??reasoning;
  if(promptFloor>MAX_TOKENS-completionFloor) throw Error('Invalid completion total token count');
  if(total!==undefined&&(promptFloor>total-completionFloor||
    (prompt!==undefined&&completion!==undefined&&!coherentTotal(usage)))){
    throw Error('Inconsistent completion total token count');
  }
  return {
    input_tokens:prompt===undefined?0:prompt-cached,
    output_tokens:completion??0,
    cache_read_input_tokens:cached,
    cache_creation_input_tokens:0,
  };
}

function anthropicUsage(usage) {
  return usagePayload(mergeUsage({},usage));
}

function singleChoice(choices,allowEmpty=false) {
  if (!Array.isArray(choices)||choices.length>1||(!allowEmpty&&!choices.length)) {
    throw Error('Invalid completion choices: expected one choice');
  }
  if (!choices.length) return null;
  const choice=choices[0];
  if (!isObject(choice)||choice.index!=null&&choice.index!==0) throw Error('Invalid completion choice identity');
  return choice;
}

function assistantContent(message) {
  if (!isObject(message)||message.role!=null&&message.role!=='assistant'||
      message.function_call!=null||message.audio!=null) {
    throw Error('Invalid or unsupported completion message');
  }
  for (const field of ['reasoning','reasoning_content','content','refusal']) {
    if (message[field]!=null&&typeof message[field]!=='string') throw Error('Non-text completion content');
  }
  if (message.content&&message.refusal) throw Error('Conflicting completion content and refusal');
  return {
    reasoning:message.reasoning||message.reasoning_content||'',
    text:message.content||message.refusal||'',
    tools:message.tool_calls,
  };
}

function toAnthropic(response,modelName='qwen3.8-27b',{toolPolicy}={}) {
  if (!isObject(response)||response.id!=null&&response.id!==''&&!isIdentifier(response.id)) {
    throw Error('Invalid completion envelope');
  }
  const choice=singleChoice(response.choices);
  const message=assistantContent(choice.message);
  const finishReason=finishReasonOf(choice.finish_reason);
  const calls=completedToolCalls(message.tools,finishReason);
  if (!finishReason&&!message.text&&!message.reasoning&&!calls.length&&choice.message.content!=='') {
    throw Error('Missing completion generation');
  }
  validateToolPolicy(calls,finishReason,toolPolicy);
  const reason=stopReason(finishReason,calls.length>0);
  const usage=anthropicUsage(response.usage);
  const content=[];
  if (message.reasoning) content.push({type:'thinking',thinking:message.reasoning,signature:'local-mlx'});
  if (message.text) content.push({type:'text',text:message.text});
  for (const call of calls) content.push({type:'tool_use',id:call.id,name:call.name,input:call.input});
  return {
    id:response.id||'msg_'+randomUUID(),
    type:'message',role:'assistant',model:modelName,content,
    stop_reason:reason,stop_sequence:null,usage,
  };
}

function anthropicStream(response,id,modelName='qwen3.8-27b',{onTerminal=()=>{},toolPolicy}={}) {
  let blockIndex=-1,openBlock=null,finishReason=null,usage={},done=false,hasGeneration=false;
  const tools=createPendingToolBatch();

  writeSseEvent(response,'message_start',{
    type:'message_start',message:{
      id,type:'message',role:'assistant',model:modelName,content:[],
      stop_reason:null,stop_sequence:null,usage:{input_tokens:0,output_tokens:0},
    },
  });
  function closeBlock() {
    if (openBlock==='thinking') {
      writeSseEvent(response,'content_block_delta',{
        type:'content_block_delta',index:blockIndex,delta:{type:'signature_delta',signature:'local-mlx'},
      });
    }
    if (openBlock!==null) {
      writeSseEvent(response,'content_block_stop',{type:'content_block_stop',index:blockIndex});
      openBlock=null;
    }
  }
  function ensureBlock(type) {
    if (openBlock===type) return;
    closeBlock();blockIndex+=1;openBlock=type;
    writeSseEvent(response,'content_block_start',{
      type:'content_block_start',index:blockIndex,
      content_block:type==='thinking'?{type:'thinking',thinking:'',signature:''}:{type:'text',text:''},
    });
  }

  function terminate() {done=true;onTerminal();}
  function fail(message,status=502,type) {
    if (done) return;
    terminate();tools.clear();closeBlock();
    writeAnthropicError(response,{status,type,message,streaming:true});
  }

  function consume(packet) {
    if (done) return;
    if (!isObject(packet)) {fail('Invalid MLX stream packet: expected an object');return;}
    const embeddedError=formatEmbeddedUpstreamError('MLX',packet);
    if (embeddedError) {fail(embeddedError.message,embeddedError.status,embeddedError.type);return;}
    try {
      usage=mergeUsage(usage,packet.usage);
      // Some compatible backends send a final standalone usage packet.
      if (packet.choices===undefined&&packet.usage!=null) return;
      const choice=singleChoice(packet.choices,true);
      if (!choice) return;
      const nextFinish=finishReasonOf(choice.finish_reason);
      const {reasoning,text,tools:fragments}=assistantContent(choice.delta??{});
      if (fragments!=null&&!Array.isArray(fragments)) throw Error('Invalid tool deltas');
      const generated=Boolean(reasoning||text||fragments?.length);
      if (finishReason!==null) {
        // A real finish reason seals generation. Usage-only/empty trailers
        // are legal, but cannot introduce or rewrite executable tool calls.
        if (generated||nextFinish&&nextFinish!==finishReason) throw Error('Completion data after finish reason');
        return;
      }
      tools.consume(fragments);
      if (generated||nextFinish) hasGeneration=true;
      if (nextFinish) finishReason=nextFinish;
      if (reasoning) {
        ensureBlock('thinking');
        writeSseEvent(response,'content_block_delta',{
          type:'content_block_delta',index:blockIndex,delta:{type:'thinking_delta',thinking:reasoning},
        });
      }
      if (text) {
        ensureBlock('text');
        writeSseEvent(response,'content_block_delta',{
          type:'content_block_delta',index:blockIndex,delta:{type:'text_delta',text},
        });
      }
    } catch (error) {
      fail('Invalid MLX stream packet: '+error.message);
    }
  }

  function finish() {
    if (done) return;
    if (!hasGeneration) {fail('MLX stream ended before generation completed');return;}
    let calls,reason,finalUsage;
    try {
      // No tool block from an invalid pending batch is emitted. Terminal
      // reason and usage must likewise validate before its first tool.
      calls=tools.finish(finishReason);
      validateToolPolicy(calls,finishReason,toolPolicy);
      reason=stopReason(finishReason,calls.length>0);
      finalUsage=usagePayload(usage);
    } catch (error) {fail(error.message);return;}
    terminate();closeBlock();
    for (const {id,name,wire} of calls) {
      blockIndex+=1;
      writeSseEvent(response,'content_block_start',{
        type:'content_block_start',index:blockIndex,content_block:{type:'tool_use',id,name,input:{}},
      });
      if (wire) writeSseEvent(response,'content_block_delta',{
        type:'content_block_delta',index:blockIndex,delta:{type:'input_json_delta',partial_json:wire},
      });
      writeSseEvent(response,'content_block_stop',{type:'content_block_stop',index:blockIndex});
    }
    writeSseEvent(response,'message_delta',{
      type:'message_delta',delta:{stop_reason:reason,stop_sequence:null},usage:finalUsage,
    });
    writeSseEvent(response,'message_stop',{type:'message_stop'});
    if (!response.destroyed&&!response.writableEnded) response.end();
  }

  // A complete HTTP body can still be truncated generation. Without the
  // sentinel, only a validated finish_reason permits success.
  function finishAtEof() {
    if (finishReason!==null) finish();
    else fail('MLX stream ended before generation completed',502);
  }
  return {consume,fail,finish,finishAtEof,isDone:()=>done};
}

module.exports={anthropicStream,anthropicUsage,parseInput,stopReason,toAnthropic};
