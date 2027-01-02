'use strict';
// Actual CLI, native mock processes, adapter and wait gate. The preset's
// ports are used only after verifying that all relevant listeners are free.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events'),{test}=require('node:test');
const {identity,alive,sameBirth}=require('../lib/session-process.js');
const ROOT=path.resolve(__dirname,'..'),shell=process.env.TEST_SHELL||'sh';
const cases={
 'bonsai':{port:8081,adapter:11439,model:'ternary-bonsai-2.5-27b',context:262144},
 'mlx-vlm':{port:8082,adapter:11440,model:'inkling-2-mini:latest',context:1048576},
 'llama-cpp':{port:8085,adapter:11441,model:'inkling-2-mini-unbound-v3',context:524288},
};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
async function until(fn,message,ms=12000){const end=Date.now()+ms;while(!fn()){assert.ok(Date.now()<end,message);await pause(20);}}
function child(cmd,args,env){
 const c=spawn(cmd,args,{env,stdio:['ignore','pipe','pipe']});let out='',err='',finished=null;
 c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);
 c.done=new Promise(resolve=>c.once('close',(code,signal)=>resolve(finished={code,signal,out,err})));
 c.finished=()=>finished;c.errors=()=>err;return c;
}
function free(port){return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(port,'127.0.0.1',()=>s.close(error=>error?reject(error):resolve()));});}
function listener(port){try{const p=execFileSync('lsof',['-nP','-t','-i4TCP@127.0.0.1:'+port,'-sTCP:LISTEN'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().split(/\s+/).map(Number);if(p.length===1&&p[0]>1)return identity(p[0]);}catch{}return null;}
function live(r){const c=r&&identity(r.pid);return alive(c)&&sameBirth(r,c);}
function killKnown(r){if(live(r))try{process.kill(r.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')throw error;}}
async function fixture(t,provider,{gguf=false,nativeHost='127.0.0.1'}={}){
 const p=cases[provider],dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-legacy-native-')),home=path.join(dir,'home'),runtime=path.join(dir,'runtime with spaces');
 fs.mkdirSync(home,{recursive:true});fs.mkdirSync(runtime,{recursive:true});
 const source=provider==='bonsai'?path.join(runtime,'models','Ternary-Bonsai-2.5-27B-mlx-2bit'):provider==='mlx-vlm'?path.join(runtime,'model'):path.join(runtime,'weights.gguf');
 const modelPath=provider==='bonsai'&&gguf?path.join(runtime,'weights.gguf'):source;
 const isGguf=gguf||provider==='llama-cpp';
 if(isGguf)fs.writeFileSync(modelPath,'synthetic gguf');else fs.mkdirSync(modelPath,{recursive:true});
 const capture=path.join(dir,'client.json'),exit=path.join(dir,'client.stop'),started=path.join(dir,'starter.pid'),detach=path.join(dir,'detach'),down=path.join(dir,'down'),restore=path.join(dir,'restore'),restored=path.join(dir,'restored'),hits=path.join(dir,'hits'),closed=path.join(dir,'closed');
 const children=[],clients=new Set(),known=[],foreigns=[];let launcher,cli;
 t.after(async()=>{
   for(const req of clients)req.destroy();fs.writeFileSync(exit,'1');
   for(const s of foreigns){s.closeAllConnections();if(s.listening)await new Promise(r=>s.close(r));}
   if(cli&&!cli.finished()){await Promise.race([cli.done,pause(3000)]);if(!cli.finished())cli.kill('SIGTERM');}
   for(const r of known)killKnown(r);
   for(const c of children){if(!c.finished())c.kill('SIGTERM');await c.done;}
   if(cli)await cli.done;
   fs.rmSync(dir,{recursive:true,force:true});
 });
 // Never talk to an actual listener on a preset port.
 await free(p.port);await free(p.adapter);
 const nativeScript=path.join(dir,'native.js');
 fs.writeFileSync(nativeScript,`
 const fs=require('node:fs'),http=require('node:http');
 const known=${JSON.stringify({p,modelPath,isGguf,hits,detach,down,restore,restored,closed,nativeHost})}, {p,modelPath,isGguf,hits,detach,down,restore,restored,closed,nativeHost}=known;
 const server=http.createServer((req,res)=>{
   res.setHeader('content-type','application/json');
   if(req.url==='/health')return res.end(JSON.stringify(isGguf?{status:'ok'}:{status:'healthy',model_ready:true,loaded_model:modelPath}));
   if(req.url==='/props')return res.end(JSON.stringify({model_path:modelPath,default_generation_settings:{n_ctx:p.context}}));
   if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:isGguf?p.model:modelPath}]}));
   let body='';req.on('data',c=>body+=c);req.on('end',()=>{fs.appendFileSync(hits,body+'\\n');const packet=JSON.parse(body);
   if(packet.stream){res.once('close',()=>fs.appendFileSync(closed,body+'\\n'));res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:'owned-stream'},finish_reason:null}]})+'\\n\\n');return;}
   res.end(JSON.stringify({choices:[{message:{content:'owned-native'},finish_reason:'stop'}]}));});
 });
 let closing=false,waiting=false;
 server.listen(p.port,nativeHost,()=>process.stdout.write('ready\\n'));
 setInterval(()=>{if(!closing&&fs.existsSync(detach)){closing=true;server.closeAllConnections();server.close(()=>{waiting=true;fs.writeFileSync(down,'1');});}
 if(waiting&&fs.existsSync(restore)){waiting=false;fs.rmSync(detach,{force:true});server.listen(p.port,nativeHost,()=>{closing=false;fs.writeFileSync(restored,'1');});}},20);
 process.on('SIGTERM',()=>{server.closeAllConnections();process.exit(0);});`);
 const plan=JSON.stringify({model_path:modelPath,alias:p.model,context_tokens:p.context});
 const starter=path.join(dir,'hold.js');fs.writeFileSync(starter,`require('fs').writeFileSync(${JSON.stringify(started)},String(process.pid));setInterval(()=>{},1000);`);
 function wrapper(file,script){
   fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'#!/bin/sh\nif [ "${1:-}" = --check ]; then printf "%s" '+quote(plan)+'; exit 0; fi\nexec '+quote(process.execPath)+' '+quote(script)+'\n',{mode:0o700});
 }
 launcher=provider==='bonsai'?path.join(runtime,'scripts',gguf?'start_bonsai25_agent_server.sh':'start_mlx_server.sh'):path.join(runtime,'start-server.sh');wrapper(launcher,starter);
 const client=path.join(dir,'claude');fs.writeFileSync(client,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({url:process.env.ANTHROPIC_BASE_URL,model:process.env.ANTHROPIC_MODEL}));const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(exit)}))clearInterval(t);},20);\n`,{mode:0o700});
 const env={PATH:process.env.PATH,HOME:home,XDG_CONFIG_HOME:path.join(home,'config'),XDG_STATE_HOME:path.join(home,'state'),XDG_CACHE_HOME:path.join(home,'cache'),LANG:'C',TMPDIR:dir,CLAUDE_BIN:client,CROUTER_PROVIDER_ASSETS:'0',NODE_BIN:process.execPath,
   BONSAI_DEMO_DIR:runtime,INKLING_MLX_RUNTIME_DIR:runtime,INKLING_UNBOUND_RUNTIME_DIR:runtime};
 async function native(){const c=child(process.execPath,[nativeScript],env);children.push(c);await until(()=>{try{return Number(execFileSync('lsof',['-nP','-t','-iTCP:'+p.port,'-sTCP:LISTEN'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim())===c.pid;}catch{return false;}},'fixture native did not listen: '+c.errors());return c;}
 function launch(sync){cli=child(shell,[path.join(ROOT,'bin/crouter'),provider,'--once',...(sync?['-p']:[])],env);return cli;}
 async function ready(){await until(()=>fs.existsSync(capture)||cli.finished(),'CLI did not open: '+cli.errors());assert.ok(fs.existsSync(capture),cli.errors());const row=JSON.parse(fs.readFileSync(capture));assert.equal(row.model,p.model);return row.url;}
 function request(url,text,stream=false){
   const state={text:'',status:null,closed:false,ended:false};const body=JSON.stringify({model:p.model,max_tokens:16,messages:[{role:'user',content:text}],stream});
   state.result=new Promise((resolve,reject)=>{const req=http.request(url+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{state.status=res.statusCode;res.on('data',chunk=>state.text+=chunk);res.on('end',()=>{state.ended=true;resolve(state);});res.on('close',()=>state.closed=true);res.on('error',reject);});state.req=req;clients.add(req);req.on('error',reject);req.on('close',()=>{clients.delete(req);state.closed=true;});req.end(body);});state.result.catch(()=>{});return state;
 }
 async function replaced(port){
   const calls=[],server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{calls.push({url:req.url,body});
    if(req.url==='/health')return res.end(JSON.stringify(port===p.adapter?{service:'crouter-mlx-anthropic-adapter',model:p.model,upstream:'127.0.0.1:'+p.port,upstream_model:isGguf?p.model:modelPath,inherit_defaults:true}:isGguf?{status:'ok'}:{status:'healthy',model_ready:true,loaded_model:modelPath}));
    if(req.url==='/props')return res.end(JSON.stringify({model_path:modelPath,default_generation_settings:{n_ctx:p.context}}));
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:isGguf?p.model:modelPath}]}));
    res.end(JSON.stringify(port===p.adapter?{foreign:true}:{choices:[{message:{content:'foreign-native'},finish_reason:'stop'}]}));});});
   foreigns.push(server);server.listen(port,'127.0.0.1');await once(server,'listening');return {server,calls};
 }
 async function rememberAdapter(){
   await until(()=>!!listener(p.adapter),'adapter did not listen: '+cli.errors());const r=listener(p.adapter);
   assert.ok(r.parent===cli.pid||identity(r.parent)?.parent===cli.pid,'adapter is not a fixture CLI child');known.push(r);return r;
 }
 async function standaloneAdapter(){
   const c=child(process.execPath,[path.join(ROOT,'lib/anthropic-openai-proxy.mjs')],{...env,MLX_PROXY_PORT:String(p.adapter),MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(p.port),MLX_MODEL:p.model,MLX_UPSTREAM_MODEL:isGguf?p.model:modelPath,MLX_INHERIT_DEFAULTS:'1'});children.push(c);await until(()=>listener(p.adapter)?.pid===c.pid,'standalone adapter did not listen: '+c.errors());return c;
 }
 function holdAdapter(){
   const bin=path.join(dir,'bin');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'nohup'),'#!/bin/sh\n[ "$1" = node ] || exit 97\nexec '+quote(process.execPath)+' '+quote(starter)+'\n',{mode:0o700});env.PATH=bin+path.delimiter+env.PATH;
 }
 async function relinquish(){fs.writeFileSync(detach,'1');await until(()=>fs.existsSync(down),'native did not detach');}
 async function reinstate(){fs.writeFileSync(restore,'1');await until(()=>fs.existsSync(restored),'native did not restore');}
 return {p,env,started,launcher,native,launch,ready,request,replaced,rememberAdapter,relinquish,reinstate,exit,capture,hits,closed,known,wrapper,nativeScript,standaloneAdapter,holdAdapter};
}
const scenario=(name,body)=>test(name,{timeout:30000},body);
for(const [provider,gguf] of [['bonsai',false],['bonsai',true],['mlx-vlm',false],['llama-cpp',true]])scenario(provider+(gguf?' GGUF':' MLX')+' preset binds every actual native inference connection to the verified process',async t=>{
 const f=await fixture(t,provider,{gguf});const native=await f.native();const c=f.launch(true),url=await f.ready();assert.equal(url,'http://127.0.0.1:'+f.p.adapter);
 await f.rememberAdapter();assert.match((await f.request(url,'warm').result).text,/owned-native/);
 await f.relinquish();const foreign=await f.replaced(f.p.port);const reply=await f.request(url,'synthetic-private-native').result;
 assert.equal(reply.status,503,reply.text);assert.deepEqual(foreign.calls,[]);assert.equal(native.finished(),null);
 foreign.server.closeAllConnections();await new Promise(r=>foreign.server.close(r));await f.reinstate();assert.match((await f.request(url,'restored').result).text,/owned-native/);
 fs.writeFileSync(f.exit,'1');assert.equal((await c.done).code,0);assert.equal(native.finished(),null,'external native became owned');
});
for(const provider of ['bonsai','mlx-vlm','llama-cpp'])scenario(provider+' interactive gate pins the ready adapter, not its reusable port',async t=>{
 const f=await fixture(t,provider);await f.native();const c=f.launch(false),url=await f.ready();assert.notEqual(url,'http://127.0.0.1:'+f.p.adapter);
 assert.match((await f.request(url,'warm').result).text,/owned-native/);const a=await f.rememberAdapter();killKnown(a);await until(()=>!live(a),'owned adapter did not exit');
 const foreign=await f.replaced(f.p.adapter),reply=await f.request(url,'synthetic-private-adapter').result;
 assert.equal(reply.status,503,reply.text);assert.deepEqual(foreign.calls,[]);
 fs.writeFileSync(f.exit,'1');assert.equal((await c.done).code,0);
});
scenario('a just-spawned legacy native launcher cannot adopt a competing listener as its own',async t=>{
 const f=await fixture(t,'mlx-vlm');const c=f.launch(true);await until(()=>fs.existsSync(f.started)||c.finished(),'native launcher not started');assert.ok(fs.existsSync(f.started),c.errors());
 const own=identity(Number(fs.readFileSync(f.started,'utf8')));assert.ok(alive(own));f.known.push(own);
 const contender=await f.replaced(f.p.port);
 await until(()=>fs.existsSync(f.capture)||c.finished(),'occupied native startup did not terminate',12000);
 assert.equal(fs.existsSync(f.capture),false,'CLI adopted a competing listener in place of its own child');
 assert.notEqual((await c.done).code,0);assert.deepEqual(contender.calls,[],'competitor received an HTTP probe for an owned launch');assert.equal(contender.server.listening,true);
 await until(()=>!live(own),'failed owned launcher was not reaped');
});

for(const provider of ['mlx-vlm','llama-cpp'])scenario(provider+' can borrow a genuinely compatible older standalone adapter without owning its lifetime',async t=>{
 const f=await fixture(t,provider),native=await f.native(),adapter=await f.standaloneAdapter();
 const c=f.launch(true),url=await f.ready();assert.equal(url,'http://127.0.0.1:'+f.p.adapter);
 assert.match((await f.request(url,'old-compatible').result).text,/owned-native/);
 fs.writeFileSync(f.exit,'1');const result=await c.done;assert.equal(result.code,0,result.err);
 assert.equal(native.finished(),null);assert.equal(adapter.finished(),null);
 assert.match((await f.request(url,'after-borrower-exit').result).text,/owned-native/);
});
scenario('new interactive borrower checks an older standalone adapter and its native endpoint without upgrading or stopping them',async t=>{
 const f=await fixture(t,'mlx-vlm'),native=await f.native(),adapter=await f.standaloneAdapter();
 const c=f.launch(false),url=await f.ready();assert.notEqual(url,'http://127.0.0.1:'+f.p.adapter);
 assert.match((await f.request(url,'old-compatible').result).text,/owned-native/);
 await f.relinquish();const foreign=await f.replaced(f.p.port);
 const reply=await f.request(url,'old-borrower-replacement').result;
 assert.equal(reply.status,503,reply.text);assert.deepEqual(foreign.calls,[]);
 foreign.server.closeAllConnections();await new Promise(r=>foreign.server.close(r));await f.reinstate();
 assert.match((await f.request(url,'old-restored').result).text,/owned-native/);
 fs.writeFileSync(f.exit,'1');assert.equal((await c.done).code,0);
 assert.equal(native.finished(),null);assert.equal(adapter.finished(),null);
});
scenario('managed native streaming retains cancellation and sibling completion semantics',async t=>{
 const f=await fixture(t,'bonsai'),native=await f.native();const c=f.launch(true),url=await f.ready();await f.rememberAdapter();
 const held=f.request(url,'cancel-exact-stream',true);await until(()=>held.text.includes('owned-stream'),'native stream did not arrive');
 assert.match((await f.request(url,'independent-completion').result).text,/owned-native/);
 held.req.destroy();await until(()=>fs.existsSync(f.closed)&&fs.readFileSync(f.closed,'utf8').includes('cancel-exact-stream'),'cancel did not close actual native stream');
 assert.equal(native.finished(),null);assert.match((await f.request(url,'after-cancel').result).text,/owned-native/);
 fs.writeFileSync(f.exit,'1');assert.equal((await c.done).code,0);
});
for(const provider of ['mlx-vlm','llama-cpp'])scenario(provider+' cold adapter launch cannot borrow a competing healthy listener in place of its child',async t=>{
 const f=await fixture(t,provider);await f.native();f.holdAdapter();const c=f.launch(true);
 await until(()=>fs.existsSync(f.started)||c.finished(),'adapter launcher not started');assert.ok(fs.existsSync(f.started),c.errors());
 const own=identity(Number(fs.readFileSync(f.started,'utf8')));assert.ok(alive(own));assert.equal(own.parent,c.pid);f.known.push(own);
 const contender=await f.replaced(f.p.adapter);
 await until(()=>fs.existsSync(f.capture)||c.finished(),'occupied adapter startup did not terminate');
 assert.equal(fs.existsSync(f.capture),false,'CLI adopted a competing adapter in place of its own child');
 assert.notEqual((await c.done).code,0);assert.deepEqual(contender.calls,[],'competitor received an HTTP health probe for an owned launch');assert.equal(contender.server.listening,true);
 await until(()=>!live(own),'failed owned adapter launcher was not reaped');
});

for(const nativeHost of ['0.0.0.0','::'])scenario('legal '+nativeHost+' native listener is verified on its accepted IPv4 loopback connection',async t=>{
 // IPv6 may not be enabled in a runner. Treat an unavailable address family
 // as an explicit skip, not a silently unexecuted preset check.
 if(nativeHost==='::'){
   const check=net.createServer();try{await new Promise((resolve,reject)=>{check.once('error',reject);check.listen(0,'::',resolve);});}
   catch(error){if(['EAFNOSUPPORT','EADDRNOTAVAIL'].includes(error.code)){t.skip('IPv6 unavailable');return;}throw error;}
   await new Promise(r=>check.close(r));
 }
 const f=await fixture(t,'mlx-vlm',{nativeHost}),native=await f.native();const c=f.launch(true),url=await f.ready();
 await f.rememberAdapter();assert.match((await f.request(url,'wildcard-real-peer').result).text,/owned-native/);
 fs.writeFileSync(f.exit,'1');assert.equal((await c.done).code,0);assert.equal(native.finished(),null);
});
for(const operation of ['listener','native'])scenario('failed '+operation+' helper cannot authorize a cold native launch',async t=>{
 const f=await fixture(t,'mlx-vlm'),file=path.join(f.env.TMPDIR,'node-with-failed-inspection');
 fs.writeFileSync(file,'#!/bin/sh\ncase "${1:-}:${2:-}" in */legacy-local-runtime.js:'+operation+') exit 1 ;; esac\nexec '+quote(process.execPath)+' "$@"\n',{mode:0o700});
 f.env.NODE_BIN=file;const c=f.launch(true);
 await until(()=>fs.existsSync(f.started)||c.finished(),'failed inspection did not resolve cold startup');
 if(fs.existsSync(f.started)){const r=identity(Number(fs.readFileSync(f.started,'utf8')));if(r?.parent===c.pid)f.known.push(r);}
 assert.equal(fs.existsSync(f.started),false,'a generic helper failure authorized starting the native launcher');
 assert.notEqual((await c.done).code,0);
});
for(const [provider,gguf] of [['bonsai',false],['bonsai',true],['mlx-vlm',false],['llama-cpp',true]])scenario(provider+(gguf?' GGUF':' MLX')+' successful cold exec-chain launch owns and reaps exactly its native and adapter',async t=>{
 const f=await fixture(t,provider,{gguf});f.wrapper(f.launcher,f.nativeScript);
 const c=f.launch(true),url=await f.ready();assert.equal(url,'http://127.0.0.1:'+f.p.adapter);
 const native=listener(f.p.port);assert.ok(native&&native.parent===c.pid,'native listener did not remain the exact launched exec-chain child');f.known.push(native);
 const adapter=await f.rememberAdapter();assert.match((await f.request(url,'cold-owned-success').result).text,/owned-native/);
 fs.writeFileSync(f.exit,'1');assert.equal((await c.done).code,0);
 await until(()=>!live(native)&&!live(adapter),'owned cold pair was not reaped');
});
