'use strict';
// Actual local gateway/dispatcher with synthetic listeners and private route
// records. No external services or credentials are contacted.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),http=require('node:http');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {ownsLocalPeer}=require('../lib/gateway-helpers.js');
const root=path.resolve(__dirname,'..'),id='ternary-bonsai-2.5-27b',alternate='registered-bonsai-fixture';
const SYNTHETIC='synthetic-only-private-fixture';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate,message,ms=7000){const end=Date.now()+ms;while(!predicate()){assert.ok(Date.now()<end,message);await pause(10);}}
const quote=s=>"'"+s.replaceAll("'","'\\'"+"'")+"'";
async function listen(server,port=0,host='127.0.0.1'){
 server.listen(port,host);await once(server,'listening');return server.address().port;
}
async function close(server){if(server.listening){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}}
function fixture(t){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'gateway-local-dispatch-'))),home=path.join(dir,'home');fs.mkdirSync(home);
 const env={HOME:home,PATH:process.env.PATH,TMPDIR:dir,XDG_STATE_HOME:path.join(home,'state'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache'),NODE_BIN:process.execPath,CROUTER_PROVIDER_ASSETS:'0',LANG:'C.UTF-8'};
 const servers=[],children=[],clients=new Set();
 t.after(async()=>{for(const req of clients)req.destroy();for(const child of children)if(child.p.exitCode===null&&child.p.signalCode===null)child.p.kill('SIGTERM');for(const child of children)await child.done;for(const server of servers)await close(server);fs.rmSync(dir,{recursive:true,force:true});});
 function child(cmd,args,extra={}){
  const p=spawn(cmd,args,{env:{...env,...extra},stdio:['ignore','pipe','pipe']});let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);
  const row={p,done:new Promise(resolve=>p.once('close',(code,signal)=>resolve({code,signal,out,err}))),out:()=>out,err:()=>err};children.push(row);return row;
 }
 async function upstream(label,port=0,host='127.0.0.1'){
  const calls=[],connections=[];const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{
   calls.push({url:req.url,host:req.headers.host,headers:req.headers,body:JSON.parse(body)});
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({label,model:JSON.parse(body).model}));
  });});server.on('connection',socket=>connections.push(socket));servers.push(server);return {server,calls,connections,port:await listen(server,port,host)};
 }
 async function gateway(routes,extra={}){
  const file=path.join(dir,'routes-'+children.length+'.json');fs.writeFileSync(file,JSON.stringify(routes),{mode:0o600});
  const row=child(process.execPath,[path.join(root,'bin/gateway')],{CROUTER_ROUTES_FILE:file,CROUTER_GATEWAY_PORT:'0',CROUTER_GATEWAY_TOKEN:'fixture-token',CROUTER_CANDIDATE_COOLDOWN_MS:'0',...extra});
  const until=Date.now()+7000;let match;while(!(match=/CROUTER_GATEWAY_LISTENING_PORT=(\d+)/.exec(row.out()))){assert.ok(Date.now()<until&&row.p.exitCode===null,row.err());await pause(10);}return {port:Number(match[1]),row};
 }
 function openPost(port,model,body=SYNTHETIC,extraHeaders={}){
  const payload=JSON.stringify({model,max_tokens:1,messages:[{role:'user',content:body}]});let req;
  const result=new Promise((resolve,reject)=>{req=http.request({host:'127.0.0.1',port,path:'/v1/messages?beta=true',method:'POST',headers:{authorization:'Bearer fixture-token','content-type':'application/json','content-length':Buffer.byteLength(payload),...extraHeaders}},res=>{
   let text='';res.on('data',c=>text+=c);res.on('end',()=>{try{resolve({status:res.statusCode,body:JSON.parse(text)});}catch(e){reject(e);}});res.on('error',reject);
  });clients.add(req);req.once('close',()=>clients.delete(req));req.on('error',reject);req.end(payload);});result.catch(()=>{});return {req,result};
 }
 const post=(...args)=>openPost(...args).result;
 function route(base,endpoint,model=alternate){return {prefix:'bonsai',auth_mode:'none',exact_models:true,models:[id,model],candidates:[{url:base,auth:{type:'none',token:''},local_owner:true}],modelEndpoints:{[model]:endpoint}};}
 return {dir,env,child,upstream,gateway,post,openPost,route};
}
async function rawConnection(server,port){
 const accepted=once(server,'connection'),peer=net.createConnection({host:'127.0.0.1',port});await once(peer,'connect');const [other]=await accepted;return {peer,other};
}
test('fresh same-UID local connection is not rejected by a prior socket inspection',{timeout:10000},async t=>{
 const server=net.createServer();const port=await listen(server);const sockets=[];t.after(async()=>{for(const socket of sockets)socket.destroy();await close(server);});
 const first=await rawConnection(server,port);sockets.push(first.peer,first.other);assert.equal(await ownsLocalPeer(first.peer,port),true,'first exact real connection was not recognized');
 // Open only after the first proof completes: any prior transcript cannot
 // contain this new client's ephemeral tuple, however recently it was read.
 const second=await rawConnection(server,port);sockets.push(second.peer,second.other);assert.notEqual(second.peer.localPort,first.peer.localPort);
 assert.equal(await ownsLocalPeer(second.peer,port),true,'a cached port-wide transcript cannot decide a new connection');
});
test('actual crouter all registered Bonsai model uses its selected endpoint, not the implicit 11439 listener',{timeout:30000},async t=>{
 const f=fixture(t),base=await f.upstream('default',11439),target=await f.upstream('registered');
 const repo=path.join(f.dir,'repo');for(const sub of ['bin','lib','providers'])fs.mkdirSync(path.join(repo,sub),{recursive:true});
 for(const file of ['crouter','gateway','crouter-models'])fs.copyFileSync(path.join(root,'bin',file),path.join(repo,'bin',file));
 for(const file of fs.readdirSync(path.join(root,'lib')).filter(f=>/\.(?:js|mjs|sh)$/.test(f)))fs.copyFileSync(path.join(root,'lib',file),path.join(repo,'lib',file));
 fs.copyFileSync(path.join(root,'providers/bonsai.sh'),path.join(repo,'providers/bonsai.sh'));fs.copyFileSync(path.join(root,'VERSION'),path.join(repo,'VERSION'));
 const source=path.join(f.dir,'fixture.gguf');fs.writeFileSync(source,'not a model');const profiles=path.join(f.dir,'models.json');
 fs.writeFileSync(profiles,JSON.stringify({schema:1,models:[{provider:'bonsai',backend:'llama-cpp',id:alternate,source,binary:process.execPath,nativePort:target.port===19091?19092:19091,adapterPort:target.port}]}));
 const client=path.join(f.dir,'claude');fs.writeFileSync(client,`#!${process.execPath}\n(async()=>{const api=process.env.ANTHROPIC_BASE_URL,headers={authorization:'Bearer '+process.env.ANTHROPIC_AUTH_TOKEN,'content-type':'application/json'};const {data}=await(await fetch(api+'/v1/models',{headers})).json();const response=await fetch(api+'/v1/messages',{method:'POST',headers,body:JSON.stringify({model:${JSON.stringify('bonsai/'+alternate)},max_tokens:1,messages:[{role:'user',content:${JSON.stringify(SYNTHETIC)}}]})});process.stdout.write(JSON.stringify({models:data.map(x=>x.id),default:process.env.ANTHROPIC_MODEL,status:response.status,body:await response.json()})+'\\n');})().catch(e=>{console.error(e);process.exitCode=1;});\n`,{mode:0o700});
 const result=await f.child(process.env.TEST_SHELL||'sh',[path.join(repo,'bin/crouter'),'all'],{CLAUDE_BIN:client,CROUTER_GATEWAY_PORT:'0',CROUTER_LOCAL_MODELS_FILE:profiles}).done;
 assert.equal(result.code,0,result.err);const response=JSON.parse(result.out.trim().split('\n').at(-1));assert.ok(response.models.includes('bonsai/'+alternate));assert.ok(response.models.includes('bonsai/'+id));
 assert.equal(response.status,200,JSON.stringify(response));assert.deepEqual(response.body,{label:'registered',model:alternate});
 assert.equal(base.calls.length,0,'the implicit default listener received an unrelated registered prompt');assert.equal(target.calls.length,1);assert.equal(target.calls[0].body.messages[0].content,SYNTHETIC);
});
test('an explicitly selected model endpoint does not depend on the unavailable implicit base listener',{timeout:12000},async t=>{
 const f=fixture(t),base=await f.upstream('closed-base',11439),target=await f.upstream('registered');await close(base.server);
 const {port}=await f.gateway([f.route('http://127.0.0.1:11439',`http://127.0.0.1:${target.port}/custom`)]),r=await f.post(port,'bonsai/'+alternate);
 assert.equal(r.status,200,JSON.stringify(r));assert.equal(r.body.label,'registered');assert.equal(target.calls[0].url,'/custom/v1/messages?beta=true');assert.equal(base.calls.length,0);
});
test('real consecutive requests to an implicit Bonsai local candidate each get fresh exact-peer permission',{timeout:12000},async t=>{
 const f=fixture(t),base=await f.upstream('default',11439),{port}=await f.gateway([{prefix:'bonsai',models:[id],candidates:[{url:'http://127.0.0.1:11439',auth:{type:'none'},local_owner:true}]}]);
 for(let n=0;n<3;n++){const r=await f.post(port,'bonsai/'+id,'fixture-'+n);assert.equal(r.status,200,`request ${n}: ${JSON.stringify(r)}`);}
 assert.deepEqual(base.calls.map(c=>c.body.messages[0].content),['fixture-0','fixture-1','fixture-2']);
});
for(const override of [false,true])test(`IPv6 loopback ${override?'exact override':'base candidate'} is dialed without literal URL brackets`,{timeout:12000},async t=>{
 const f=fixture(t);let v6;try{v6=await f.upstream('ipv6',0,'::1');}catch(e){if(['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(e.code)){t.skip('IPv6 loopback unavailable in this runner');return;}throw e;}
 const fallback=await f.upstream('unused-v4'),r={prefix:'local',auth_mode:'none',models:['fixture'],candidates:[{url:override?`http://127.0.0.1:${fallback.port}`:`http://[::1]:${v6.port}/native`,auth:{type:'none'}}],...(override?{modelEndpoints:{fixture:`http://[::1]:${v6.port}/native`}}:{})};
 const {port}=await f.gateway([r]),answer=await f.post(port,'local/fixture');assert.equal(answer.status,200,JSON.stringify(answer));assert.equal(answer.body.label,'ipv6');assert.equal(v6.calls[0].url,'/native/v1/messages?beta=true');assert.equal(fallback.calls.length,0);
});
test('queued local ownership verification is bounded by the original two-probe window, not the length of prior requests',{timeout:12000},async t=>{
 const f=fixture(t),server=net.createServer(),listener=await listen(server),sockets=[];
 t.after(async()=>{for(const socket of sockets)socket.destroy();await close(server);});
 const bin=path.join(f.dir,'slow-inspector');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'lsof'),'#!/bin/sh\nsleep 0.2\nexit 1\n',{mode:0o700});
 const peers=[];for(let i=0;i<20;i++){const pair=await rawConnection(server,listener);sockets.push(pair.peer,pair.other);peers.push(pair.peer);}
 const old=process.env.PATH;process.env.PATH=bin+path.delimiter+old;
 try{
  const start=Date.now(),results=await Promise.all(peers.map(peer=>ownsLocalPeer(peer,listener))),elapsed=Date.now()-start;
  assert.ok(results.every(x=>x===false),'an unavailable inspector granted authority');
  // The prior inspector allowed two 500ms calls and a 25ms retry. Allow a
  // scheduling margin without granting each queued caller another full wait.
  assert.ok(elapsed<1700,`queued verification exceeded its original proof window: ${elapsed}ms`);
 }finally{process.env.PATH=old;}
});

test('literal own registered model endpoint IDs are never discarded into a default route',{timeout:12000},async t=>{
 const f=fixture(t),base=await f.upstream('default'),target=await f.upstream('exact'),models=['constructor','__proto__','prototype'];
 const build=await f.child(process.execPath,[path.join(root,'lib/route-build.js'),'candidates'],{CR_PREFIX:'fixture-local',CR_AUTH_MODE:'none',CR_API_URL:`http://127.0.0.1:${base.port}`,CR_MODELS:models.join(' '),CR_MODEL_ENDPOINT_OVERRIDES:models.map(m=>`${m}=http://127.0.0.1:${target.port}`).join(' '),CR_MODEL_CONTEXT_OVERRIDES:models.map(m=>`${m}=8192`).join(' ')}).done;
 assert.equal(build.code,0,build.err);const route=JSON.parse(build.out);assert.ok(models.every(m=>Object.hasOwn(route.modelEndpoints,m)));
 const {port}=await f.gateway([route]);const catalog=await(await fetch('http://127.0.0.1:'+port+'/v1/models')).json();assert.ok(catalog.data.every(row=>row.context_length===8192));
 for(const model of models){const response=await f.post(port,'fixture-local/'+model);assert.equal(response.status,200);assert.deepEqual(response.body,{label:'exact',model});}
 assert.equal(base.calls.length,0);assert.equal(target.calls.length,models.length);assert.equal(Object.prototype.polluted,undefined);
});
test('same actual implicit listener alias retains owner proof; a distinct explicit endpoint is independent',{timeout:12000},async t=>{
 const f=fixture(t),base=await f.upstream('default',11439),target=await f.upstream('explicit');const bin=path.join(f.dir,'unverified');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'lsof'),'#!/bin/sh\nexit 1\n',{mode:0o700});
 const route=f.route('http://127.0.0.1:11439',`http://127.0.0.1:${target.port}`);route.models.push('same-alias');route.modelEndpoints['same-alias']='http://127.0.0.1:11439/exact';
 const {port}=await f.gateway([route],{PATH:bin+path.delimiter+process.env.PATH});
 assert.equal((await f.post(port,'bonsai/same-alias')).status,502);assert.equal((await f.post(port,'bonsai/'+id)).status,502);assert.equal(base.calls.length,0);
 assert.equal((await f.post(port,'bonsai/'+alternate)).body.label,'explicit');assert.equal(target.calls.length,1);
});
test('actual guarded gateway queues before raw dial and only dispatches still-live clients after fresh proof',{timeout:15000},async t=>{
 const f=fixture(t),base=await f.upstream('default',11439),bin=path.join(f.dir,'inspector'),started=path.join(f.dir,'lsof-starts'),release=path.join(f.dir,'release'),markers=path.join(f.dir,'marks');fs.mkdirSync(bin);fs.mkdirSync(markers);
 const actual=execFileSync('/bin/sh',['-c','command -v lsof'],{encoding:'utf8'}).trim();assert.ok(path.isAbsolute(actual));
 fs.writeFileSync(path.join(bin,'lsof'),`#!/bin/sh\nprintf 'start\\n' >> ${quote(started)}\nwhile [ ! -f ${quote(release)} ]; do sleep 0.01; done\nexec ${quote(actual)} "$@"\n`,{mode:0o700});
 const preload=path.join(f.dir,'observe.js');fs.writeFileSync(preload,`const http=require('node:http'),fs=require('node:fs'),path=require('node:path');const create=http.createServer;
 http.createServer=function(...args){const server=create.apply(this,args);server.prependListener('request',(req,res)=>{const id=req.headers['x-crouter-fixture-id'];if(!/^[a-z0-9-]+$/.test(id||''))return;fs.writeFileSync(path.join(${JSON.stringify(markers)},'received-'+id),'');res.once('close',()=>{if(!res.writableFinished)setImmediate(()=>fs.writeFileSync(path.join(${JSON.stringify(markers)},'closed-'+id),''));});});return server;};`);
 const {port}=await f.gateway([{prefix:'bonsai',models:[id],candidates:[{url:'http://127.0.0.1:11439',auth:{type:'none'},local_owner:true}]}],{PATH:bin+path.delimiter+process.env.PATH,NODE_OPTIONS:'--require='+preload});
 const active=[],queued=[];
 function request(name){return f.openPost(port,'bonsai/'+id,name,{'x-crouter-fixture-id':name});}
 try{
  for(let i=0;i<4;i++)active.push(request('active-'+i));
  await until(()=>base.connections.length===4&&fs.existsSync(started)&&fs.readFileSync(started,'utf8').trim().split('\n').length>=4,'four actual ownership inspections did not enter');
  for(let i=0;i<4;i++)queued.push(request('queued-'+i));
  await until(()=>[0,1,2,3].every(i=>fs.existsSync(path.join(markers,'received-queued-'+i))),'gateway did not observe all queued requests');
  queued[3].req.destroy();await until(()=>fs.existsSync(path.join(markers,'closed-queued-3')),'gateway did not observe queued cancellation');
  assert.equal(base.connections.length,4,'queued requests opened native raw sockets without admission');assert.equal(base.calls.length,0,'HTTP was attached before ownership verification');
 }finally{fs.writeFileSync(release,'1');}
 const responses=await Promise.all([...active,...queued.slice(0,3)].map(x=>x.result));assert.ok(responses.every(x=>x.status===200),JSON.stringify(responses));
 assert.equal(base.calls.length,7);assert.ok(!base.calls.some(c=>c.body.messages[0].content==='queued-3'));
});
test('guarded native sockets are one-shot without closing the completed downstream keep-alive socket',{timeout:10000},async t=>{
 const f=fixture(t),base=await f.upstream('default',11439),{port}=await f.gateway([{prefix:'bonsai',models:[id],candidates:[{url:'http://127.0.0.1:11439',auth:{type:'none'},local_owner:true}]}]);
 const agent=new http.Agent({keepAlive:true,maxSockets:1});t.after(()=>agent.destroy());
 function send(n){const body=JSON.stringify({model:'bonsai/'+id,max_tokens:1,messages:[{role:'user',content:'fixture-'+n}]});return new Promise((resolve,reject)=>{
  let socket;const req=http.request({host:'127.0.0.1',port,path:'/v1/messages',method:'POST',agent,headers:{authorization:'Bearer fixture-token','content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
   res.resume();res.once('end',()=>resolve({socket,status:res.statusCode,headers:res.headers}));res.on('error',reject);
  });req.once('socket',value=>socket=value);req.on('error',reject);req.end(body);
 });}
 const first=await send(1),second=await send(2);assert.equal(first.status,200);assert.equal(second.status,200);assert.equal(first.socket,second.socket);assert.notEqual(first.headers.connection,'close');
 assert.equal(base.connections.length,2);assert.equal(base.calls.length,2);
});
