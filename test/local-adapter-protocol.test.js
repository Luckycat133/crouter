'use strict';

// All traffic in these tests stays on ephemeral loopback listeners. The
// upstream is a synthetic protocol peer, never an inference service.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const codec = require('../lib/anthropic-openai-codec.js');
const ollamaCodec = require('../lib/ollama-request-codec.js');
const MARKER = 'fixture-private-payload';
const MODEL = 'fixture-local';
const request = (fields = {}) => ({model:MODEL, messages:[{role:'user',content:'hello'}], ...fields});
const ok = {choices:[{message:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
const json = body => JSON.stringify(body);
const frame = data => 'data: ' + json(data) + '\n\n';
const done = 'data: [DONE]\n\n';
const delta = (value, finish_reason) => frame({choices:[{index:0,delta:value,...(finish_reason ? {finish_reason} : {})}]});
const tool = (id, name, args = '{}') => ({id,type:'function',function:{name,arguments:args}});
const use = (id, name = 'lookup', input = {term:'stone'}) => ({type:'tool_use',id,name,input});
const result = (id, content = 'same') => ({type:'tool_result',tool_use_id:id,content});
const user = content => ({role:'user',content});
const assistant = content => ({role:'assistant',content});
const config = fields => ({...codec.resolveMlxConfig([], {MLX_MODEL:MODEL}),...fields});

async function listen(server) {
  server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port;
}
async function close(server) {
  server.closeAllConnections?.(); await new Promise(resolve=>server.close(resolve));
}
function send(port, body, path='/v1/messages') {
  const payload = typeof body === 'string' ? body : json(body);
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path,method:'POST',headers:{
      'content-type':'application/json','content-length':Buffer.byteLength(payload),
    }},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>{text+=chunk;});
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
      res.on('error',reject);
    });
    req.setTimeout(4000,()=>req.destroy(Error('fixture request timed out')));
    req.on('error',reject);req.end(payload);
  });
}
async function fixture(t, kind='MLX', settings={}) {
  const calls=[];
  let next={status:200,mime:'application/json',body:json(ok)};
  const upstream=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    calls.push({path:req.url,body});
    res.writeHead(next.status,{'content-type':next.mime});res.end(next.body);
  });
  const upstreamPort=await listen(upstream);
  const relay=kind==='MLX'
    ? (await import('../lib/anthropic-openai-proxy.mjs')).createMlxAdapterServer(config({
      upstreamHost:'127.0.0.1',upstreamPort,heartbeatMs:25,...settings,
    }))
    : (await import('../lib/ollama-heartbeat-proxy.mjs')).createOllamaHeartbeatServer({
      upstreamHost:'127.0.0.1',upstreamPort,heartbeatMs:25,effortCap:'medium',preserveSystemModels:new Set(),...settings,
    });
  const port=await listen(relay);
  t.after(async()=>{await close(relay);await close(upstream);});
  return {
    calls, send:(body,path)=>send(port,body,path),
    reply(body,status=200,mime='application/json'){next={body:typeof body==='string'?body:json(body),status,mime};},
    captured(){return JSON.parse(calls.at(-1).body);},
  };
}
function events(response) {
  return response.text.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
}
function terminalError(response,stream) {
  if(stream) {
    assert.equal(response.status,200);
    const packets=events(response);
    assert.equal(packets.at(-1)?.type,'error');
    assert.equal(packets.filter(p=>p.type==='error').length,1);
    assert.ok(!packets.some(p=>p.type==='message_stop'||p.type==='message_delta'||p.content_block?.type==='tool_use'));
  } else {
    assert.equal(response.status,502);
    assert.equal(JSON.parse(response.text).type,'error');
  }
  assert.doesNotMatch(response.text,new RegExp(MARKER),'invalid packet data must not be echoed');
}
function translatedTools(response,stream) {
  assert.equal(response.status,200);
  if(!stream) return JSON.parse(response.text).content.filter(b=>b.type==='tool_use');
  const packets=events(response),blocks=new Map();
  for(const p of packets) {
    if(p.content_block?.type==='tool_use')blocks.set(p.index,{...p.content_block,wire:''});
    if(p.delta?.type==='input_json_delta')blocks.get(p.index).wire+=p.delta.partial_json;
  }
  assert.equal(packets.at(-1)?.type,'message_stop');
  return [...blocks.values()].map(({wire,...b})=>({...b,input:wire?JSON.parse(wire):{}}));
}

test('MLX dispatch: generation path, unsupported operations, and model binding',async t=>{
  const f=await fixture(t,'MLX',{allowAnyModel:true});
  await t.test('token count never starts a completion',async()=>{
    const before=f.calls.length,r=await f.send(request(),'/v1/messages/count_tokens?beta=true');
    assert.equal(r.status,404);assert.equal(f.calls.length,before);
  });
  await t.test('lookalike path never starts a completion',async()=>{
    const before=f.calls.length,r=await f.send(request(),'/v1/messages-unsupported');
    assert.equal(r.status,404);assert.equal(f.calls.length,before);
  });
  await t.test('non-string, missing and blank model reject even under allow-any policy',async()=>{
    const before=f.calls.length;
    for(const model of [undefined,null,{},42,'','  '])assert.equal((await f.send(request({model}))).status,400);
    assert.equal(f.calls.length,before);
  });
  await t.test('allowed variable model is reported as that same public model',async()=>{
    for(const stream of [false,true]) {
      f.reply(stream?delta({content:'ok'},'stop')+done:ok,200,stream?'text/event-stream':'application/json');
      const r=await f.send(request({model:'another-fixture',stream}),'/v1/messages?beta=true');
      assert.equal(r.status,200);assert.equal(f.calls.at(-1).path,'/v1/chat/completions');
      assert.equal(f.captured().model,'another-fixture');
      assert.equal(stream?events(r).find(p=>p.type==='message_start').message.model:JSON.parse(r.text).model,'another-fixture');
    }
  });
});

test('MLX request boundary: structurally invalid history and tool policy have zero dispatch',async t=>{
  const f=await fixture(t);
  const cases={
    'non-array history':request({messages:{}}),
    'unknown role':request({messages:[{role:'fixture-other',content:MARKER}]}),
    'unsupported user block':request({messages:[user([{type:'document',source:{type:'text',data:MARKER}}])]}),
    'malformed text block':request({messages:[user([{type:'text',text:{private:MARKER}}])]}),
    'unusable media source':request({messages:[user([{type:'image',source:{type:'url',url:{private:MARKER}}}])]}),
    'non-text system block':request({system:[{type:'document',source:MARKER}]}),
    'missing tool identity':request({messages:[assistant([{type:'tool_use',name:'lookup',input:{}}]),user([result('call_0')])]}),
    'invalid tool input':request({messages:[assistant([use('a','lookup',[1,2])]),user([result('a')])]}),
    'duplicate pending tool IDs':request({messages:[assistant([use('a'),use('a')]),user([result('a'),result('a')])]}),
    'unknown tool result':request({messages:[assistant([use('a')]),user([result('other')])]}),
    'duplicate tool result':request({messages:[assistant([use('a'),use('b')]),user([result('a'),result('a')])]}),
    'unresolved parallel tool batch':request({messages:[assistant([use('a'),use('b')]),user([result('a')])]}),
    'result after a new user instruction':request({messages:[assistant([use('a')]),user([{type:'text',text:'new'},result('a')])]}),
    'unsupported tool type':request({tools:[{type:'server_tool_fixture',name:'lookup'}]}),
    'duplicate tool declarations':request({tools:[{name:'lookup'},{name:'lookup'}]}),
    'named tool choice not declared':request({tools:[{name:'lookup'}],tool_choice:{type:'tool',name:'other'}}),
    'required tool choice without tools':request({tool_choice:{type:'any'}}),
    'unsupported tool choice':request({tools:[{name:'lookup'}],tool_choice:{type:'mystery'}}),
    'nonpositive token budget':request({max_tokens:0}),
  };
  for(const [name,body] of Object.entries(cases)) await t.test(name,async()=>{
    const before=f.calls.length;
    const r=await f.send(body);assert.equal(r.status,400);assert.equal(f.calls.length,before);
    assert.doesNotMatch(r.text,new RegExp(MARKER));
  });
});

test('MLX conversion keeps system history, failure status and exact tool/media ordering',async t=>{
  const f=await fixture(t);
  await t.test('late system turns retained ahead of conversation',async()=>{
    const r=await f.send(request({system:[{type:'text',text:'top'}],messages:[
      user('first'),{role:'system',content:[{type:'text',text:'late'}]},assistant('answer'),user('continue'),
    ]}));
    assert.equal(r.status,200);
    assert.deepEqual(f.captured().messages,[{role:'system',content:'top\n\nlate'},user('first'),assistant('answer'),user('continue')]);
  });
  await t.test('failed parallel tool results stay bound to their own ID; following media remains after all tool turns',async()=>{
    const r=await f.send(request({messages:[
      user('inspect'),assistant([{type:'thinking',thinking:'plan'},use('a'),use('b')]),
      user([{...result('b',[{type:'text',text:'failed'}]),is_error:true},
        result('a',[{type:'text',text:'success'},{type:'image',source:{type:'base64',media_type:'image/png',data:'Zml4dHVyZQ=='}}]),
        {type:'text',text:'next'}]),
    ]}));
    assert.equal(r.status,200);
    const sent=f.captured().messages;
    assert.deepEqual(sent[1].tool_calls.map(c=>c.id),['a','b']);
    assert.equal(sent[1].reasoning_content,'plan');
    assert.equal(sent[2].tool_call_id,'b');assert.match(sent[2].content,/fail/i);assert.notEqual(sent[2].content,'failed');
    assert.deepEqual(sent[3],{role:'tool',tool_call_id:'a',content:'success'});
    assert.deepEqual(sent[4].content,[{type:'image_url',image_url:{url:'data:image/png;base64,Zml4dHVyZQ=='}},{type:'text',text:'next'}]);
  });
  await t.test('resolved repeated IDs in different historical batches stay compatible',async()=>{
    const r=await f.send(request({messages:[user('inspect'),assistant([use('a')]),user([result('a')]),assistant([use('a')]),user([result('a')])]}));
    assert.equal(r.status,200);assert.equal(f.captured().messages.filter(m=>m.role==='tool').length,2);
  });
});

test('MLX JSON and SSE refuse invalid tool batches and completion envelopes identically',async t=>{
  const f=await fixture(t);
  const batchCases={
    'duplicate tool identity':[tool('a','lookup'),tool('a','lookup')],
    'missing tool name':[tool('a',undefined)],
    'non-string tool identity':[tool({private:MARKER},'lookup')],
    'unsupported tool type':[ {...tool('a','lookup'),type:'other'} ],
    'invalid second tool batch member':[tool('a','lookup'),tool('b','lookup', '{"private":')],
    'tool finish without a tool':[],
  };
  for(const [name,calls] of Object.entries(batchCases))await t.test(name,async()=>{
    for(const stream of [false,true]) {
      f.reply(stream?delta({tool_calls:calls.map((c,index)=>({...c,index}))},'tool_calls')+done
        : {choices:[{message:{tool_calls:calls},finish_reason:'tool_calls'}]},200,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({stream})),stream);
    }
  });
  const envelopeCases={
    'non-text message content':{content:{private:MARKER}},
    'non-text reasoning':{reasoning_content:{private:MARKER},content:'ok'},
    'wrong completion role':{role:'user',content:'ok'},
  };
  for(const [name,message] of Object.entries(envelopeCases))await t.test(name,async()=>{
    for(const stream of [false,true]) {
      f.reply(stream?delta(message,'stop')+done:{choices:[{message,finish_reason:'stop'}]},200,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({stream})),stream);
    }
  });
  await t.test('filter/error finish is never rewritten to end_turn',async()=>{
    for(const stream of [false,true])for(const reason of ['content_filter','error']) {
      f.reply(stream?delta({content:'partial'},reason)+done:{choices:[{message:{content:'partial'},finish_reason:reason}]},200,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({stream})),stream);
    }
  });
  await t.test('over-limit tool count also holds for JSON transport',async()=>{
    f.reply({choices:[{message:{tool_calls:Array.from({length:1025},(_,i)=>tool('a'+i,'lookup'))},finish_reason:'tool_calls'}]});
    terminalError(await f.send(request()),false);
  });
  await t.test('invalid usage never becomes a successful message',async()=>{
    for(const stream of [false,true]) {
      const usage={prompt_tokens:'12',completion_tokens:-1};
      f.reply(stream?delta({content:'ok'},'stop')+frame({choices:[],usage})+done:{...ok,usage},200,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({stream})),stream);
    }
  });
});

test('MLX SSE tool commit identity, terminal order and usage snapshots',async t=>{
  const f=await fixture(t);
  const stream = async body=>{f.reply(body,200,'text/event-stream');return f.send(request({stream:true}));};
  await t.test('explicit index cannot change its ID mid-generation',async()=>{
    terminalError(await stream(delta({tool_calls:[{...tool('a','lookup','{"term":'),index:0}]})+
      delta({tool_calls:[{index:0,id:'b',function:{arguments:'"stone"}'}}]},'tool_calls')+done),true);
  });
  await t.test('invalid explicit indexes rejected',async()=>{
    for(const index of [-1,0.5,'0',Number.MAX_SAFE_INTEGER+1])terminalError(await stream(delta({tool_calls:[{...tool('a','lookup'),index}]},'tool_calls')+done),true);
  });
  await t.test('single unindexed continuation joins its only pending call',async()=>{
    const r=await stream(delta({tool_calls:[tool('a','look','{"term":')]})+
      delta({tool_calls:[{function:{name:'up',arguments:'"stone"}'}}]},'tool_calls')+done);
    assert.deepEqual(translatedTools(r,true),[{type:'tool_use',id:'a',name:'lookup',input:{term:'stone'}}]);
  });
  await t.test('ambiguous unindexed continuation across multiple calls rejects the batch',async()=>{
    terminalError(await stream(delta({tool_calls:[{...tool('a','lookup'),index:0},{...tool('b','lookup'),index:1}]})+
      delta({tool_calls:[{function:{arguments:'{}'}}]},'tool_calls')+done),true);
  });
  await t.test('interleaved explicit fragments preserve order and object arguments',async()=>{
    const r=await stream(delta({tool_calls:[{...tool('b','lookup',{term:'two'}),index:1},{...tool('a','look','{"term":'),index:0}]})+
      delta({tool_calls:[{index:0,function:{name:'up',arguments:'"one"}'}}]},'tool_calls')+done);
    assert.deepEqual(translatedTools(r,true),[
      {type:'tool_use',id:'a',name:'lookup',input:{term:'one'}},{type:'tool_use',id:'b',name:'lookup',input:{term:'two'}},
    ]);
  });
  await t.test('generation after finish reason cannot commit new tools',async()=>{
    terminalError(await stream(delta({content:'first'},'stop')+delta({tool_calls:[{...tool('a','lookup'),index:0}]},'tool_calls')+done),true);
  });
  await t.test('partial usage packets merge rather than erase prior input/cache measurement',async()=>{
    const r=await stream(frame({choices:[],usage:{prompt_tokens:12,prompt_tokens_details:{cached_tokens:4}}})+
      delta({content:'ok'},'stop')+frame({choices:[],usage:{completion_tokens:3}})+done);
    assert.deepEqual(events(r).find(p=>p.type==='message_delta').usage,
      {input_tokens:8,output_tokens:3,cache_read_input_tokens:4,cache_creation_input_tokens:0});
  });
  await t.test('missing provider IDs get unique valid IDs, not colliding block indexes',async()=>{
    const response={choices:[{message:{tool_calls:[tool(undefined,'lookup'),tool(undefined,'lookup')]},finish_reason:'tool_calls'}]};
    const ids=[];
    for(let n=0;n<2;n++){
      f.reply(response);ids.push(...translatedTools(await f.send(request()),false).map(b=>b.id));
    }
    assert.equal(new Set(ids).size,4);
  });
});

test('image estimator never propagates NaN for non-base64 data images',()=>{
  const sent=codec.toOpenAI(request({messages:[user([
    {type:'image',source:{type:'url',url:'data:image/png,fixture'}},
    {type:'text',text:'inspect'},
  ])]}),config({maxImageRgbBytes:8*1024*1024}));
  assert.equal(sent.messages[0].content[0].type,'image_url');
});

test('Ollama exact messages scope and opaque compatibility passthrough',async t=>{
  const f=await fixture(t,'Ollama');
  const raw='{ "model":"fixture-local","stream":true,"output_config":{"effort":"max"},"messages":[{"role":"system","content":"context"}] }';
  await t.test('lookalike operation is not normalized or treated as SSE',async()=>{
    f.reply({opaque:true});const r=await f.send(raw,'/v1/messages-future-operation?x=1');
    assert.equal(r.status,200);assert.equal(r.headers['content-type'],'application/json');assert.deepEqual(JSON.parse(r.text),{opaque:true});
    assert.deepEqual(f.calls.at(-1),{path:'/v1/messages-future-operation?x=1',body:raw});
  });
  await t.test('native count_tokens stays JSON even if stream field is present',async()=>{
    f.reply({input_tokens:17});const r=await f.send(raw,'/v1/messages/count_tokens?beta=true');
    assert.equal(r.status,200);assert.deepEqual(JSON.parse(r.text),{input_tokens:17});
    assert.equal(f.calls.at(-1).path,'/v1/messages/count_tokens?beta=true');
    assert.deepEqual(f.captured().system,[{type:'text',text:'context'}]);
  });
  await t.test('malformed non-object native JSON is forwarded unchanged for native validation',async()=>{
    f.reply({error:'invalid body'},400);const before=f.calls.length;
    const r=await f.send('null');assert.equal(r.status,400);
    assert.equal(f.calls.length,before+1);assert.equal(f.calls.at(-1).body,'null');
    assert.deepEqual(JSON.parse(r.text),{error:'invalid body'});
  });
  await t.test('untouched DeepSeek text request retains byte encoding',()=>{
    const raw=Buffer.from('{ "model": "deepseek-v4-fixture", "messages": [{"role":"user","content":"hello"}] }');
    assert.equal(ollamaCodec.normalizeOllamaRequest(raw,'POST','/v1/messages').body,raw);
  });
  await t.test('Ollama ports share the exact TCP port contract',()=>{
    for(const port of ['1.5','65536','1e3','0'])assert.throws(()=>ollamaCodec.resolveOllamaProxyConfig({OLLAMA_UPSTREAM_PORT:port}),/port/i);
  });
});

function loop(count=5,change=()=>{}) {
  const messages=[user('fixture')];
  for(let i=0;i<count;i++) {
    const a=assistant([use('a'+i)]);const b=user([result('a'+i)]);
    change(a,b,i);messages.push(a,b);
  }
  return messages;
}
test('tool loop guard only counts adjacent single-call/single-result turns',async t=>{
  const {applyToolLoopGuard}=await import('../lib/tool-loop-guard.mjs');
  const cases={
    'parallel call batch':loop(5,(a,b)=>a.content.push(use('extra'))),
    'unrelated prior tool ID':loop(5,(a,b,i)=>{if(i>0){a.content=[{type:'text',text:'no call'}];b.content[0].tool_use_id='a0';}}),
    'tool error changed':loop(5,(a,b,i)=>{b.content[0].is_error=i===4;}),
    'whitespace changed':loop(5,(a,b,i)=>{if(i===4)b.content[0].content='same ';}),
  };
  for(const [name,messages] of Object.entries(cases))await t.test(name,()=>{
    assert.equal(applyToolLoopGuard({messages}).action,'pass');
  });
  await t.test('nudge appends a block and preserves existing result structure and cache metadata',()=>{
    const messages=loop(3,(a,b)=>b.content[0].content=[{type:'text',text:'same',cache_control:{type:'ephemeral'}}]);
    const original=structuredClone(messages);
    const r=applyToolLoopGuard({messages,temperature:0.1});
    assert.equal(r.action,'nudge');assert.deepEqual(messages,original);
    const blocks=r.payload.messages.at(-1).content[0].content;
    assert.deepEqual(blocks[0],original.at(-1).content[0].content[0]);
    assert.match(blocks[1].text,/crouter-loop-guard/);
    assert.equal(r.payload.temperature,0.8);
  });
  await t.test('genuine canonical single-call loop still breaks',()=>{
    const messages=loop(5,(a,b,i)=>a.content[0].input=i%2?{term:'stone',n:1}:{n:1,term:'stone'});
    const r=applyToolLoopGuard({messages});assert.equal(r.action,'break');assert.equal(r.repeatCount,5);
  });
});

test('MLX explicit tool policy is enforced on the completed answer, not just forwarded',async t=>{
  const f=await fixture(t);
  const declared=[{name:'lookup'},{name:'inspect'}];
  const cases=[
    ['none forbids calls',{tools:declared,tool_choice:{type:'none'}},[tool('a','lookup')],'tool_calls'],
    ['explicit empty tool list forbids calls',{tools:[]},[tool('a','lookup')],'tool_calls'],
    ['undeclared call rejected',{tools:declared},[tool('a','unknown')],'tool_calls'],
    ['named choice rejects another declared call',{tools:declared,tool_choice:{type:'tool',name:'lookup'}},[tool('a','inspect')],'tool_calls'],
    ['single-call policy rejects a parallel batch',{tools:declared,tool_choice:{type:'auto',disable_parallel_tool_use:true}},[tool('a','lookup'),tool('b','inspect')],'tool_calls'],
    ['required choice cannot finish without a call',{tools:declared,tool_choice:{type:'any'}},[],'stop'],
  ];
  for(const [name,fields,calls,reason] of cases)await t.test(name,async()=>{
    for(const stream of [false,true]){
      const message=calls.length?{tool_calls:calls}:{content:'no call'};
      f.reply(stream?delta(calls.length?{tool_calls:calls.map((c,index)=>({...c,index}))}:message,reason)+done
        : {choices:[{message,finish_reason:reason}]},200,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({...fields,stream})),stream);
    }
  });
  await t.test('valid named choice and token-limit termination remain valid',async()=>{
    for(const stream of [false,true]){
      const fields={tools:declared,tool_choice:{type:'tool',name:'lookup',disable_parallel_tool_use:true},stream};
      f.reply(stream?delta({tool_calls:[{...tool('a','lookup'),index:0}]},'tool_calls')+done
        : {choices:[{message:{tool_calls:[tool('a','lookup')]},finish_reason:'tool_calls'}]},200,stream?'text/event-stream':'application/json');
      assert.equal(translatedTools(await f.send(request(fields)),stream)[0].name,'lookup');
      f.reply(stream?delta({reasoning_content:'unfinished'},'length')+done
        : {choices:[{message:{reasoning_content:'unfinished'},finish_reason:'length'}]},200,stream?'text/event-stream':'application/json');
      const r=await f.send(request(fields));assert.equal(r.status,200);
      assert.equal(stream?events(r).find(p=>p.type==='message_delta').delta.stop_reason:JSON.parse(r.text).stop_reason,'max_tokens');
    }
  });
});

test('MLX adapter retains its configured model policy and never treats a redirect as a completion',async t=>{
  const f=await fixture(t,'MLX',{allowAnyModel:false,inheritDefaults:true});
  await t.test('listener policy is not widened by ambient environment after setup',async()=>{
    const old=process.env.MLX_ALLOW_ANY_MODEL;
    process.env.MLX_ALLOW_ANY_MODEL='1';
    try{
      const before=f.calls.length;assert.equal((await f.send(request({model:'other'}))).status,400);
      assert.equal(f.calls.length,before);
    }finally{if(old===undefined)delete process.env.MLX_ALLOW_ANY_MODEL;else process.env.MLX_ALLOW_ANY_MODEL=old;}
  });
  await t.test('non-completion HTTP redirect cannot create a success',async()=>{
    for(const stream of [false,true]){
      f.reply(stream?delta({content:'not a successful completion'},'stop')+done:ok,302,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({stream})),stream);
    }
  });
  await t.test('malformed request or completion JSON does not echo raw parse snippets',async()=>{
    const before=f.calls.length;
    const r=await f.send(MARKER);assert.equal(r.status,400);assert.equal(f.calls.length,before);assert.doesNotMatch(r.text,new RegExp(MARKER));
    f.reply(MARKER);terminalError(await f.send(request()),false);
  });
  await t.test('multiple choices and nonzero choice indices are not silently mistaken for choice zero',async()=>{
    for(const stream of [false,true]){
      const choice={index:1,...(stream?{delta:{content:'some other choice'}}:{message:{content:'some other choice'}}),finish_reason:'stop'};
      for(const choices of [[choice],[{...choice,index:0},choice]]) {
        const response={choices};
        f.reply(stream?frame(response)+done:response,200,stream?'text/event-stream':'application/json');
        terminalError(await f.send(request({stream})),stream);
      }
    }
  });
  await t.test('same SSE packet cannot associate two ambiguous anonymous tools with one index',async()=>{
    f.reply(delta({tool_calls:[tool(undefined,'one',''),tool(undefined,'two','{}')]},'tool_calls')+done,200,'text/event-stream');
    terminalError(await f.send(request({stream:true})),true);
  });
});

test('MLX percent-encoded binary image headers retain the actual RGB estimate',()=>{
  const header=Buffer.alloc(24);Buffer.from([0x89,0x50,0x4e,0x47,13,10,26,10]).copy(header);
  header.writeUInt32BE(13,8);header.write('IHDR',12,'ascii');header.writeUInt32BE(100,16);header.writeUInt32BE(100,20);
  const url='data:image/png,'+[...header].map(n=>'%'+n.toString(16).padStart(2,'0')).join('');
  const req=request({messages:[user([{type:'image',source:{type:'url',url}},{type:'text',text:'fixture'}])]});
  const accepted=codec.toOpenAI(req,config({maxImageRgbBytes:30000}));
  assert.equal(accepted.messages[0].content[0].image_url.url,url);
  const dropped=codec.toOpenAI(req,config({maxImageRgbBytes:29999}));
  assert.match(dropped.messages[0].content,/Earlier image omitted/);
});

test('Ollama leaves malformed native system/effort fields available for native validation',()=>{
  for(const body of [
    {model:'fixture-local',system:{private:MARKER},messages:[{role:'system',content:'late'}]},
    {model:'fixture-local',messages:[user('first'),{role:'system',content:[{type:'document',source:MARKER}]}]},
    {model:'qwen3.8:27b-dflash',output_config:'fixture-invalid',messages:[user('hi')]},
    {model:'qwen3.8:27b-dflash',output_config:{effort:42},messages:[user('hi')]},
  ]){
    const raw=Buffer.from(json(body));
    assert.equal(ollamaCodec.normalizeOllamaRequest(raw,'POST','/v1/messages',{effortCap:'medium'}).body,raw);
  }
});

test('tool arguments are not silently changed by JavaScript numeric rounding',async t=>{
  const f=await fixture(t);
  await t.test('unrepresentable historical tool input rejects before dispatch',async()=>{
    const raw=json(request({messages:[assistant([use('a','lookup',{n:123})]),user([result('a')])]}))
      .replace('"n":123','"n":9007199254740993');
    const before=f.calls.length;assert.equal((await f.send(raw)).status,400);assert.equal(f.calls.length,before);
  });
  await t.test('unrepresentable completed tool argument rejects both transports',async()=>{
    for(const stream of [false,true])for(const args of ['{"n":9007199254740993}','{"n":1e400}']){
      const call=tool('a','lookup',args);
      f.reply(stream?delta({tool_calls:[{...call,index:0}]},'tool_calls')+done
        : {choices:[{message:{tool_calls:[call]},finish_reason:'tool_calls'}]},200,stream?'text/event-stream':'application/json');
      terminalError(await f.send(request({stream})),stream);
    }
  });
  await t.test('object arguments also reject non-finite values before JSON serialization',async()=>{
    const raw=json({choices:[{message:{tool_calls:[tool('a','lookup',{n:123})]},finish_reason:'tool_calls'}]}).replace('"n":123','"n":1e400');
    f.reply(raw);terminalError(await f.send(request()),false);
  });
  await t.test('multiple anonymous pending calls require explicit index when a new ID appears',async()=>{
    f.reply(delta({tool_calls:[{index:0,function:{name:'lookup',arguments:'{}'}},{index:1,function:{name:'inspect',arguments:'{}'}}]})+
      delta({tool_calls:[{id:'a',function:{name:'lookup',arguments:'{}'}}]},'tool_calls')+done,200,'text/event-stream');
    terminalError(await f.send(request({stream:true})),true);
  });
  await t.test('safe integer, decimal and string identifiers retain their exact values',async()=>{
    f.reply({choices:[{message:{tool_calls:[tool('a','lookup','{"n":9007199254740991,"fraction":0.125,"id":"9007199254740993"}')]},finish_reason:'tool_calls'}]});
    const calls=translatedTools(await f.send(request()),false);
    assert.deepEqual(calls[0].input,{n:9007199254740991,fraction:0.125,id:'9007199254740993'});
  });
});
