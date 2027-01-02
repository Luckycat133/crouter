'use strict';
// Actual crouter launcher, loopback-only Songe/Splash and private client
// fixtures. No installed models, learning service or external endpoint.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),net=require('node:net'),assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),shell=process.env.TEST_SHELL||'sh';
const raw='hauhau/qwen3.6-35b-a3b',alias='songe/qwen3.6-35b-a3b';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
function birth(pid){try{const s=execFileSync('ps',['-p',String(pid),'-o','stat=','-o','lstart='],{encoding:'utf8',stdio:['ignore','pipe','ignore'],env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim(),m=/^(\S+)\s+(.+)$/.exec(s);return m&&!m[1].startsWith('Z')?m[2].trim():null;}catch{return null;}}
const alive=(pid,stamp)=>Boolean(stamp&&birth(pid)===stamp);
async function until(check,message,ms=7000){const end=Date.now()+ms;while(Date.now()<end){const v=check();if(v)return v;await pause(20);}throw Error(message);}
const port=()=>new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
function listen(server,p=0,host='127.0.0.1'){return new Promise((resolve,reject)=>{const fail=error=>reject(error);server.once('error',fail);server.listen(p,host,()=>{server.removeListener('error',fail);resolve(server.address().port);});});}
async function bindAfterExit(server,p){const deadline=Date.now()+5000;while(true){try{return await listen(server,p);}catch(error){if(error.code!=='EADDRINUSE'||Date.now()>=deadline)throw error;await pause(20);}}}
function get(url){return new Promise((resolve,reject)=>http.get(url,res=>{res.resume();res.on('end',()=>resolve(res.statusCode));}).on('error',reject));}
function request(url,model=raw){return new Promise((resolve,reject)=>{const r=http.request(url+'/v1/messages',{method:'POST',headers:{'content-type':'application/json'}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,body}));});r.on('error',reject);r.end(JSON.stringify({model,max_tokens:5,messages:[{role:'user',content:'fixture only'}]}));});}
function child(command,args,env){const p=spawn(command,args,{env,stdio:['ignore','pipe','pipe']});let out='',err='',result;p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);const done=new Promise((resolve,reject)=>{p.once('error',reject);p.once('close',(code,signal)=>{result={code,signal,out,err};resolve(result);});});return {p,done,result:()=>result};}
async function fixture(body,options={}){
 const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-songe-lifecycle-'))),home=path.join(tmp,'home'),target=path.join(tmp,'target'),draft=path.join(tmp,'draft'),nativeLog=path.join(tmp,'native.jsonl'),state=path.join(tmp,'native-state'),capture=path.join(tmp,'client.json'),clientLog=path.join(tmp,'clients.jsonl'),adapterPid=path.join(tmp,'adapter-pid'),allowNative=path.join(tmp,'allow-native'),readyAudit=path.join(tmp,'ready-audit.json');
 for(const d of [home,target,draft])fs.mkdirSync(d);
 const calls=[],children=new Set(),owned=new Map(),servers=[];
 const selected=options.nativeModel??raw,publicId=options.publicAlias??alias;
 let serviceCount=0,versionCount=0,foreignHits=0,replacement;const closedStreams=[];
 const replacementHits=path.join(tmp,'replacement.jsonl'),replacementReady=path.join(tmp,'replacement-ready');
 async function replaceSonge(){
  if(replacement)throw Error('duplicate fixture replacement');
  // Close the original listening socket but leave its process and any
  // response already in flight alive. A separate process takes only our
  // private ephemeral port and can repeat the original installation JSON.
  server.close();if(!options.replaceDuringMetadata)server.closeAllConnections();
  const script=`const fs=require('node:fs'),http=require('node:http');const server=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{fs.appendFileSync(${JSON.stringify(replacementHits)},JSON.stringify({route:req.url,body})+'\\n');res.setHeader('connection','close');res.setHeader('content-type','application/json');if(req.url==='/api/state?service=1')return res.end(JSON.stringify({schema:1,service_running:true,service_version:'fixture',installation_id:'installation'}));if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:${JSON.stringify(publicId)},root:${JSON.stringify(selected)},context_length:262144}]}));if(req.url==='/api/state?view=cycle')return res.end(JSON.stringify({models:[{id:${JSON.stringify(publicId)},version:null}]}));res.end(JSON.stringify({choices:[{message:{content:'FOREIGN'},finish_reason:'stop'}]}));});});server.listen(${songePort},'127.0.0.1',()=>fs.writeFileSync(${JSON.stringify(replacementReady)},String(process.pid)));process.on('SIGTERM',()=>{server.closeAllConnections();server.close(()=>process.exit(0));});`;
  replacement=child(process.execPath,['-e',script],{PATH:process.env.PATH,HOME:home,TMPDIR:tmp});children.add(replacement.p);
  await until(()=>fs.existsSync(replacementReady)||replacement.result(),'replacement listener failed to start');
  assert.equal(replacement.result(),undefined,'replacement process failed');
 }
 const replacementRows=()=>fs.existsSync(replacementHits)?fs.readFileSync(replacementHits,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
 async function restoreSonge(){assert.ok(replacement);replacement.p.kill('SIGTERM');await replacement.done;await bindAfterExit(server,songePort);}

 const server=http.createServer((req,res)=>{
  calls.push(req.url);res.setHeader('content-type','application/json');
  if(req.url==='/api/state?service=1'){
   serviceCount++;if(options.serviceRedirect)res.statusCode=302;
   const payload=JSON.stringify({schema:1,service_running:true,service_version:'fixture',installation_id:options.installChange?'installation-'+serviceCount:'installation',...(options.oversizeService?{padding:'x'.repeat(3*1024*1024)}:{})});
   if(options.replaceDuringMetadata&&serviceCount===1){res.setHeader('connection','close');return replaceSonge().then(()=>res.end(payload),error=>{res.destroy(error);});}
   return res.end(payload);
  }
  if(req.url==='/v1/models')return res.end(JSON.stringify({data:options.catalog??[{id:publicId,root:selected,context_length:options.context??262144}]}));
  if(req.url==='/api/state?view=cycle'){
   versionCount++;
   if(options.version404){res.statusCode=404;return res.end('{}');}
   if(options.versionRedirect){res.statusCode=302;res.setHeader('location','/redirected');return res.end('{}');}
   const versions=options.versions??[{id:publicId,version:{kind:'base',id:'base'}}];
   if(options.flipVersion&&fs.existsSync(nativeLog))return res.end(JSON.stringify({models:[{id:publicId,version:{kind:'mlx-adapter',id:'learned'}}]}));
   return res.end(JSON.stringify({models:versions}));
  }
  if(req.url==='/redirected')return res.end(JSON.stringify({models:[{id:publicId,version:{kind:'base',id:'base'}}]}));
  if(req.url==='/v1/chat/completions'){let s='';req.on('data',c=>s+=c);return req.on('end',()=>{
   const body=JSON.parse(s);calls.push({completion:body});
   if(body.stream===true&&options.stream){
    res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:'held-songe-stream'},finish_reason:null}]})+'\n\n');
    res.once('close',()=>closedStreams.push(body));return;
   }
   res.end(JSON.stringify({id:'fixture',model:publicId,choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1}}));
  });}
  res.statusCode=404;res.end('{}');
 });
 servers.push(server);const songePort=await listen(server);
 let nativePort=selected==='splash/qwen4-35b-a3b'?11577:11571;
 if(options.bound){
  if(options.customPort)nativePort=await port();
  else{const probe=net.createServer();await listen(probe,nativePort);await new Promise(r=>probe.close(r));}
 }
 const native=path.join(tmp,'native.cjs'),binary=path.join(tmp,'fake-splash');
 fs.writeFileSync(native,`const fs=require('node:fs'),http=require('node:http'),{execFileSync}=require('node:child_process');const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();fs.appendFileSync(${JSON.stringify(nativeLog)},JSON.stringify({pid:process.pid,stamp})+'\\n');const a=process.argv.slice(2),arg=k=>a[a.indexOf(k)+1],model=arg('--model'),target=arg('--model-dir');const server=http.createServer((req,res)=>{if(req.url==='/status')return res.end(JSON.stringify({ready:true,instance:{id:'fixture-'+process.pid,pid:process.pid,model},maximum_context_tokens:262144,memory_plan:{model:{model_name:target}}}));if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:model}]}));res.end('{}');});const launch=()=>server.listen(Number(arg('--port')),'127.0.0.1');${options.holdNative?"const wait=setInterval(()=>{if(fs.existsSync("+JSON.stringify(allowNative)+")){clearInterval(wait);launch();}},20);":'launch();'}`);
 fs.writeFileSync(binary,'#!/bin/sh\nexec '+quote(process.execPath)+' '+quote(native)+' "$@"\n',{mode:0o755});
 const claude=path.join(tmp,'claude');fs.writeFileSync(claude,`#!${process.execPath}\nconst fs=require('node:fs'),http=require('node:http'),{execFileSync}=require('node:child_process');const stamp=execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim();const row={pid:process.pid,stamp,base:process.env.ANTHROPIC_BASE_URL,context:process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS||null};const req=http.request(row.base+'/v1/messages',{method:'POST',headers:{'content-type':'application/json'}},res=>{let s='';res.on('data',c=>s+=c);res.on('end',()=>{const result={...row,status:res.statusCode,body:JSON.parse(s)};fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(result));fs.appendFileSync(${JSON.stringify(clientLog)},JSON.stringify(result)+'\\n');${options.holdClient?'setInterval(()=>{},1000);':''}});});req.on('error',e=>{console.error(e.message);process.exitCode=3;});req.end(JSON.stringify({model:${JSON.stringify(options.wrongModel?'wrong/model':selected)},max_tokens:5,messages:[{role:'user',content:'fixture only'}]}));`,{mode:0o755});
 const config=path.join(tmp,'songe.toml');fs.writeFileSync(config,`upstream_url = "http://127.0.0.1:${nativePort}/v1"\nbase_identifier = "${selected}"\npublic_model = "${options.publicModel??publicId}"\nupstream = "vllm"\nserver_owned = false\nreplace_loaded_model = false\n`);
 const nodeWrapper=path.join(tmp,'node-wrapper');
 let foreignPort;
 if(options.foreignPort){
  const foreign=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/health')return res.end(JSON.stringify({ok:true,service:'crouter-mlx-anthropic-adapter',model:selected,upstream:'127.0.0.1:'+songePort,upstream_model:'wrong/alias',inherit_defaults:true}));foreignHits++;res.end(JSON.stringify({content:[{type:'text',text:'FOREIGN'}]}));});
  servers.push(foreign);foreignPort=await listen(foreign);
 }
 fs.writeFileSync(nodeWrapper,`#!/bin/sh\ncase "$1" in\n  */anthropic-openai-proxy.mjs) printf '%s|%s' "$$" "$(LC_ALL=C ps -p "$$" -o lstart=)" >${quote(adapterPid)}; ${options.foreignPort?'exec '+quote(process.execPath)+' -e '+quote('setInterval(()=>{},1000)')+' ;;':'exec '+quote(process.execPath)+' "$@" ;;'}\n  */songe-adapter.mjs) if [ "${'$'}{2:-}" = serve ]; then printf '%s|%s' "$$" "$(LC_ALL=C ps -p "$$" -o lstart=)" >${quote(adapterPid)}; fi; ${options.readyAudit?'if [ "$2" = ready ]; then '+quote(process.execPath)+' -e '+quote('const fs=require("node:fs"),path=require("node:path"),[audit,dir,parent]=process.argv.slice(1);let mode=null;try{mode=fs.statSync(path.join(dir,"ready.url")).mode&511;}catch{}fs.writeFileSync(audit,JSON.stringify({dir,parent:Number(parent),mode}));')+' '+quote(readyAudit)+' "$3" "$(LC_ALL=C ps -p "$$" -o ppid= | tr -d \'[:space:]\')"; fi; ':''} ;;\n  -e) ${options.foreignPort?'case "$2" in *s.listen\\(0*) printf "%s" '+foreignPort+'; exit 0 ;; esac':''} ;;\nesac\nexec ${quote(process.execPath)} "$@"\n`,{mode:0o755});
 const env={PATH:process.env.PATH,HOME:home,TMPDIR:tmp,XDG_CONFIG_HOME:path.join(home,'.config'),XDG_STATE_HOME:path.join(home,'.state'),NODE_BIN:nodeWrapper,CLAUDE_BIN:claude,CROUTER_PROVIDER_ASSETS:'0',SONGE_URL:'http://127.0.0.1:'+songePort,SONGE_MODEL:selected,...(options.implicitAlias?{}:{SONGE_UPSTREAM_MODEL:publicId}),...(options.bound?{SONGE_SPLASH_MODEL:selected,SONGE_CONFIG_FILE:config,SPLASH_BIN:binary,...(selected==='splash/qwen4-35b-a3b'?{SPLASH_QWEN4_PORT:String(nativePort),SPLASH_QWEN4_MODEL_DIR:target,SPLASH_QWEN4_DRAFT_DIR:draft}:{SPLASH_QWEN36_PORT:String(nativePort),SPLASH_QWEN36_MODEL_DIR:target,SPLASH_QWEN36_DRAFT_DIR:draft}),SPLASH_STATE_DIR:state,SPLASH_STARTUP_TIMEOUT_SECONDS:'6'}:{})};
 if(options.poison)env.MLX_ALLOW_ANY_MODEL='1';
 const launch=(args=['songe','--once','-p','OK'],extra={})=>{const job=child(shell,[path.join(root,'bin/crouter'),...args],{...env,...extra});children.add(job.p);return job;};
 const result=async()=>JSON.parse(fs.readFileSync(capture,'utf8'));
 const clientRows=()=>fs.existsSync(clientLog)?fs.readFileSync(clientLog,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
 const rows=()=>fs.existsSync(nativeLog)?fs.readFileSync(nativeLog,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
 const adapterIdentity=()=>{const [value,stamp]=fs.readFileSync(adapterPid,'utf8').split('|');return {pid:Number(value),stamp:stamp?.trim()};};
 const rememberAdapter=()=>{const record=adapterIdentity();if(record.stamp)owned.set(record.pid,record.stamp);return record;};
 const locateSession=()=>fs.readdirSync(tmp).filter(name=>name.startsWith('crouter-local-session.')).map(name=>path.join(tmp,name)).find(dir=>fs.existsSync(path.join(dir,'backend.json')));
 const killExact=(pid,stamp,signal='SIGTERM')=>{if(alive(pid,stamp))process.kill(pid,signal);};
 const stopClient=()=>{if(fs.existsSync(capture)){const r=JSON.parse(fs.readFileSync(capture,'utf8'));owned.set(r.pid,r.stamp);killExact(r.pid,r.stamp);}};
 try{await body({tmp,home,env,calls,children,servers,launch,result,clientRows,capture,rows,state,nativePort,songePort,adapterPid,rememberAdapter,locateSession,killExact,stopClient,foreignHits:()=>foreignHits,versionCount:()=>versionCount,replaceSonge,replacementRows,restoreSonge,allowNative,closedStreams,readyAudit});}
 finally{
  if(fs.existsSync(adapterPid))rememberAdapter();
  if(fs.existsSync(capture)){const r=JSON.parse(fs.readFileSync(capture,'utf8'));owned.set(r.pid,r.stamp);}
  for(const row of rows())owned.set(row.pid,row.stamp);
  for(const p of children)if(p.exitCode===null&&p.signalCode===null)p.kill('SIGTERM');
  for(const [pid,stamp] of owned)try{killExact(pid,stamp);}catch{}
  for(const p of children)if(p.exitCode===null&&p.signalCode===null){try{await until(()=>p.exitCode!==null||p.signalCode!==null,'fixture launcher cleanup',2000);}catch{p.kill('SIGKILL');}}
  for(const [pid,stamp] of owned)try{killExact(pid,stamp);}catch{}
  await until(()=>[...owned].every(([pid,stamp])=>!alive(pid,stamp)),'fixture children did not exit',7000);
  for(const s of servers){s.closeAllConnections();await new Promise(r=>s.close(r));}
  fs.rmSync(tmp,{recursive:true,force:true});
 }
}
const cases={
 'custom-splash-port':[{bound:true,customPort:true},async f=>{const r=await f.launch().done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).status,200);assert.equal(f.rows().length,1);assert.equal(fs.existsSync(path.join(f.state,'qwen36','server.json')),false);}],
 'bound-interactive':[{bound:true,customPort:true},async f=>{const r=await f.launch(['songe','--once']).done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).status,200);assert.equal(f.rows().length,1);assert.equal(fs.existsSync(path.join(f.state,'qwen36','server.json')),false);}],
 'independent-adapters': [{},async f=>{
  const results=await Promise.all([f.launch().done,f.launch().done]);for(const r of results)assert.equal(r.code,0,r.err);
  const rows=f.clientRows();assert.equal(rows.length,2);assert.ok(rows.every(row=>row.status===200));assert.equal(new Set(rows.map(row=>row.base)).size,2);
  for(const row of rows)await assert.rejects(get(row.base+'/health'));
 }],
 'nondefault-bound-cap':[{bound:true,nativeModel:'splash/qwen4-35b-a3b',publicAlias:'songe/qwen4',context:65536},async f=>{const r=await f.launch().done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).context,'65536');assert.equal(f.rows().length,1);assert.equal(fs.existsSync(path.join(f.state,'qwen4','server.json')),false);}],
 'invalid-catalog-origin': [{},async f=>{const r=await f.launch(['models','songe','--list','--refresh'],{SONGE_URL:'http://127.0.0.1:'+f.songePort+'/unexpected'}).done;assert.equal(r.code,0,r.err);assert.equal(f.calls.length,0,'invalid Songe origin reached catalog transport');}],
 'context-intersection':[{bound:true,context:65536},async f=>{const r=await f.launch().done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).context,'65536','native capacity overwrote smaller Songe catalog context');}],
 'implicit-bound-alias':[{bound:true,implicitAlias:true},async f=>{const r=await f.launch().done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).status,200);assert.equal(f.rows().length,1);}],
 'wrong-bound-alias':[{bound:true,implicitAlias:true,publicModel:raw,versions:[{id:raw,version:null},{id:alias,version:{kind:'mlx-adapter',id:'learned'}}]},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'verified one model then routed another learned alias');assert.equal(f.rows().length,0);assert.equal(fs.existsSync(f.capture),false);}],
 'learned-version-change':[{bound:true,flipVersion:true},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'binding changed while Splash loaded');assert.equal(f.rows().length,1);assert.equal(fs.existsSync(path.join(f.state,'qwen36','server.json')),false);assert.equal(fs.existsSync(f.capture),false);}],
 'duplicate-active-version':[{bound:true,versions:[{id:alias,version:null},{id:alias,version:{kind:'mlx-adapter',id:'learned'}}]},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'duplicate active version silently accepted first row');assert.equal(f.rows().length,0);}],
 'unavailable-active-version':[{bound:true,version404:true},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'404 did not verify active learner version');assert.equal(f.rows().length,0);}],
 'redirect-active-version':[{bound:true,versionRedirect:true},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'redirected state was treated as binding proof');assert.equal(f.calls.includes('/redirected'),false);assert.equal(f.rows().length,0);}],
 'wrong-root-exact-id':[{implicitAlias:true,catalog:[{id:raw,root:'wrong/native-model'}]},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'exact public ID hid conflicting native root');assert.equal(fs.existsSync(f.capture),false);}],
 'installation-change':[{installChange:true},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'service identity changed across catalog snapshot');assert.equal(fs.existsSync(f.capture),false);}],
 'oversized-service':[{oversizeService:true},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'oversized service metadata accepted');assert.equal(fs.existsSync(f.capture),false);}],
 'redirect-service':[{serviceRedirect:true},async f=>{const r=await f.launch().done;assert.notEqual(r.code,0,'HTTP redirect body accepted as service identity');assert.equal(fs.existsSync(f.capture),false);}],
 'inherited-model-policy':[{poison:true,wrongModel:true},async f=>{const r=await f.launch().done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).status,400,'inherited MLX_ALLOW_ANY_MODEL bypassed Songe model binding');assert.equal(f.calls.some(x=>x?.completion),false);}],
 'private-port-race':[{foreignPort:true},async f=>{const r=await f.launch().done;assert.equal(r.code,0,r.err);assert.equal((await f.result()).body.content[0].text,'OK','unowned matching health listener received Claude request');assert.equal(f.foreignHits(),0);assert.ok(f.calls.some(x=>x?.completion));}],
 'adapter-owner-record': [{},async f=>{
  const snapshot=JSON.stringify(await require('../lib/songe-metadata.js').inspect({url:'http://127.0.0.1:'+f.songePort,requested:raw,preferred:alias,ceiling:262144}));
  const script=path.join(root,'lib','songe-adapter.mjs'),dir=path.join(f.tmp,'owned-adapter');fs.mkdirSync(dir);
  const invoke=args=>{const job=child(process.execPath,[script,...args],f.env);f.children.add(job.p);return job;};
  const first=invoke(['serve',dir,String(process.pid),raw,alias,String(f.songePort),snapshot]);
  const register=await invoke(['register',dir,String(first.p.pid),String(process.pid)]).done;assert.equal(register.code,0,register.err);
  await until(()=>fs.existsSync(path.join(dir,'frontend.json')),'owned adapter did not publish');
  const duplicate=await invoke(['serve',dir,String(process.pid),raw,alias,String(f.songePort),snapshot]).done;
  assert.notEqual(duplicate.code,0);assert.match(duplicate.err,/registration ownership/);
  const checked=await invoke(['ready',dir,raw,alias,String(f.songePort),snapshot]).done;assert.equal(checked.code,0,checked.err);assert.match(checked.out,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
  const stopped=await invoke(['stop',dir]).done;assert.equal(stopped.code,0,stopped.err);assert.equal((await first.done).code,0);await assert.rejects(get(checked.out+'/health'));
  const foreign=child(process.execPath,['-e','setInterval(()=>{},1000)'],f.env);f.children.add(foreign.p);
  const forged=path.join(f.tmp,'forged-adapter');fs.mkdirSync(forged);
  const reg=await invoke(['register',forged,String(foreign.p.pid),String(process.pid)]).done;assert.equal(reg.code,0,reg.err);
  fs.copyFileSync(path.join(forged,'adapter.json'),path.join(forged,'owner.json'));
  const refused=await invoke(['stop',forged]).done;assert.notEqual(refused.code,0);assert.match(refused.err,/identity changed/);assert.ok(birth(foreign.p.pid));assert.equal(fs.existsSync(path.join(forged,'cancelled')),false);
  const cancelled=path.join(f.tmp,'cancelled-adapter');fs.mkdirSync(cancelled);fs.writeFileSync(path.join(cancelled,'cancelled'),'');
  assert.equal((await invoke(['serve',cancelled,String(process.pid),raw,alias,String(f.songePort),snapshot]).done).code,0);assert.equal(fs.existsSync(path.join(cancelled,'owner.json')),false);
 }],
 'metadata-replacement-same-installation':[{replaceDuringMetadata:true},async f=>{
  const r=await f.launch().done;
  assert.notEqual(r.code,0,'a different process repeating installation metadata completed the startup snapshot');
  assert.equal(fs.existsSync(f.capture),false);assert.deepEqual(f.replacementRows(),[],'unverified listener received metadata or inference HTTP');
 }],
 'live-upstream-replacement-sync':[{holdClient:true},async f=>{
  const job=f.launch();await until(()=>fs.existsSync(f.capture),'synchronous Songe client not ready',12000);
  const first=await f.result(),adapter=f.rememberAdapter();assert.equal(first.status,200);assert.ok(alive(adapter.pid,adapter.stamp));
  await f.replaceSonge();const reply=await request(first.base);
  assert.equal(reply.status,503,'synchronous adapter forwarded to a different native process while original is alive');assert.deepEqual(f.replacementRows(),[]);
  assert.ok(alive(adapter.pid,adapter.stamp));await f.restoreSonge();assert.equal((await request(first.base)).status,200,'legitimate original endpoint could not resume');
  f.stopClient();job.p.kill('SIGTERM');await job.done;
 }],
 'live-upstream-replacement-interactive':[{holdClient:true},async f=>{
  const job=f.launch(['songe','--once']);await until(()=>fs.existsSync(f.capture)&&f.locateSession(),'interactive Songe client not ready',12000);
  const first=await f.result(),adapter=f.rememberAdapter();assert.equal(first.status,200);assert.ok(alive(adapter.pid,adapter.stamp));
  await f.replaceSonge();const reply=await request(first.base);
  assert.equal(reply.status,503,'interactive adapter forwarded to a different native process while original is alive');assert.deepEqual(f.replacementRows(),[]);
  assert.ok(alive(adapter.pid,adapter.stamp));await f.restoreSonge();assert.equal((await request(first.base)).status,200,'legitimate original endpoint could not resume');
  f.stopClient();job.p.kill('SIGTERM');await job.done;
 }],
 'cold-splash-service-replacement':[{bound:true,customPort:true,holdNative:true},async f=>{
  const job=f.launch();await until(()=>f.rows().length>0,'cold native did not start',12000);
  await f.replaceSonge();fs.writeFileSync(f.allowNative,'yes');
  const result=await job.done;assert.notEqual(result.code,0,'a different Songe process repeated old installation metadata after native load');
  assert.equal(fs.existsSync(f.capture),false);assert.deepEqual(f.replacementRows(),[]);
  assert.equal(fs.existsSync(path.join(f.state,'qwen36','server.json')),false,'failed cold binding leaked its Splash lease');
 }],
 'live-stream-proof-expiry-cancellation':[{holdClient:true,stream:true},async f=>{
  const job=f.launch(['songe','--once']);await until(()=>fs.existsSync(f.capture)&&f.locateSession(),'interactive Songe client not ready',12000);
  const first=await f.result();assert.equal(first.status,200);
  let text='',closed=false,streamStatus=null;const stream=http.request(first.base+'/v1/messages',{method:'POST',headers:{'content-type':'application/json'}},res=>{
   streamStatus=res.statusCode;res.on('data',c=>text+=c);res.once('close',()=>closed=true);res.on('error',()=>{});
  });stream.on('error',()=>{});stream.end(JSON.stringify({model:raw,max_tokens:5,stream:true,messages:[{role:'user',content:'held-songe-fixture'}]}));
  try{
   await until(()=>text.includes('held-songe-stream')||closed,'real Songe stream did not reach client');assert.equal(streamStatus,200,text);assert.match(text,/held-songe-stream/);
   await pause(3100);assert.equal(closed,false,'short process proof deadline ended an admitted Songe stream');
   assert.equal((await request(first.base)).status,200,'held stream prevented an unrelated legitimate completion');
   stream.destroy();await until(()=>f.closedStreams.length===1,'caller cancellation did not close the actual Songe upstream stream');
   assert.equal(f.calls.filter(x=>x?.completion?.stream===true).length,1,'stream request was replayed');
   assert.equal((await request(first.base)).status,200,'one cancelled stream poisoned the later session');
  }finally{stream.destroy();f.stopClient();job.p.kill('SIGTERM');await job.done;}
 }],
 'adapter-ready-exact-peer':[{},async f=>{
  const snapshot=JSON.stringify(await require('../lib/songe-metadata.js').inspect({url:'http://127.0.0.1:'+f.songePort,requested:raw,preferred:alias,ceiling:262144}));
  const script=path.join(root,'lib','songe-adapter.mjs'),dir=path.join(f.tmp,'owned-adapter-ready');fs.mkdirSync(dir);
  const invoke=args=>{const job=child(process.execPath,[script,...args],f.env);f.children.add(job.p);return job;};
  const first=invoke(['serve',dir,String(process.pid),raw,alias,String(f.songePort),snapshot]);
  assert.equal((await invoke(['register',dir,String(first.p.pid),String(process.pid)]).done).code,0);
  const file=path.join(dir,'frontend.json');await until(()=>fs.existsSync(file),'owned adapter did not publish');
  const original=JSON.parse(fs.readFileSync(file,'utf8'));let hits=0;
  const foreign=http.createServer((req,res)=>{hits++;res.end(JSON.stringify({ok:true,service:'crouter-mlx-anthropic-adapter',model:raw,upstream:'127.0.0.1:'+f.songePort,upstream_model:alias,inherit_defaults:true,songe_service_binding:{schema:1,process:JSON.parse(snapshot).process}}));});f.servers.push(foreign);
  const foreignPort=await listen(foreign);fs.writeFileSync(file,JSON.stringify({...original,url:'http://127.0.0.1:'+foreignPort}));
  try{
   const checked=await invoke(['ready',dir,raw,alias,String(f.songePort),snapshot]).done;
   assert.notEqual(checked.code,0,'a matching HTTP health response from another process authorized the owned adapter endpoint');assert.equal(hits,0);assert.ok(birth(first.p.pid));
  }finally{fs.writeFileSync(file,JSON.stringify(original));}
  assert.equal((await invoke(['stop',dir]).done).code,0);assert.equal((await first.done).code,0);
 }],
 ...Object.fromEntries(['sync','interactive'].map(mode=>['ready-direct-child-'+mode,[{holdClient:true,readyAudit:true},async f=>{
  const job=f.launch(mode==='sync'?undefined:['songe','--once']);
  try{
   await until(()=>fs.existsSync(f.capture)&&fs.existsSync(f.readyAudit)||job.result(),'Songe readiness direct-child fixture did not complete',12000);
   assert.ok(fs.existsSync(f.readyAudit),job.result()?.err||'ready helper did not run');
   const audit=JSON.parse(fs.readFileSync(f.readyAudit,'utf8')),registered=JSON.parse(fs.readFileSync(path.join(audit.dir,'adapter.json'),'utf8'));
   assert.equal(audit.parent,registered.parent,'ready helper was invoked by a transient command-substitution shell, not the registered owner');
   assert.equal(audit.mode,0o600,'readiness output must be a private file before the direct child starts');
   assert.ok(fs.existsSync(f.capture),job.result()?.err||'verified ready URL did not reach the client');
   assert.equal((await f.result()).status,200);
   assert.equal(fs.existsSync(path.join(audit.dir,'ready.url')),false,'private readiness output was not removed after the no-newline URL was consumed');
  }finally{f.stopClient();job.p.kill('SIGTERM');await job.done;}
 }]])),
 'worker-exit-reaps-adapter':[{holdClient:true},async f=>{
  const job=f.launch(['songe','--once']);await until(()=>fs.existsSync(f.capture)&&f.locateSession()&&fs.existsSync(f.adapterPid),'interactive fixture not ready',12000);
  const dir=f.locateSession(),worker=JSON.parse(fs.readFileSync(path.join(dir,'worker.json'),'utf8')),backend=JSON.parse(fs.readFileSync(path.join(dir,'backend.json'),'utf8')),{pid,stamp}=f.rememberAdapter();
  assert.equal(birth(worker.pid),worker.stamp);assert.ok(stamp);f.killExact(worker.pid,worker.stamp,'SIGKILL');
  await until(()=>!alive(pid,stamp),'dead worker orphaned its private Songe adapter',3500);
  await assert.rejects(get(backend.url+'/health'));f.stopClient();job.p.kill('SIGTERM');await job.done;
 }],
 'adapter-exit-blocks-stale-port':[{holdClient:true},async f=>{
  const job=f.launch(['songe','--once']);await until(()=>fs.existsSync(f.capture)&&f.locateSession()&&fs.existsSync(f.adapterPid),'interactive fixture not ready',12000);
  const dir=f.locateSession(),backend=JSON.parse(fs.readFileSync(path.join(dir,'backend.json'),'utf8')),client=await f.result(),{pid,stamp}=f.rememberAdapter();
  assert.ok(stamp);f.killExact(pid,stamp,'SIGKILL');await until(()=>!alive(pid,stamp),'fixture adapter still alive');
  let hits=0;const replacement=http.createServer((req,res)=>{hits++;res.end(JSON.stringify({content:[{type:'text',text:'FOREIGN'}]}));});f.servers.push(replacement);await bindAfterExit(replacement,Number(new URL(backend.url).port));
  const response=await request(client.base);assert.equal(response.status,503,'gate forwarded to a recycled Songe listener');assert.equal(hits,0);f.stopClient();job.p.kill('SIGTERM');await job.done;
 }],
};
(async()=>{let failures=0;const selected=process.argv.slice(2);for(const [name,[options,body]] of Object.entries(cases)){if(selected.length&&!selected.includes(name))continue;try{await fixture(body,options);console.log('ok Songe lifecycle - '+name);}catch(error){failures++;console.error('not ok Songe lifecycle - '+name+'\n'+error.stack);}}if(failures)process.exitCode=1;else console.log('PASS Songe lifecycle');})().catch(e=>{console.error(e);process.exitCode=1;});
