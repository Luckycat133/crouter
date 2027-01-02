'use strict';
// Pure deployment/configuration and request projection only. No adapter
// listener, model, inference service, device or tool is run.
const test=require('node:test'),assert=require('node:assert/strict');
const {resolveMlxConfig,toOpenAI}=require('../lib/anthropic-openai-codec.js');
const base={model:'fixture',messages:[{role:'user',content:'fixture'}]};
const BONSAI='ternary-bonsai-2.5-27b';
const INKLING='inkling-2-mini-unbound-v3';
function config(env={},argv=[]){return resolveMlxConfig(argv,{MLX_MODEL:'fixture',...env});}
function request(fields={},cfg=config()){return toOpenAI({...base,...fields},cfg);}
function keys(out){return Object.keys(out).sort();}
const minimal=['messages','model','stream'];
const fields=['temperature','top_p','top_k','min_p','repetition_penalty','presence_penalty','frequency_penalty'];
const overrides={MLX_TEMPERATURE:'0.4',MLX_TOP_P:'0.8',MLX_TOP_K:'7',MLX_MIN_P:'0.1',
  MLX_REPETITION_PENALTY:'1.1',MLX_PRESENCE_PENALTY:'-0.5',MLX_FREQUENCY_PENALTY:'0.25',MLX_MAX_OUTPUT_TOKENS:'4096'};

test('legacy stable default is temperature 0.7 and 65536 output without inventing other sampler values',()=>{
  const out=request();
  assert.equal(out.temperature,.7);assert.equal(out.max_tokens,65536);
  assert.deepEqual(out.chat_template_kwargs,{enable_thinking:true});
  for(const key of fields.slice(1))assert.equal(Object.hasOwn(out,key),false);
});
test('legacy valid deployment overrides win over matching explicit request values',()=>{
  const out=request({temperature:0,top_p:.3,top_k:2,max_tokens:8},config(overrides));
  assert.deepEqual(fields.map(k=>out[k]),[.4,.8,7,.1,1.1,-.5,.25]);
  assert.equal(out.max_tokens,4096);
});
test('explicit CLI sampling flags retain precedence over valid environment values',()=>{
  const out=request({},config(overrides,['node','proxy','--temperature','0','--top-p','0.2',
    '--presence-penalty','-0.25','--repetition-penalty','1.2','--frequency-penalty','0']));
  assert.equal(out.temperature,0);assert.equal(out.top_p,.2);
  assert.equal(out.presence_penalty,-.25);assert.equal(out.repetition_penalty,1.2);
  assert.equal(out.frequency_penalty,0);
});
test('an active malformed CLI sampling value must not be truncated into a different tuning value',()=>{
  assert.throws(()=>config({},['node','proxy','--temperature','0.5junk']),/temperature/i);
  assert.throws(()=>config({},['--top-p','0.5x']),/top.p/i);
});
test('an active CLI sampler flag without a value does not silently use another source',()=>{
  assert.throws(()=>config(overrides,['node','proxy','--temperature']),/temperature/i);
  assert.throws(()=>config(overrides,['--top-p','--temperature','0.2']),/top.p/i);
});
test('undefined optional configuration remains absent, without interpreting typed containers as numeric values',()=>{
  for(const raw of ['', ' ', true,[],{},'0x10','NaN','Infinity','1e999','0.3suffix']){
    assert.throws(()=>config({MLX_TEMPERATURE:raw}),/temperature/i,String(raw));
    assert.throws(()=>config({MLX_TOP_K:raw}),/top.k/i,String(raw));
  }
});
test('finite nonnegative temperature values accept decimal and scientific spellings without truncation',()=>{
  for(const [raw,number] of [[' +.7 ',.7],['7e-1',.7],['0',0],['99',99],['1.',1]]){
    const out=request({},config({MLX_TEMPERATURE:raw}));assert.equal(out.temperature,number);
  }
});
test('nonzero decimal underflow is not accidentally turned into an explicit zero sampler setting',()=>{
  assert.throws(()=>config({MLX_TEMPERATURE:'1e-999'}),/temperature/i);
  assert.throws(()=>config({MLX_MIN_P:'-1e-999'}),/min.p/i);
});
test('top_p and min_p enforce the full mathematical probability interval',()=>{
  for(const raw of ['-0.1','1.1','2','1.000000000000000001','-1e-999']){
    assert.throws(()=>config({MLX_TOP_P:raw}),/top.p/i,String(raw));
    assert.throws(()=>config({MLX_MIN_P:raw}),/min.p/i,String(raw));
  }
});
test('top_p and min_p retain valid boundary zeros and ones',()=>{
  for(const raw of ['0','1','1.0','0.000']){
    const cfg=config({MLX_TOP_P:raw,MLX_MIN_P:raw});
    const out=request({},cfg);assert.equal(out.top_p,Number(raw));assert.equal(out.min_p,Number(raw));
  }
});
test('top_k is a nonnegative exact safe integer even for decimal CLI/environment strings',()=>{
  for(const raw of ['-1','0.5','2.00000000000000001','9007199254740992']){
    assert.throws(()=>config({MLX_TOP_K:raw}),/top.k/i,String(raw));
  }
});
test('top_k supports decimal integer forms and keeps explicit zero',()=>{
  for(const [raw,value] of [['0',0],['7.0',7],['7e0',7],['1e3',1000],['9007199254740991',Number.MAX_SAFE_INTEGER]]){
    assert.equal(request({},config({MLX_TOP_K:raw})).top_k,value);
  }
});
test('output override retains strict positive decimal-integer configuration semantics',()=>{
  for(const raw of ['','0','-1','1.5','1e3','9007199254740992']){
    assert.throws(()=>config({MLX_MAX_OUTPUT_TOKENS:raw}),/output.tokens/i,String(raw));
  }
  for(const raw of [true,[32],{}])assert.throws(()=>config({MLX_MAX_OUTPUT_TOKENS:raw}),/output.tokens/i,String(raw));
  assert.equal(request({max_tokens:7},config({MLX_MAX_OUTPUT_TOKENS:'4096'})).max_tokens,4096);
});
test('active signed penalties remain finite native settings without an invented universal upper range',()=>{
  for(const value of ['-2','0','2','99','-99','.125']){
    const out=request({},config({MLX_PRESENCE_PENALTY:value,MLX_FREQUENCY_PENALTY:value}));
    assert.equal(out.presence_penalty,Number(value));assert.equal(out.frequency_penalty,Number(value));
  }
  for(const key of ['MLX_PRESENCE_PENALTY','MLX_FREQUENCY_PENALTY','MLX_REPETITION_PENALTY']){
    assert.throws(()=>config({[key]:'Infinity'}),/penalty/i);
    assert.throws(()=>config({[key]:'1.2garbage'}),/penalty/i);
  }
  assert.throws(()=>config({MLX_REPETITION_PENALTY:'-1'}),/repetition/i);
});
test('inherit-native-defaults ignores inactive malformed legacy tuning instead of blocking valid requests',()=>{
  const env=Object.fromEntries(Object.keys(overrides).map(key=>[key,'old-invalid']));
  const cfg=config({...env,MLX_INHERIT_DEFAULTS:'1',MLX_REASONING_EFFORT:'old-invalid'},['--temperature']);
  assert.deepEqual(keys(request({},cfg)),minimal);
  const out=request({temperature:0,top_p:1,top_k:0,max_tokens:77},cfg);
  assert.equal(out.temperature,0);assert.equal(out.top_p,1);assert.equal(out.top_k,0);assert.equal(out.max_tokens,77);
});
test('native-default mode ignores valid but deliberately extreme old environment values',()=>{
  const cfg=config({...overrides,MLX_INHERIT_DEFAULTS:'1',MLX_TOP_P:'99',MLX_MIN_P:'99',MLX_TEMPERATURE:'99'});
  assert.deepEqual(keys(request({},cfg)),minimal);
});
test('native-default mode preserves valid explicit sampler values and never injects legacy defaults',()=>{
  const cfg=config({MLX_INHERIT_DEFAULTS:'1'});
  for(const stream of [true,false]){
    const out=request({temperature:0,top_p:0,top_k:0,max_tokens:8,stream},cfg);
    assert.equal(out.temperature,0);assert.equal(out.top_p,0);assert.equal(out.top_k,0);assert.equal(out.max_tokens,8);
    assert.equal(Object.hasOwn(out,'min_p'),false);assert.equal(Object.hasOwn(out,'chat_template_kwargs'),false);
    assert.equal(out.stream,stream);
  }
});
test('native-default mode omits invalid explicit sampler values instead of serializing NaN/null or impossible choices',()=>{
  const cfg=config({MLX_INHERIT_DEFAULTS:'1'});
  for(const value of [null,'0',true,-1,NaN,Infinity,{}]){
    const out=request({temperature:value,top_p:value,top_k:value},cfg);
    assert.deepEqual(keys(out),minimal,String(value));
  }
  for(const value of [1.1,2,99])assert.equal(Object.hasOwn(request({top_p:value},cfg),'top_p'),false);
  for(const value of [0.5,Number.MAX_SAFE_INTEGER+1])assert.equal(Object.hasOwn(request({top_k:value},cfg),'top_k'),false);
});
test('legacy mode keeps its established invalid-client-temperature default and invalid-top_k omission policy',()=>{
  for(const value of [null,'0',true,-1,NaN,Infinity,{}]){
    const out=request({temperature:value,top_k:value});
    assert.equal(out.temperature,.7);
    assert.equal(Object.hasOwn(out,'top_k'),false);
  }
});
test('legacy mode applies the same invalid-client-top_p omission as native defaults',()=>{
  for(const value of [null,'0',true,-1,1.1,NaN,Infinity,{}]){
    const out=request({top_p:value});assert.equal(Object.hasOwn(out,'top_p'),false,String(value));
  }
});
test('legacy mode keeps valid explicit probability zero and one rather than treating them as missing',()=>{
  for(const value of [0,1])assert.equal(request({top_p:value}).top_p,value);
});
test('programmatic legacy config rejects untyped active deployment values rather than emitting malformed sampling JSON',()=>{
  for(const patch of [{temperature:NaN},{topP:2},{topK:1.5},{topK:'7'},{minP:-.2},{outputOverride:0},
    {repetitionPenalty:-1},{presencePenalty:Infinity},{frequencyPenalty:'0.25'}]){
    assert.throws(()=>request({max_tokens:16},{...config(),...patch}),/temperature|top.p|top.k|min.p|output|penalty/i);
  }
});
test('native-default mode ignores inactive direct-config deployment fields but validates explicit client fields',()=>{
  const cfg={...config({MLX_INHERIT_DEFAULTS:'1'}),temperature:NaN,topP:2,topK:'7',outputOverride:0};
  assert.deepEqual(keys(request({},cfg)),minimal);
  assert.deepEqual(keys(request({top_p:2,top_k:1.5,temperature:-1},cfg)),minimal);
});
test('an exact native Bonsai model uses the same named-level mapping for an active deployment effort',()=>{
  for(const raw of ['high','max',' HIGH ','xhigh']){
    const out=request({model:BONSAI},config({MLX_MODEL:BONSAI,MLX_REASONING_EFFORT:raw}));
    assert.equal(out.reasoning_effort,'xhigh');assert.equal(out.chat_template_kwargs.reasoning_effort,'xhigh');
  }
});
test('active configured named efforts on exact native Inkling models retain supported names',()=>{
  for(const raw of ['low','medium','high','xhigh','max']){
    const out=request({model:INKLING},config({MLX_MODEL:INKLING,MLX_REASONING_EFFORT:raw.toUpperCase()}));
    assert.equal(out.reasoning_effort,raw);assert.equal(out.chat_template_kwargs.reasoning_effort,raw);
  }
});
test('invalid active configured named effort does not become a real native template argument',()=>{
  assert.throws(()=>config({MLX_MODEL:BONSAI,MLX_REASONING_EFFORT:'middle'}),/reasoning.effort/i);
  assert.throws(()=>config({MLX_MODEL:INKLING,MLX_REASONING_EFFORT:5}),/reasoning.effort/i);
});
test('empty optional deployment reasoning effort means absent rather than an empty template keyword',()=>{
  const out=request({},config({MLX_REASONING_EFFORT:'  '}));
  assert.equal(Object.hasOwn(out,'reasoning_effort'),false);
  assert.equal(Object.hasOwn(out.chat_template_kwargs,'reasoning_effort'),false);
});
test('unrelated local templates retain a custom explicit deployment vocabulary without automatic mapping',()=>{
  const model='custom-model';
  const out=request({model},config({MLX_MODEL:model,MLX_REASONING_EFFORT:'customLevel'}));
  assert.equal(out.reasoning_effort,'customLevel');assert.equal(out.chat_template_kwargs.reasoning_effort,'customLevel');
});
test('explicit native named effort retains precedence over legacy deployment effort for both transports',()=>{
  const cfg=config({MLX_MODEL:BONSAI,MLX_REASONING_EFFORT:'low'});
  for(const stream of [true,false]){
    const out=request({model:BONSAI,stream,output_config:{effort:'max'},thinking:{type:'adaptive'}},cfg);
    assert.equal(out.reasoning_effort,'xhigh');
    assert.deepEqual(out.chat_template_kwargs,{enable_thinking:true,reasoning_effort:'xhigh'});
  }
});
test('explicit native effort works when inheriting, with no new thinking-budget semantics',()=>{
  const cfg=config({MLX_INHERIT_DEFAULTS:'1',MLX_MODEL:INKLING,MLX_REASONING_EFFORT:'low'});
  const out=request({model:INKLING,thinking:{type:'enabled',budget_tokens:333},output_config:{effort:'max'}},cfg);
  assert.equal(out.reasoning_effort,'max');
  assert.deepEqual(out.chat_template_kwargs,{enable_thinking:true,reasoning_effort:'max'});
  assert.equal(Object.hasOwn(out,'thinking_budget'),false);
});
test('legacy and inherited stop sequences and generation flags remain independent of sampling changes',()=>{
  for(const inherit of ['0','1']){
    const cfg=config({MLX_INHERIT_DEFAULTS:inherit});
    const out=request({stream:true,stop_sequences:['END'],thinking:{type:'disabled'},temperature:0},cfg);
    assert.deepEqual(out.stop,['END']);assert.deepEqual(out.stream_options,{include_usage:true});
    assert.deepEqual(out.chat_template_kwargs,{enable_thinking:false});
    assert.equal(out.temperature,0);
  }
});

test('a variable-model config does not map a different model through its startup named-level vocabulary',()=>{
  const cfg=config({MLX_MODEL:BONSAI,MLX_ALLOW_ANY_MODEL:'1',MLX_REASONING_EFFORT:'high'});
  const original=request({model:BONSAI},cfg),alternate=request({model:'another-template'},cfg);
  assert.equal(original.reasoning_effort,'xhigh');
  assert.equal(alternate.reasoning_effort,'high');
  assert.equal(alternate.chat_template_kwargs.reasoning_effort,'high');
});
test('an explicit named request remains exact-model-scoped, not triggered by a similar arbitrary name',()=>{
  const model=BONSAI+'-custom';
  const out=request({model,output_config:{effort:'max'}},config({MLX_MODEL:model,MLX_INHERIT_DEFAULTS:'1'}));
  assert.deepEqual(keys(out),minimal);
});
test('negative IEEE zero is the same explicit numeric zero for all sampler projections',()=>{
  for(const inherit of ['0','1']){
    const out=request({temperature:-0,top_k:-0,top_p:-0},config({MLX_INHERIT_DEFAULTS:inherit}));
    assert.equal(Object.is(out.temperature,-0),false);assert.equal(out.temperature,0);
    assert.equal(Object.is(out.top_k,-0),false);assert.equal(out.top_k,0);
    assert.equal(Object.is(out.top_p,-0),false);assert.equal(out.top_p,0);
  }
});
test('valid CLI values supersede inactive invalid env values for the same active sampler',()=>{
  const cfg=config({MLX_TEMPERATURE:'invalid',MLX_TOP_P:'invalid'},['--temperature','0.25','--top-p','.9']);
  const out=request({},cfg);assert.equal(out.temperature,.25);assert.equal(out.top_p,.9);
});
test('ordinary explicit output count validation still precedes either generation policy',()=>{
  for(const inherit of ['0','1']){
    const cfg=config({MLX_INHERIT_DEFAULTS:inherit});
    for(const value of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1,'32'])
      assert.throws(()=>request({max_tokens:value},cfg),/max_tokens/);
  }
});
test('200 finite sampling combinations retain decimal values and distinguish native versus deployment priority',()=>{
  let seed=37;
  const random=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  for(let i=0;i<200;i++){
    const client={temperature:random(201)/100,top_p:random(101)/100,top_k:random(100),max_tokens:1+random(10000)};
    const legacy={temperature:random(201)/100,top_p:random(101)/100,top_k:random(100),min_p:random(101)/100,
      repetition_penalty:random(201)/100,presence_penalty:(random(401)-200)/100,
      frequency_penalty:(random(401)-200)/100,max_tokens:1+random(20000)};
    const env={MLX_TEMPERATURE:String(legacy.temperature),MLX_TOP_P:String(legacy.top_p),MLX_TOP_K:String(legacy.top_k),
      MLX_MIN_P:String(legacy.min_p),MLX_REPETITION_PENALTY:String(legacy.repetition_penalty),
      MLX_PRESENCE_PENALTY:String(legacy.presence_penalty),MLX_FREQUENCY_PENALTY:String(legacy.frequency_penalty),
      MLX_MAX_OUTPUT_TOKENS:String(legacy.max_tokens)};
    for(const stream of [false,true]){
      const inherited=request({...client,stream},config({...env,MLX_INHERIT_DEFAULTS:'1'}));
      const overridden=request({...client,stream},config(env));
      for(const key of Object.keys(client))assert.equal(inherited[key],client[key]);
      for(const key of Object.keys(legacy))assert.equal(overridden[key],legacy[key]);
      assert.equal(Object.hasOwn(inherited,'min_p'),false);
      assert.equal(Object.hasOwn(inherited,'repetition_penalty'),false);
      assert.equal(Object.hasOwn(inherited,'presence_penalty'),false);
      assert.equal(Object.hasOwn(inherited,'frequency_penalty'),false);
    }
  }
});
