'use strict';
// Actual JSON and SSE completion translators driven by in-memory usage
// snapshots only. No transport, service, caller, tool or physical device.
const test=require('node:test'),assert=require('node:assert/strict');
const {anthropicUsage,toAnthropic,anthropicStream}=require('../lib/anthropic-openai-codec.js');
const MAX=Number.MAX_SAFE_INTEGER;
const expected=(input,output,cached=0)=>({input_tokens:input,output_tokens:output,
  cache_read_input_tokens:cached,cache_creation_input_tokens:0});
const fields=(prompt,completion,total,cache,reasoning)=>({
  ...(prompt===undefined?{}:{prompt_tokens:prompt}),
  ...(completion===undefined?{}:{completion_tokens:completion}),
  ...(total===undefined?{}:{total_tokens:total}),
  ...(cache===undefined?{}:{prompt_tokens_details:{cached_tokens:cache}}),
  ...(reasoning===undefined?{}:{completion_tokens_details:{reasoning_tokens:reasoning}}),
});
function json(usage){
  return toAnthropic({id:'fixture-completion',choices:[{message:{content:'answer'},finish_reason:'stop'}],usage},'fixture-model');
}
function capture(){
  const response={headersSent:false,writableEnded:false,destroyed:false,writes:[],
    write(data){this.headersSent=true;this.writes.push(String(data));return true;},
    writeHead(){this.headersSent=true;},
    end(data){if(data!==undefined)this.writes.push(String(data));this.writableEnded=true;}};
  return response;
}
function stream(before=[],after=[],eof=false){
  const response=capture();
  let terminal=0;
  const output=anthropicStream(response,'fixture-message','fixture-model',{onTerminal(){terminal++;}});
  for(const usage of before)output.consume({choices:[],usage});
  output.consume({choices:[{delta:{content:'answer'},finish_reason:'stop'}]});
  for(const usage of after)output.consume(usage==null?{choices:[],usage}:{usage});
  if(eof)output.finishAtEof();else output.finish();
  assert.equal(terminal,1);assert.equal(output.isDone(),true);assert.equal(response.writableEnded,true);
  return response.writes.join('').split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6)));
}
function streamResult(before,after,eof=false){
  const packets=stream(before,after,eof);
  assert.equal(packets.at(-1)?.type,'message_stop');
  assert.equal(packets.filter(e=>e.type==='message_delta').length,1);
  assert.equal(packets.find(e=>e.type==='message_start').message.model,'fixture-model');
  assert.deepEqual(packets.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text),['answer']);
  return packets.find(e=>e.type==='message_delta').usage;
}
function usageError(before,after){
  const packets=stream(before,after);
  assert.equal(packets.at(-1)?.type,'error');
  assert.match(packets.at(-1).error.message,/token|usage/i);
  assert.equal(packets.some(p=>['message_delta','message_stop'].includes(p.type)),false);
}
test('explicit complete prompt/output/total/cache and reasoning counters preserve exact totals',()=>{
  const usage=fields(100,40,140,25,15);
  assert.deepEqual(anthropicUsage(usage),expected(75,40,25));
  assert.deepEqual(json(usage).usage,expected(75,40,25));
});
test('total plus known prompt reconstructs missing output including hidden reasoning tokens',()=>{
  assert.deepEqual(json(fields(100,undefined,140,25,15)).usage,expected(75,40,25));
});
test('total plus known completion reconstructs the complete input before subtracting cached tokens',()=>{
  assert.deepEqual(json(fields(undefined,40,140,25,15)).usage,expected(75,40,25));
});
test('explicit zero prompt is a real measurement, not a missing side',()=>{
  assert.deepEqual(json(fields(0,undefined,9)).usage,expected(0,9));
});
test('explicit zero completion is a real measurement, not a missing side',()=>{
  assert.deepEqual(json(fields(undefined,0,23,7)).usage,expected(16,0,7));
});
test('total alone does not manufacture a prompt/completion split',()=>{
  assert.deepEqual(anthropicUsage({total_tokens:140}),expected(0,0));
});
test('absent instrumentation retains the established numeric compatibility fallback',()=>{
  for(const value of [undefined,null,{}]){
    assert.deepEqual(json(value).usage,expected(0,0));
    assert.deepEqual(streamResult([],[value]),expected(0,0));
  }
});
test('a cache-read subset alone remains the reported subset, not an invented uncached total',()=>{
  assert.deepEqual(anthropicUsage(fields(undefined,3,undefined,7)),expected(0,3,7));
});
test('reasoning detail alone is not invented into a complete output count',()=>{
  assert.deepEqual(anthropicUsage(fields(4,undefined,undefined,undefined,7)),expected(4,0));
});
test('a disagreeing explicit total cannot silently certify inconsistent usage',()=>{
  for(const usage of [fields(10,3,12),fields(10,3,14),fields(0,0,1)]){
    assert.throws(()=>anthropicUsage(usage),/token|usage/i);
  }
});
test('a total smaller than the explicitly known prompt or completion is impossible',()=>{
  assert.throws(()=>json(fields(10,undefined,9)),/token|usage/i);
  assert.throws(()=>json(fields(undefined,10,9)),/token|usage/i);
});
test('cached subset cannot exceed input inferred from the same total',()=>{
  assert.throws(()=>json(fields(undefined,80,100,21)),/token|usage/i);
});
test('reported reasoning is a subset of known completion, not an additional charge',()=>{
  assert.throws(()=>json(fields(100,5,105,0,6)),/token|usage/i);
});
test('reasoning subset cannot exceed a completion inferred from total and prompt',()=>{
  assert.throws(()=>json(fields(100,undefined,104,0,5)),/token|usage/i);
});
test('disjoint known subsets cannot exceed an otherwise unsplit total',()=>{
  assert.throws(()=>json(fields(undefined,undefined,10,8,3)),/token|usage/i);
});
test('all measured token counters require nonnegative safe integer values',()=>{
  for(const value of ['12',true,-1,0.5,Infinity,NaN,MAX+1,[],{}]){
    assert.throws(()=>json({total_tokens:value}),/token|usage/i);
    assert.throws(()=>json({completion_tokens_details:{reasoning_tokens:value}}),/token|usage/i);
  }
});
test('a declared reasoning-details object must have the same shape discipline as prompt details',()=>{
  for(const value of [true,42,'unknown',[]]){
    assert.throws(()=>json({completion_tokens_details:value}),/token|usage/i);
  }
});
test('the sum of individually safe input and output counts must itself remain safe',()=>{
  assert.throws(()=>json(fields(MAX,1)),/token|usage/i);
  assert.throws(()=>json(fields(MAX-1,3)),/token|usage/i);
});
test('ordinary exact maximum-safe total is preserved without rounding',()=>{
  assert.deepEqual(json(fields(MAX-3,3,MAX,4)).usage,expected(MAX-7,3,4));
});
test('a maximum-safe total with one explicit side is reconstructed without a floating tie',()=>{
  assert.deepEqual(json(fields(undefined,3,MAX,4)).usage,expected(MAX-7,3,4));
});
test('existing partial stream usage preserves prompt and cache across a later output packet',()=>{
  assert.deepEqual(streamResult([fields(12,undefined,undefined,4)],[fields(undefined,3)]),expected(8,3,4));
});
test('an early total-only stream snapshot can be joined to a later prompt counter',()=>{
  assert.deepEqual(streamResult([fields(undefined,undefined,15)],[fields(12,undefined,undefined,4)]),expected(8,3,4));
});
test('an early total-only stream snapshot can join a later completion and cache counter',()=>{
  assert.deepEqual(streamResult([fields(undefined,undefined,15)],[fields(undefined,3,undefined,4)]),expected(8,3,4));
});
test('an inferred prompt remains the known prompt when output advances after its total is stale',()=>{
  assert.deepEqual(streamResult([fields(undefined,1,13,4)],[fields(undefined,3)]),expected(8,3,4));
});
test('a previously inferred output remains the last known output through a prompt correction',()=>{
  assert.deepEqual(streamResult([fields(12,undefined,15)],[fields(13)]),expected(13,3));
});
test('a coherent earlier explicit total becomes stale when a later output-only update advances generation',()=>{
  assert.deepEqual(streamResult([fields(12,1,13,4)],[fields(undefined,3)]),expected(8,3,4));
});
test('a fresher total co-reported with prompt updates a previously observed completion',()=>{
  assert.deepEqual(streamResult([fields(12,1,13,4)],[fields(12,undefined,15)]),expected(8,3,4));
});
test('a fresher total co-reported with completion updates a previously observed prompt',()=>{
  assert.deepEqual(streamResult([fields(10,1,11)],[fields(undefined,3,15,4)]),expected(8,3,4));
});
test('a detached total followed by its matching cumulative completion reconciles without summing snapshots',()=>{
  assert.deepEqual(streamResult([fields(12,1,13)],[fields(undefined,undefined,15),fields(undefined,3)]),expected(12,3));
});
test('an unresolved latest total cannot silently choose which known side changed',()=>{
  usageError([fields(12,1,13)],[fields(undefined,undefined,15)]);
});
test('a temporarily inconsistent partial stream can later reconcile the counters before terminal output',()=>{
  assert.deepEqual(streamResult([fields(12,1,99)],[fields(undefined,3,15)]),expected(12,3));
});
test('reasoning and cached subdivisions may precede their parent measurements in partial reports',()=>{
  assert.deepEqual(streamResult([fields(undefined,undefined,undefined,5,7)],
    [fields(12,undefined,20)]),expected(7,8,5));
});
test('null usage fields and detail snapshots leave previous real measurements untouched',()=>{
  assert.deepEqual(streamResult([fields(12,1,13,4,0)],[null,{prompt_tokens:null,completion_tokens:null,
    total_tokens:null,prompt_tokens_details:null,completion_tokens_details:{reasoning_tokens:null}},fields(undefined,3,15)]),
  expected(8,3,4));
});
test('an incompatible terminal cache subset cannot be hidden by missing prompt instrumentation',()=>{
  usageError([fields(undefined,undefined,undefined,20)],[fields(undefined,3,12)]);
});
test('an incompatible terminal reasoning subset cannot be hidden by missing completion instrumentation',()=>{
  usageError([fields(undefined,undefined,undefined,undefined,10)],[fields(12,undefined,15)]);
});
test('a total-before-details sequence that contains both categories agrees with nonstream JSON',()=>{
  const value=fields(12,8,20,5,4);
  assert.deepEqual(streamResult([fields(undefined,undefined,20)],[fields(12),fields(undefined,8,undefined,5,4)],true),
    json(value).usage);
});
test('usage arithmetic never modifies the upstream response object or nested metrics',()=>{
  const value=fields(12,undefined,20,5,4);
  const before=JSON.stringify(value);json(value);streamResult([],[value]);
  assert.equal(JSON.stringify(value),before);
});
test('a later coherent report can repair an initially impossible partial total',()=>{
  assert.deepEqual(streamResult([fields(12,undefined,5)],[fields(12,8,20,5,4)]),expected(7,8,5));
});

test('a detached newer total and a repeated known side cannot guess which existing counter changed',()=>{
  usageError([fields(12,1,13,4)],[fields(undefined,undefined,15),fields(12)]);
});
test('a later cumulative output supersedes an older detached total instead of rewriting known prompt usage',()=>{
  assert.deepEqual(streamResult([fields(12,1,13,4)],[fields(undefined,undefined,15),fields(undefined,5)]),expected(8,5,4));
});
test('two explicit newer components supersede an earlier detached aggregate',()=>{
  assert.deepEqual(streamResult([fields(12,1,13,4)],[fields(undefined,undefined,15),fields(12,5)]),expected(8,5,4));
});
test('later complementary partial totals can repair a previously unavailable split',()=>{
  assert.deepEqual(streamResult([fields(undefined,undefined,15)],[fields(undefined,3,undefined,4),fields(undefined,4,16)]),expected(8,4,4));
});
test('unmeasured sides still cannot combine known disjoint subsets into an unsafe aggregate',()=>{
  assert.throws(()=>json(fields(undefined,MAX,undefined,1)),/token|usage/i);
  assert.throws(()=>json(fields(MAX,undefined,undefined,0,1)),/token|usage/i);
});

test('negative IEEE zero is normalized to the same integer zero in every public usage field',()=>{
  assert.deepEqual(anthropicUsage(fields(-0,-0,-0,-0,-0)),expected(0,0));
});

test('200 exact arithmetic fixtures conserve prompt/output/cache counts in JSON and fragmented SSE',()=>{
  let seed=0x35;
  const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  for(let i=0;i<200;i++){
    // Both ordinary counts and values near binary64's exact integer limit.
    const prompt=i%20===0?MAX-100000:random(1000000);
    const completion=random(100000),cached=random(Math.min(prompt,1000000)+1),reasoning=random(completion+1);
    const total=prompt+completion,desired=expected(prompt-cached,completion,cached);
    assert.deepEqual(json(fields(prompt,undefined,total,cached,reasoning)).usage,desired);
    assert.deepEqual(json(fields(undefined,completion,total,cached,reasoning)).usage,desired);
    assert.deepEqual(streamResult([fields(undefined,undefined,total)],
      [fields(undefined,completion,undefined,cached,reasoning)]),desired);
    assert.deepEqual(streamResult([fields(prompt,0,prompt,cached,0)],
      [fields(undefined,completion,undefined,undefined,reasoning)]),desired);
  }
});
