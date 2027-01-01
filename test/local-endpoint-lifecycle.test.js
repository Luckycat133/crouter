'use strict';
// Private, synthetic processes and real loopback sockets. No installed model,
// user state, credentials, or real client is used.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),http=require('node:http'),crypto=require('node:crypto');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {identity,alive,sameBirth}=require('../lib/session-process.js');
const {modelKey,writeRecord}=require('../lib/local-runtime-registry.js');
const profiles=require('../lib/local-model-profiles.js');
const root=path.resolve(__dirname,'..'),runtime=path.join(root,'lib/local-model-runtime.js');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const shellQuote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const live=record=>{const found=record&&identity(record.pid);return alive(found)&&sameBirth(record,found);};
async function until(predicate,message,timeout=7000){const end=Date.now()+timeout;while(!predicate()){assert.ok(Date.now()<end,message);await pause(15);}}
async function port(){const s=net.createServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function child(command,args,env,input){
 const p=spawn(command,args,{env,stdio:['pipe','pipe','pipe']});let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.stdin.end(input??'');
 return {p,done:new Promise(resolve=>p.once('close',(code,signal)=>resolve({code,signal,out,err}))),errors:()=>err};
}
async function fixture(t,provider='mlx-vlm',backend=provider){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-reg-endpoint-'))),state=path.join(dir,'state'),home=path.join(dir,'home'),profileFile=path.join(dir,'models.json');
 fs.mkdirSync(home);const source=path.join(dir,backend==='llama-cpp'?'model.gguf':'model');if(backend==='llama-cpp')fs.writeFileSync(source,'synthetic');else fs.mkdirSync(source);
 const nativePort=await port();let adapterPort;do{adapterPort=await port();}while(adapterPort===nativePort);
 const id=backend==='splash'?'fixture/owned-model':'registered-synthetic';
 const commands=path.join(dir,'native.js'),binary=path.join(dir,'native.sh'),hits=path.join(dir,'native-hits.jsonl'),streamClosed=path.join(dir,'stream-closed.jsonl'),closed=path.join(dir,'closed'),detached=path.join(dir,'detach'),restore=path.join(dir,'restore'),restored=path.join(dir,'restored'),started=path.join(dir,'started.json');
 fs.writeFileSync(commands,`const fs=require('node:fs'),http=require('node:http'),{execFileSync}=require('node:child_process');
 const id=${JSON.stringify(id)},source=${JSON.stringify(source)},backend=${JSON.stringify(backend)},port=${nativePort},instance='synthetic-'+process.pid;
 const record={pid:process.pid,stamp:execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim()};
 fs.writeFileSync(${JSON.stringify(started)},JSON.stringify(record));
 const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');
  if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:backend==='mlx-vlm'?source:id}]}));
  if(req.url==='/health')return res.end(JSON.stringify(backend==='mlx-vlm'?{status:'healthy',loaded_model:source,effective_context_limit:8192}:{status:'ok'}));
  if(req.url==='/props')return res.end(JSON.stringify({model_path:source,default_generation_settings:{n_ctx:8192}}));
  if(req.url==='/status')return res.end(JSON.stringify({ready:true,instance:{id:instance,pid:process.pid,model:id},memory_plan:{model:{model_name:source}},maximum_context_tokens:8192}));
  let body='';req.on('data',c=>body+=c);req.on('end',()=>{
   fs.appendFileSync(${JSON.stringify(hits)},JSON.stringify({url:req.url,body})+'\\n');const packet=JSON.parse(body);
   if(packet.stream)res.once('close',()=>fs.appendFileSync(${JSON.stringify(streamClosed)},body+'\\n'));
   if(backend==='splash'){
    if(packet.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: message_start\\ndata: {"type":"message_start"}\\n\\n');return;}
    return res.end(JSON.stringify({owned:true,body:packet}));
   }
   if(packet.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:'owned-stream'},finish_reason:null}]})+'\\n\\n');return;}
   res.end(JSON.stringify({choices:[{message:{content:'owned-completion'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1}}));
  });
 });
 server.listen(port,'127.0.0.1');let closing=false,down=false;
 setInterval(()=>{if(!closing&&fs.existsSync(${JSON.stringify(detached)})){closing=true;server.closeAllConnections();server.close(()=>{down=true;fs.writeFileSync(${JSON.stringify(closed)},'1');});}
 if(down&&fs.existsSync(${JSON.stringify(restore)})){down=false;fs.rmSync(${JSON.stringify(detached)},{force:true});server.listen(port,'127.0.0.1',()=>{closing=false;fs.writeFileSync(${JSON.stringify(restored)},'1');});}},15);
 process.on('SIGTERM',()=>{server.closeAllConnections();process.exit(0);});`);
 fs.writeFileSync(binary,'#!/bin/sh\nexec '+shellQuote(process.execPath)+' '+shellQuote(commands)+' "$@"\n',{mode:0o700});
 const profile={provider,id,source,...(provider==='bonsai'?{backend}:{}),...(backend==='mlx-vlm'?{python:binary}:{binary}),nativePort,adapterPort,contextTokens:8192};
 fs.writeFileSync(profileFile,JSON.stringify({schema:1,models:[profile]}));
 const env={PATH:process.env.PATH,HOME:home,XDG_STATE_HOME:path.join(home,'state'),XDG_CONFIG_HOME:path.join(home,'config'),XDG_CACHE_HOME:path.join(home,'cache'),TMPDIR:dir,CROUTER_LOCAL_MODELS_FILE:profileFile,CROUTER_LOCAL_RUNTIME_STATE_DIR:state,CROUTER_PROVIDER_ASSETS:'0',NODE_BIN:process.execPath,CROUTER_LOCAL_STARTUP_TIMEOUT_SECONDS:'6',LANG:'C.UTF-8'};
 const p=profiles.resolveProfile(provider,id,env),key=modelKey(p),file=path.join(state,key,'server.json'),url='http://127.0.0.1:'+(backend==='splash'?nativePort:adapterPort);
 const tasks=[],clients=new Set(),foreigns=[],launches=[];const leases=new Set();let knownNative,knownAdapter;
 const read=()=>{const r=JSON.parse(fs.readFileSync(file,'utf8'));knownNative=r.native;knownAdapter=r.adapter;return r;};
 function invoke(args,input){const job=child(process.execPath,[runtime,...args],env,input);tasks.push(job);return job;}
 async function acquire(){const result=await invoke(['acquire',state,String(process.pid)],JSON.stringify(p)).done;assert.equal(result.code,0,result.err);const lease=JSON.parse(result.out);leases.add(lease.lease);read();return lease;}
 const release=token=>invoke(['release',state,key,token]).done;
 const message=(text,stream=false)=>({model:id,max_tokens:32,messages:[{role:'user',content:text}],stream});
 function request(endpoint,text,stream=false){
   const body=JSON.stringify(message(text,stream)),out={status:null,closed:false,ended:false,text:''};
   out.result=new Promise((resolve,reject)=>{const req=http.request(endpoint+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
    out.status=res.statusCode;res.setEncoding('utf8');res.on('data',c=>out.text+=c);res.on('end',()=>{out.ended=true;resolve(out);});res.on('close',()=>out.closed=true);res.on('error',reject);
   });out.req=req;clients.add(req);req.on('error',reject);req.on('close',()=>{out.closed=true;clients.delete(req);});req.end(body);});out.result.catch(()=>{});return out;
 }
 async function start({sync=false}={}){
   const n=launches.length,capture=path.join(dir,'client-'+n+'.json'),stop=path.join(dir,'client-'+n+'.stop'),client=path.join(dir,'claude-'+n);
   fs.writeFileSync(client,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({url:process.env.ANTHROPIC_BASE_URL,pid:process.pid}));const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(stop)})){clearInterval(t);}},15);`,{mode:0o700});
   const proc=child(process.env.TEST_SHELL||'sh',[path.join(root,'bin/crouter'),provider,'--model',id,'--once',...(sync?['-p']:[])],{...env,CLAUDE_BIN:client});
   const row={proc,capture,stop};launches.push(row);
   await until(()=>fs.existsSync(capture),`real dispatcher did not open: ${proc.errors()}`,12000);
   row.url=JSON.parse(fs.readFileSync(capture,'utf8')).url;
   // The real launcher publishes before a cold model is ready. Wait for the
   // exact readiness and a warm request rather than treating frontend as proof.
   await until(()=>{try{return read().phase==='ready'&&read().leases.length>=n+1;}catch{return false;}},'runtime did not publish its lease',12000);
   row.token=read().leases.at(-1).token;leases.add(row.token);
   const response=await request(row.url,'warm').result;assert.equal(response.status,200,response.text);assert.match(response.text,/owned/);return row;
 }
 async function foreign(listener,record){
   const calls=[];const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    calls.push({url:req.url,body});res.setHeader('content-type','application/json');
    if(listener===adapterPort&&req.url==='/health')return res.end(JSON.stringify({service:'crouter-mlx-anthropic-adapter',model:id,upstream:'127.0.0.1:'+nativePort,upstream_model:backend==='mlx-vlm'?source:id,inherit_defaults:true}));
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:backend==='mlx-vlm'?source:id}]}));
    if(req.url==='/health')return res.end(JSON.stringify(backend==='mlx-vlm'?{status:'healthy',loaded_model:source,effective_context_limit:8192}:{status:'ok'}));
    if(req.url==='/props')return res.end(JSON.stringify({model_path:source,default_generation_settings:{n_ctx:8192}}));
    if(req.url==='/status')return res.end(JSON.stringify({ready:true,instance:{id:record.instance,pid:record.native.pid,model:id},memory_plan:{model:{model_name:source}},maximum_context_tokens:8192}));
    if(listener===adapterPort||backend==='splash')return res.end(JSON.stringify({foreign:true,body}));
    res.end(JSON.stringify({choices:[{message:{content:'foreign-completion'},finish_reason:'stop'}]}));
   });});foreigns.push(server);server.listen(listener,'127.0.0.1');await once(server,'listening');return {calls,server};
 }
 async function detachNative(){fs.writeFileSync(detached,'1');await until(()=>fs.existsSync(closed),'native did not relinquish its listener');}
 async function restoreNative(){fs.writeFileSync(restore,'1');await until(()=>fs.existsSync(restored),'native did not restore');}
 async function kill(record){if(live(record))process.kill(record.pid,'SIGTERM');await until(()=>!live(record),'fixture child did not exit');}
 t.after(async()=>{
   for(const req of clients)req.destroy();for(const row of launches)fs.writeFileSync(row.stop,'1');
   for(const s of foreigns)if(s.listening){s.closeAllConnections();await new Promise(r=>s.close(r));}
   // Only known synthetic births may be signalled, including failed readiness.
   try{read();}catch{}if(!knownNative)try{knownNative=JSON.parse(fs.readFileSync(started,'utf8'));}catch{}
   if(knownNative)await kill(knownNative);if(knownAdapter)await kill(knownAdapter);
   for(const row of launches){await row.proc.done;}
   for(const token of leases)await release(token);
   for(const task of tasks)await task.done;
   fs.rmSync(dir,{recursive:true,force:true});
 });
 return {dir,env,state,p,key,file,url,id,nativePort,adapterPort,read,invoke,acquire,release,request,start,foreign,detachNative,restoreNative,kill,hits,streamClosed};
}
const scenario=(name,body)=>test(name,{timeout:35000},body);
for(const [provider,backend] of [['mlx-vlm','mlx-vlm'],['llama-cpp','llama-cpp'],['splash','splash'],['bonsai','mlx-vlm']])scenario(`${provider} readiness cannot reuse a live PID whose actual listener was replaced`,async t=>{
 const f=await fixture(t,provider,backend),lease=await f.acquire(),record=f.read(),before=fs.readFileSync(f.file);await f.detachNative();
 const foreign=await f.foreign(f.nativePort,record);const result=await f.invoke(['acquire',f.state,String(process.pid)],JSON.stringify(f.p)).done;
 assert.notEqual(result.code,0,'a replacement self-reported the expected native ownership and minted a lease');assert.deepEqual(foreign.calls,[],'foreign listener received HTTP metadata requests');assert.deepEqual(fs.readFileSync(f.file),before);assert.equal(live(record.native),true);
 foreign.server.closeAllConnections();await new Promise(r=>foreign.server.close(r));await f.restoreNative();assert.equal((await f.release(lease.lease)).code,0);
});
scenario('actual registry-backed adapter checks native TCP ownership on every inference, while retaining synchronous direct URL',async t=>{
 const f=await fixture(t),launched=await f.start({sync:true}),r=f.read();assert.equal(launched.url,f.url);
 await f.detachNative();const foreign=await f.foreign(f.nativePort,r),reply=await f.request(launched.url,'synthetic-private-foreign').result;
 assert.equal(reply.status,503,reply.text);assert.deepEqual(foreign.calls,[],'adapter attached an HTTP writer to the replacement native');
 foreign.server.closeAllConnections();await new Promise(r=>foreign.server.close(r));await f.restoreNative();assert.match((await f.request(launched.url,'restored').result).text,/owned-completion/);
});
scenario('actual interactive registered gate will not forward to replacement adapter after exact native pair exits',async t=>{
 const f=await fixture(t,'llama-cpp'),launched=await f.start(),record=f.read();assert.notEqual(launched.url,f.url);await f.kill(record.adapter);
 const foreign=await f.foreign(f.adapterPort,record),reply=await f.request(launched.url,'synthetic-private-after-adapter').result;
 assert.equal(reply.status,503,reply.text);assert.deepEqual(foreign.calls,[]);
});
scenario('actual registered Splash interactive gate revokes active own stream while sibling lease remains usable',async t=>{
 const f=await fixture(t,'splash'),a=await f.start(),b=await f.start(),record=f.read();assert.notEqual(a.token,b.token);assert.equal(record.leases.length,2);
 const hold=f.request(a.url,'held-own',true);await until(()=>hold.text.includes('message_start'),'native stream did not reach gate');
 assert.equal((await f.release(a.token)).code,0);await until(()=>hold.closed,'revoking exact own lease did not interrupt the committed stream',4000);assert.equal(hold.ended,false);
 assert.equal((await f.request(a.url,'revoked').result).status,503);assert.match((await f.request(b.url,'sibling').result).text,/owned/);assert.equal(f.read().leases[0].token,b.token);assert.equal(live(record.native),true);
});

scenario('registry-backed adapter rejects a sealed ready record without a live lease, then serves restored legitimate state',async t=>{
 const f=await fixture(t),lease=await f.acquire(),record=f.read(),before=fs.existsSync(f.hits)?fs.readFileSync(f.hits):Buffer.alloc(0);
 writeRecord(f.file,{...record,leases:[]});
 const reply=await f.request(f.url,'synthetic-invalid-lease',true).result;assert.equal(reply.status,503,reply.text);
 assert.deepEqual(fs.existsSync(f.hits)?fs.readFileSync(f.hits):Buffer.alloc(0),before);
 writeRecord(f.file,record);assert.match((await f.request(f.url,'restored-lease').result).text,/owned-completion/);assert.equal((await f.release(lease.lease)).code,0);
});
scenario('registered MLX gate revocation closes the actual adapter/native SSE chain without stopping sibling',async t=>{
 const f=await fixture(t),a=await f.start(),b=await f.start(),record=f.read();assert.notEqual(a.token,b.token);assert.equal(record.leases.length,2);
 const hold=f.request(a.url,'held-own-mlx',true);await until(()=>hold.text.includes('owned-stream'),'adapter SSE did not reach waiting gate');
 assert.equal((await f.release(a.token)).code,0);await until(()=>hold.closed,'revoked gate did not release its response',4000);
 await until(()=>fs.existsSync(f.streamClosed)&&fs.readFileSync(f.streamClosed,'utf8').includes('held-own-mlx'),'revoked gate did not close the actual native stream',4000);
 assert.equal(hold.ended,false);assert.equal((await f.request(a.url,'revoked-mlx').result).status,503);
 assert.match((await f.request(b.url,'sibling-mlx').result).text,/owned-completion/);assert.equal(f.read().leases[0].token,b.token);assert.equal(live(record.native),true);assert.equal(live(record.adapter),true);
});
