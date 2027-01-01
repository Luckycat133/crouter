'use strict';

// The production gate transport with in-process loopback peers. No model,
// provider, private input or process-identity fixture is needed here.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const {once} = require('node:events');
const {createWaitGateTransport,MAX_SESSION_REQUESTS,TRANSPORT_TIMEOUT_MS} = require('../lib/wait-gate-transport.js');

const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate,message,timeout=5000){
  const end=Date.now()+timeout;
  while(!predicate()){assert.ok(Date.now()<end,message);await pause(5);}
}
async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;}
async function close(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}

async function fixture(t,{authorize=()=>true,incompatible=()=>null,handler,preparePeer}={}){
  const seen=[],arrivals=[],clients=new Set();
  const upstream=http.createServer((req,res)=>{
    const entry={req,res,route:req.url,body:[],closed:false,finished:false};
    seen.push(entry);req.on('error',()=>{});res.on('error',()=>{});
    res.once('close',()=>entry.closed=true);res.once('finish',()=>entry.finished=true);
    req.on('data',chunk=>entry.body.push(chunk));
    if(handler){handler(entry);return;}
    req.once('end',()=>{res.writeHead(207,{'x-native':'unchanged'});res.end(Buffer.concat(entry.body));});
  });
  const port=await listen(upstream);
  const transport=createWaitGateTransport({label:'Local model',authorize,incompatible,preparePeer});
  const gate=http.createServer(transport.handle);
  gate.prependListener('request',(req,res)=>{
    const entry={req,res,route:req.url,cancelled:false};
    arrivals.push(entry);
    res.once('close',()=>{entry.cancelled=!res.writableFinished;});
  });
  const url='http://127.0.0.1:'+await listen(gate);
  t.after(async()=>{
    transport.close();
    for(const req of clients)req.destroy();
    await Promise.all([close(gate),close(upstream)]);
  });
  function request(route,body='fixture',{partial=false,headers={},agent=false,paused=false}={}){
    const state={route,body:[],status:null,headers:null,closed:false,ended:false,res:null};
    state.response=new Promise((resolve,reject)=>{
      const req=http.request(url+route,{method:'POST',agent,headers:{
        'content-length':partial?100000:Buffer.byteLength(body),...headers,
      }},res=>{
        state.status=res.statusCode;state.headers=res.headers;state.res=res;
        res.on('data',chunk=>state.body.push(chunk));
        res.once('end',()=>{state.ended=true;resolve(state);});
        res.once('close',()=>state.closed=true);res.on('error',reject);
        if(paused)res.pause();
      });
      state.req=req;clients.add(req);req.on('error',reject);
      req.once('close',()=>{state.closed=true;clients.delete(req);});
      if(partial){req.flushHeaders();req.write(body);}else req.end(body);
    });
    state.response.catch(()=>{});
    return state;
  }
  const ready=()=>transport.ready({url:'http://127.0.0.1:'+port,port,context:65536});
  return {seen,arrivals,transport,gate,request,ready,publish:()=>transport.publish()};
}
function deferredAdmissions(){
  const pending=[];let running=0,maxRunning=0;
  function authorize(_binding,signal){
    return new Promise(resolve=>{
      running++;maxRunning=Math.max(maxRunning,running);
      const record={signal,settled:false,finish:allowed=>{
        if(record.settled)return;
        record.settled=true;running--;signal.removeEventListener('abort',abort);resolve(allowed);
      }};
      const abort=()=>record.finish(false);
      pending.push(record);
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted)abort();
    });
  }
  return {authorize,pending,maxRunning:()=>maxRunning};
}
test('original production capacity and transport deadline remain exact',()=>{
  assert.equal(MAX_SESSION_REQUESTS,64);
  assert.equal(TRANSPORT_TIMEOUT_MS,1800000);
});
test('ready and publication are separate; a single cancelable admission serves the next FIFO entry',{timeout:7000},async(t)=>{
  const auth=deferredAdmissions(),f=await fixture(t,auth);
  const dead=f.request('/dead');await until(()=>f.arrivals.length===1,'first request did not arrive');
  const live=f.request('/live','native-input');await until(()=>f.arrivals.length===2,'second request did not arrive');
  f.ready();await pause(40);
  assert.equal(auth.pending.length,0,'unpublished readiness is not authority');
  assert.deepEqual(f.seen,[]);
  f.publish();await until(()=>auth.pending.length===1,'first verification did not start');
  dead.req.destroy();await until(()=>auth.pending[0].signal.aborted,'cancel did not abort the in-flight verification');
  await until(()=>auth.pending.length===2,'cancelled verification prevented next request');
  auth.pending[0].finish(true); // obsolete result may not resurrect the request
  auth.pending[1].finish(true);
  const result=await live.response;
  assert.equal(result.status,207);assert.equal(Buffer.concat(result.body).toString(),'native-input');
  assert.equal(result.headers['x-native'],'unchanged');
  assert.equal(auth.maxRunning(),1);
  assert.deepEqual(f.seen.map(e=>e.route),['/live']);
});
test('a canceled verifier that never settles cannot occupy the sole live admission slot',{timeout:7000},async(t)=>{
  let release,firstSignal,checks=0;
  const f=await fixture(t,{authorize(_binding,signal){
    if(++checks>1)return true;
    firstSignal=signal;return new Promise(resolve=>release=resolve);
  }});
  f.publish();f.ready();
  const lost=f.request('/uncooperative');await until(()=>release,'first verification did not begin');
  const next=f.request('/recycled');await until(()=>f.arrivals.length===2,'second request did not arrive');
  lost.req.destroy();
  try{
    await until(()=>firstSignal.aborted,'scope did not cancel the verification');
    await until(()=>next.ended,'canceled verifier monopolized the live admission slot');
    assert.deepEqual(f.seen.map(e=>e.route),['/recycled']);
  }finally{release(true);}
  await pause(30);
  assert.deepEqual(f.seen.map(e=>e.route),['/recycled']);
});
test('a late prepared peer for a cancelled admission is destroyed, never handed to HTTP',{timeout:7000},async(t)=>{
  let release,firstSignal,checks=0,destroyed=0;
  const late={destroy(){destroyed++;}};
  const f=await fixture(t,{async preparePeer(binding,signal){
    if(++checks===1){firstSignal=signal;return new Promise(resolve=>release=resolve);}
    const socket=net.createConnection({host:'127.0.0.1',port:binding.port,signal});
    socket.on('error',()=>{});await once(socket,'connect');return socket;
  }});
  f.publish();f.ready();
  const lost=f.request('/cancel-peer');await until(()=>release,'peer preparation did not start');
  const next=f.request('/fresh-peer');await until(()=>f.arrivals.length===2,'second request did not arrive');
  lost.req.destroy();
  try{
    await until(()=>firstSignal.aborted,'scope did not cancel connection preparation');
    assert.equal((await next.response).status,207);
    assert.deepEqual(f.seen.map(e=>e.route),['/fresh-peer']);
  }finally{release(late);}
  await until(()=>destroyed===1,'late peer was leaked');
  assert.deepEqual(f.seen.map(e=>e.route),['/fresh-peer']);
});
for(const outcome of ['invalidate','close']){
  test(`pending and verifying requests settle on ${outcome}; late permits cannot dispatch`,{timeout:7000},async(t)=>{
    let release,signal,checks=0;
    const f=await fixture(t,{authorize(_binding,s){checks++;signal=s;return new Promise(resolve=>release=resolve);}});
    f.publish();f.ready();
    const first=f.request('/first');await until(()=>release,'first verification did not begin');
    const second=f.request('/second');await until(()=>f.arrivals.length===2,'second request did not arrive');
    if(outcome==='invalidate')f.transport.invalidate('native identity lost');
    else f.transport.close();
    assert.equal(signal.aborted,true);
    for(const client of [first,second]){
      const result=await client.response;
      assert.equal(result.status,503);
      assert.match(Buffer.concat(result.body).toString(),outcome==='invalidate'?/identity lost/:/closed before/);
    }
    release(true); // simulate an uncooperative verifier returning stale success
    const later=await f.request('/late').response;
    assert.equal(later.status,503);assert.equal(checks,1);
    assert.deepEqual(f.seen,[]);
  });
}
test('context incompatibility rejects before native HTTP and retains the next session slot',{timeout:7000},async(t)=>{
  let mismatch='sealed context is larger';
  const f=await fixture(t,{incompatible:()=>mismatch});
  const pending=f.request('/context');f.ready();f.publish();
  const rejected=await pending.response;
  assert.equal(rejected.status,503);assert.match(Buffer.concat(rejected.body).toString(),/larger/);
  assert.equal(f.seen.length,0);
  mismatch=null;assert.equal((await f.request('/next').response).status,207);
  assert.deepEqual(f.seen.map(e=>e.route),['/next']);
});
test('one active request plus 63 pending consumes all original slots; only observed cancels reopen them',{timeout:7000},async(t)=>{
  const auth=deferredAdmissions();
  const f=await fixture(t,{authorize:auth.authorize,handler(entry){
    entry.req.once('end',()=>{entry.res.writeHead(200);entry.res.write('native-stream');});
  }});
  f.ready();f.publish();
  const first=f.request('/active');await until(()=>auth.pending.length===1,'active verification missing');
  auth.pending[0].finish(true);await until(()=>first.body.length,'active stream missing');
  const peers=Array.from({length:MAX_SESSION_REQUESTS-1},(_,i)=>f.request('/pending-'+i));
  await until(()=>f.arrivals.length===MAX_SESSION_REQUESTS,'pending requests did not arrive');
  const overflow=await f.request('/overflow').response;
  assert.equal(overflow.status,429);assert.equal(f.seen.length,1);
  for(const peer of peers)peer.req.destroy();
  await until(()=>f.arrivals.filter(e=>e.route.startsWith('/pending-')).every(e=>e.cancelled),'gate did not observe pending disconnects');
  // The one active stream remains, one new admission is now allowed.
  const next=f.request('/recycled');await until(()=>auth.pending.some(p=>!p.settled),'recycled request was not admitted');
  const live=auth.pending.filter(p=>!p.settled);assert.equal(live.length,1);live[0].finish(true);await until(()=>next.body.length,'recycled stream did not arrive');
  assert.deepEqual(f.seen.map(e=>e.route),['/active','/recycled']);
  for(const entry of f.seen)entry.res.end('done');
  await Promise.all([first.response,next.response]);assert.equal(auth.maxRunning(),1);
});
test('worker invalidation tears down an active committed stream, never replaying or adding a synthetic answer',{timeout:7000},async(t)=>{
  const f=await fixture(t,{handler(entry){
    entry.req.once('end',()=>{entry.res.writeHead(200,{'content-type':'text/event-stream'});entry.res.write('event: message_start\ndata: {}\n\n');});
  }});
  f.ready();f.publish();const client=f.request('/stream');
  await until(()=>client.body.length,'native SSE did not start');
  f.transport.invalidate('worker exited');
  await until(()=>client.closed&&f.seen[0].closed,'committed stream was not released');
  assert.equal(client.ended,false);
  assert.equal(f.seen[0].finished,false);
  assert.equal(Buffer.concat(client.body).toString(),'event: message_start\ndata: {}\n\n');
  assert.equal((await f.request('/after').response).status,503);
  assert.equal(f.seen.length,1);
});
test('native failure before headers returns one real 502, interrupted committed body is not replaced',{timeout:7000},async(t)=>{
  const f=await fixture(t,{handler(entry){
    entry.req.once('end',()=>{
      if(entry.route==='/preheaders')entry.res.destroy();
      else if(entry.route==='/committed'){entry.res.writeHead(200);entry.res.write('partial-native');}
      else{entry.res.writeHead(207);entry.res.end('next');}
    });
  }});
  f.ready();f.publish();
  const failed=await f.request('/preheaders').response;assert.equal(failed.status,502);
  assert.match(Buffer.concat(failed.body).toString(),/not replayed/);
  const committed=f.request('/committed');await until(()=>committed.body.length,'native bytes did not arrive');
  f.seen.find(e=>e.route==='/committed').res.destroy();
  await until(()=>committed.closed,'committed interrupted response remained open');
  assert.equal(committed.ended,false);assert.equal(Buffer.concat(committed.body).toString(),'partial-native');
  assert.equal((await f.request('/next').response).status,207);
  assert.deepEqual(f.seen.map(e=>e.route),['/preheaders','/committed','/next']);
});
test('unfinished upload preserves early native status, body and end-to-end headers and closes the connection',{timeout:7000},async(t)=>{
  const f=await fixture(t,{handler(entry){
    entry.res.writeHead(413,{'content-type':'text/plain','connection':'keep-alive','x-native':'early'});
    entry.res.end('native rejected upload');
  }});
  f.ready();f.publish();const partial=f.request('/partial','partial',{partial:true});
  const result=await partial.response;
  assert.equal(result.status,413);assert.equal(result.headers['x-native'],'early');
  assert.equal(result.headers.connection,'close');
  assert.equal(Buffer.concat(result.body).toString(),'native rejected upload');
  await until(()=>partial.closed,'unfinished upload left downstream socket open');
  assert.equal(f.seen.length,1);
});
test('transparent native upload/response preserve data and normal client keep-alive reuse',{timeout:7000},async(t)=>{
  const f=await fixture(t);
  const agent=new http.Agent({keepAlive:true,maxSockets:1});
  t.after(()=>agent.destroy());f.ready();f.publish();
  const payload=Buffer.alloc(512*1024,0x71);
  const first=await f.request('/upload',payload,{agent}).response;
  assert.equal(first.status,207);assert.deepEqual(Buffer.concat(first.body),payload);
  const second=await f.request('/second','again',{agent}).response;
  assert.equal(second.status,207);assert.equal(Buffer.concat(second.body).toString(),'again');
  assert.equal(f.arrivals.length,2);
  assert.equal(f.arrivals[0].req.socket,f.arrivals[1].req.socket);
  assert.deepEqual(Buffer.concat(f.seen[0].body),payload);
});
for(const cancelled of [false,true]){
  test(`native response backpressure ${cancelled?'cancels only its upstream':'resumes with byte order unchanged'}`,{timeout:7000},async(t)=>{
    const f=await fixture(t,{handler(entry){
      entry.req.once('end',()=>{
        entry.res.writeHead(200);entry.res.write('first');
        if(entry.route==='/survivor')entry.res.end('-alive');
      });
    }});
    let block=false,release=false,blockedWrites=[],front;
    f.gate.prependListener('request',(req,res)=>{
      if(req.url!=='/pressure')return;
      const write=res.write.bind(res);
      const getter=Object.getOwnPropertyDescriptor(http.OutgoingMessage.prototype,'writableNeedDrain').get;
      Object.defineProperty(res,'writableNeedDrain',{get:()=>block||getter.call(res)});
      res.write=(chunk,...args)=>{
        if(block)blockedWrites.push(String(chunk));
        const result=write(chunk,...args);
        if(!release&&String(chunk)==='first'){front=res;block=true;return false;}
        return result&&!block;
      };
    });
    f.publish();f.ready();const pressure=f.request('/pressure');
    await until(()=>block,'downstream pressure fixture did not start');
    const native=f.seen[0];native.res.write('second');
    const survived=await f.request('/survivor').response;
    assert.equal(Buffer.concat(survived.body).toString(),'first-alive');
    assert.deepEqual(blockedWrites,[]);
    if(cancelled){
      pressure.req.destroy();await until(()=>native.closed,'cancellation did not release pressured native response');
      assert.equal(native.finished,false);assert.equal(front.listenerCount('drain'),0);
    }else{
      release=true;block=false;front.emit('drain');native.res.end('last');
      const result=await pressure.response;assert.equal(Buffer.concat(result.body).toString(),'firstsecondlast');
      assert.equal(front.listenerCount('drain'),0);
    }
  });
}
