'use strict';
// Loopback transport regression: only synthetic payloads and local listeners.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const {createSseDataParser, DEFAULT_MAX_BODY_BYTES, MAX_DIAGNOSTIC_WAIT_MS, MAX_SSE_FRAME_BYTES} = require('../lib/proxy-common.js');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const event = (type, data = {}) => `event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`;
const openAI = packet => 'data: ' + JSON.stringify(packet) + '\n\n';
const DONE = 'data: [DONE]\n\n';
const payload = stream => JSON.stringify({model:'qwen3.8-27b', stream, messages:[{role:'user',content:'fixture'}]});

async function until(fn, message, timeout = 3000) {
  const limit = Date.now() + timeout;
  while (!fn()) { assert.ok(Date.now() < limit, message); await wait(5); }
}
async function listen(server) { server.listen(0,'127.0.0.1'); await once(server, 'listening'); return server.address().port; }
async function close(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
async function setup(t, kind, handler) {
  const seen = [];
  const upstream = http.createServer((req,res) => {
    const call = {res,closed:false,completed:false};
    seen.push(call);
    req.on('error',()=>{});
    res.once('finish',()=>{call.completed=true;});
    res.once('close',()=>{call.closed=true;});
    req.resume(); req.on('end',()=>handler(res,call));
  });
  const upstreamPort = await listen(upstream);
  const relay = kind === 'MLX'
    ? (await import('../lib/anthropic-openai-proxy.mjs')).createMlxAdapterServer(
        (await import('../lib/anthropic-openai-proxy.mjs')).resolveMlxConfig(['node','proxy'], {
          MLX_UPSTREAM_HOST:'127.0.0.1', MLX_UPSTREAM_PORT:String(upstreamPort),
          MLX_MODEL:'qwen3.8-27b', MLX_HEARTBEAT_INTERVAL_MS:'25',
        }))
    : (await import('../lib/ollama-heartbeat-proxy.mjs')).createOllamaHeartbeatServer({
        listenHost:'127.0.0.1', listenPort:0, upstreamHost:'127.0.0.1', upstreamPort,
        heartbeatMs:25, effortCap:'', preserveSystemModels:new Set(),
      });
  const port = await listen(relay);
  const clients = new Set();
  t.after(async()=>{ clients.forEach(client=>client.destroy()); await close(relay); await close(upstream); });
  function request({body=payload(true), transfer, paused=false}={}) {
    const state={text:'',status:null,headers:null,ended:false,closed:false,res:null};
    const req=http.request({host:'127.0.0.1',port,path:'/v1/messages',method:'POST',
      headers:{'content-type':'application/json',...(transfer?{'transfer-encoding':'chunked'}:{'content-length':Buffer.byteLength(body)})}},res=>{
      state.res=res;state.status=res.statusCode;state.headers=res.headers;
      res.setEncoding('utf8');
      res.on('data',chunk=>{state.text+=chunk;});
      res.once('end',()=>{state.ended=true;});
      res.once('close',()=>{state.closed=true;});
      res.on('error',()=>{state.closed=true;});
      if(paused) res.pause();
    });
    req.on('error',()=>{state.closed=true;}); clients.add(req); state.req=req;
    req.end(body); return state;
  }
  return {relay,request,seen};
}
function errorEvents(text) { return text.split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6))); }
function terminalError(reply, pattern, type='api_error') {
  assert.equal(reply.status,200);
  const packets=errorEvents(reply.text);
  const errors=packets.filter(packet=>packet.type==='error');
  assert.equal(errors.length,1);
  assert.equal(packets.at(-1).type,'error');
  assert.equal(errors[0].error.type,type);
  assert.match(errors[0].error.message,pattern);
  assert.ok(!packets.some(packet=>packet.type==='message_stop'));
}

// The forced writable state is injected on the real ServerResponse, so this
// tests the adapters' data callbacks and timers without depending on OS TCP
// buffer sizes or a giant RAM stress workload.
for (const kind of ['MLX','Ollama']) for (const cancel of [false,true]) {
  test(`${kind}: downstream pressure ${cancel?'cancels without resuming upstream':'pauses body and heartbeat until drain'}`,{timeout:7000},async(t)=>{
    const first = kind==='MLX'?openAI({choices:[{delta:{content:'FIRST-FRAME'}}]}):event('content_block_delta',{delta:{text:'FIRST-FRAME'}});
    const second = kind==='MLX'?openAI({choices:[{delta:{content:'SECOND-FRAME'}}]}):event('content_block_delta',{delta:{text:'SECOND-FRAME'}});
    const last = kind==='MLX'?openAI({choices:[{delta:{},finish_reason:'stop'}]})+DONE:event('message_stop');
    const f=await setup(t,kind,res=>{res.writeHead(200,{'content-type':'text/event-stream'});res.write(first);});
    let blocked=false, released=false, frontend, attempted=[];
    f.relay.prependListener('request',(_req,res)=>{
      const nativeWrite=res.write.bind(res);
      const getter=Object.getOwnPropertyDescriptor(http.OutgoingMessage.prototype,'writableNeedDrain').get;
      Object.defineProperty(res,'writableNeedDrain',{get(){return blocked||getter.call(this);}});
      res.write=(chunk,...args)=>{
        const text=String(chunk);
        if(blocked) attempted.push(text);
        const result=nativeWrite(chunk,...args);
        if(!released&&text.includes('FIRST-FRAME')) { frontend=res;blocked=true;return false; }
        return result&&!blocked;
      };
    });
    const client=f.request();
    await until(()=>blocked,'first frame never reached downstream');
    assert.equal(f.seen.length,1);
    f.seen[0].res.write(second);
    await wait(100); // four heartbeat periods; no further writes while blocked
    assert.deepEqual(attempted,[],'a pressured client must not receive more model bytes or heartbeat comments');
    if(cancel){
      client.req.destroy();
      await until(()=>f.seen[0].closed,'cancel under pressure must release upstream');
      assert.equal(frontend.listenerCount('drain'),0,'cancel must remove the flow-control listener');
      assert.equal(f.seen[0].completed,false);
      return;
    }
    blocked=false;released=true;frontend.emit('drain');
    f.seen[0].res.end(last);
    await until(()=>client.ended,'successful stream did not finish after drain');
    assert.match(client.text,/SECOND-FRAME/);assert.match(client.text,/message_stop/);
    assert.equal(frontend.listenerCount('drain'),0,'completion must remove the flow-control listener');
  });
}

for (const kind of ['MLX','Ollama']) {
  test(`${kind}: an over-limit actual HTTP error is bounded even if the backend never ends`,{timeout:6000},async(t)=>{
    const f=await setup(t,kind,res=>{res.writeHead(429,{'content-type':'application/json','retry-after':'35'});res.write(Buffer.alloc(1024*1024+1,120));});
    const client=f.request();
    await until(()=>client.ended,'diagnostic exceeded the limit but client still waits',1800);
    terminalError(client,/HTTP 429.*too large|HTTP 429.*oversized/i,'rate_limit_error');
    await until(()=>f.seen[0].closed,'oversized diagnostic left native response open');
    assert.equal(f.seen[0].completed,false);
    if(kind==='MLX') {
      const direct=f.request({body:payload(false)});
      await until(()=>direct.ended,'non-streaming HTTP error did not settle');
      assert.equal(direct.status,429);assert.equal(direct.headers['retry-after'],'35');
      assert.equal(JSON.parse(direct.text).error.type,'rate_limit_error');
      assert.match(direct.text,/diagnostic too large/);
    }
  });
}

test('MLX: invalid or empty logical terminal packets cannot become a successful message', {timeout:7000}, async(t)=>{
  let reply;
  const f=await setup(t,'MLX',res=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(reply);});
  const good=openAI({choices:[{delta:{content:'must not leak'},finish_reason:'stop'}]});
  for(const bad of [DONE,openAI({choices:[],usage:{completion_tokens:0}})+DONE,openAI(null)+good+DONE,
    openAI({choices:[{delta:{content:'x'},finish_reason:{wrong:true}}]})+DONE]){
    reply=bad;const client=f.request();await until(()=>client.ended,'terminal did not settle');
    terminalError(client,/ended before generation completed|invalid MLX stream packet/i);
    assert.doesNotMatch(client.text,/must not leak/);
  }
});

test('MLX: a pending tool batch has a finite call count', {timeout:6000}, async(t)=>{
  const calls=Array.from({length:1025},(_,index)=>({index,id:`call_${index}`,function:{name:'lookup',arguments:'{}'}}));
  const f=await setup(t,'MLX',res=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end(openAI({choices:[{delta:{tool_calls:calls},finish_reason:'tool_calls'}]})+DONE);});
  const client=f.request();await until(()=>client.ended,'tool count overflow did not settle');
  terminalError(client,/tool.*limit|too many.*tool/i);
  assert.doesNotMatch(client.text,/"type":"tool_use"/,'no member of the oversized batch may become executable');
});

test('MLX: oversized client upload receives a real 413 without dispatch', {timeout:7000}, async(t)=>{
  const f=await setup(t,'MLX',res=>res.end('{}'));
  const client=f.request({body:Buffer.alloc(DEFAULT_MAX_BODY_BYTES+1,120),transfer:true});
  await until(()=>client.ended,'oversized upload did not receive an HTTP response');
  assert.equal(client.status,413);assert.equal(f.seen.length,0);
});

test('SSE parser: frame ceiling applies to an unfinished frame across chunks and fails terminally',()=>{
  assert.equal(DEFAULT_MAX_BODY_BYTES,16*1024*1024);
  assert.equal(MAX_SSE_FRAME_BYTES,16*1024*1024);
  assert.equal(MAX_DIAGNOSTIC_WAIT_MS,5000);
  const packets=[],errors=[];
  const parser=createSseDataParser(packet=>packets.push(packet),error=>{errors.push(error);return false;},()=>{}, {maxFrameBytes:32});
  parser.push('data: '+ 'x'.repeat(15));parser.push('y'.repeat(12));parser.push(openAI({later:true})+DONE);parser.flush();
  assert.equal(errors.length,1);assert.equal(errors[0].code,'ERR_SSE_FRAME_TOO_LARGE');assert.deepEqual(packets,[]);
});


// An actual paused TCP reader (not an injected writable state) confirms the
// proxy holds at most a small transport queue while retaining the full stream.
function writeRepeated(res, chunk, count, final) {
  let n=0;
  const pump=()=>{
    while(n<count&&!res.destroyed) {
      n+=1;
      if(!res.write(chunk)) {res.once('drain',pump);return;}
    }
    if(!res.destroyed&&final!==undefined) res.end(final);
  };
  pump();
}
for(const kind of ['MLX','Ollama']) {
  test(`${kind}: a real slow TCP consumer does not accumulate the whole stream`,{timeout:15000},async(t)=>{
    const text='x'.repeat(64*1024), count=192;
    const first=kind==='MLX'?openAI({choices:[{delta:{content:text}}]}):event('content_block_delta',{delta:{text}});
    const last=kind==='MLX'?openAI({choices:[{delta:{},finish_reason:'stop'}]})+DONE:event('message_stop');
    const f=await setup(t,kind,res=>{res.writeHead(200,{'content-type':'text/event-stream'});writeRepeated(res,first,count,last);});
    let maxBuffered=0,wroteBackpressure=false;
    f.relay.prependListener('request',(_req,res)=>{
      const write=res.write.bind(res);
      res.write=(chunk,...args)=>{
        const ok=write(chunk,...args);
        maxBuffered=Math.max(maxBuffered,res.writableLength);
        if(!ok) wroteBackpressure=true;
        return ok;
      };
    });
    const client=f.request({paused:true});
    await until(()=>client.res&&wroteBackpressure,'fixture never established real writable pressure',5000);
    await wait(250);
    assert.ok(maxBuffered<1024*1024, `queued ${maxBuffered} bytes while downstream was paused`);
    client.res.resume();
    await until(()=>client.ended,'slow reader did not receive complete stream',6500);
    const data=errorEvents(client.text);
    const frames=kind==='MLX'?data.filter(e=>e.delta?.type==='text_delta'):data.filter(e=>e.type==='content_block_delta');
    assert.equal(frames.length,count);
    assert.ok(frames.every(e=>e.delta.text===text));
    assert.equal(data.at(-1).type,'message_stop');
    assert.ok(maxBuffered<1024*1024, `queued ${maxBuffered} bytes during slow stream`);
    t.diagnostic(`${kind}: largest proxy writable queue ${maxBuffered} bytes for ${count*text.length} text bytes`);
  });
  test(`${kind}: non-SSE HTML/plaintext must not enter the open event stream`,{timeout:5000},async(t)=>{
    let text;
    const f=await setup(t,kind,res=>{res.writeHead(200,{'content-type':'text/event-stream'});res.write(' \r\n');res.end(text);});
    for(const body of ['<html>private-fixture-page</html>','private-fixture-error text']) {
      text=body;const client=f.request();await until(()=>client.ended,'non-SSE body did not settle');
      terminalError(client,/non-SSE response/);assert.doesNotMatch(client.text,/private-fixture|message_start/);
    }
  });
}

test('both adapters bound the lifetime of a started HTTP/JSON diagnostic even below the byte cap', {timeout:15000}, async(t)=>{
  // Run the four independent fixtures concurrently: each intentionally leaves
  // one small response open, with no real provider traffic.
  await Promise.all(['MLX','Ollama'].flatMap(kind=>[429,200].map(async status=>{
    const f=await setup(t,kind,res=>{res.writeHead(status,{'content-type':'application/json'});res.write('{"error":"stalled');});
    const client=f.request();
    await until(()=>client.ended,'a stalled diagnostic has no terminal result',(MAX_DIAGNOSTIC_WAIT_MS||5000)+4000);
    terminalError(client,/timed out/,status===429?'rate_limit_error':'api_error');
    await until(()=>f.seen[0].closed,'diagnostic timeout must release upstream');
    assert.equal(f.seen[0].completed,false);
  })));
});

test('MLX: the production SSE-frame and cumulative tool-byte bounds release unfinished upstreams', {timeout:16000}, async(t)=>{
  let mode='frame';
  const text='x'.repeat(256*1024);
  const tool=openAI({choices:[{delta:{tool_calls:[{index:0,id:'fixture',function:{arguments:text}}]}}]});
  const f=await setup(t,'MLX',res=>{
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(mode==='frame') { res.write('data: ');writeRepeated(res,text,Math.ceil((MAX_SSE_FRAME_BYTES||DEFAULT_MAX_BODY_BYTES)/text.length)+1); }
    else writeRepeated(res,tool,Math.ceil(DEFAULT_MAX_BODY_BYTES/text.length)+1);
  });
  for(const [next,detail] of [['frame',/frame too large/],['tools',/tool.*byte limit/]]) {
    mode=next;const client=f.request();await until(()=>client.ended,'generation buffer overflow did not settle',5500);
    terminalError(client,detail);assert.doesNotMatch(client.text,/"type":"tool_use"/);
    await until(()=>f.seen.at(-1).closed,'overflow must close unfinished native stream');
    assert.equal(f.seen.at(-1).completed,false);
  }
});

test('MLX: a non-streaming completion exceeding the JSON cap fails without waiting for EOF',{timeout:9000},async(t)=>{
  const chunk='x'.repeat(256*1024);
  const f=await setup(t,'MLX',res=>{res.writeHead(200,{'content-type':'application/json'});res.write('{"choices":[');writeRepeated(res,chunk,Math.ceil(DEFAULT_MAX_BODY_BYTES/chunk.length)+1);});
  const client=f.request({body:payload(false)});await until(()=>client.ended,'oversized non-streaming completion hung',5500);
  assert.equal(client.status,502);assert.match(client.text,/JSON body too large/);
  await until(()=>f.seen[0].closed,'oversized JSON completion left upstream open');
});

test('SSE parser: callback failures do not replay joined data, and a terminal sentinel ignores later frames',()=>{
  const received=[],errors=[];
  const parser=createSseDataParser(packet=>{received.push(packet);throw new Error('fixture consumer failed');},error=>errors.push(error),()=>{});
  // Valid multiline JSON invokes the callback once; its exception is not a
  // syntax error that can justify another line-by-line dispatch.
  parser.push('data: {\n'+'data: "n":1}\n\n'+openAI({later:true}));parser.flush();
  assert.deepEqual(received,[{n:1}]);assert.equal(errors.length,1);assert.equal(errors[0].code,'ERR_SSE_PACKET_HANDLER');
  const done=[],packets=[];
  const terminal=createSseDataParser(packet=>packets.push(packet),error=>assert.fail(error),()=>done.push(true));
  terminal.push(openAI({n:1})+DONE+openAI({n:2}));terminal.flush();
  assert.deepEqual(done,[true]);assert.deepEqual(packets,[{n:1}]);
});
