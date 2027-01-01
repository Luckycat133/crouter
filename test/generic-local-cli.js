'use strict';
// Complete local-profile registration/catalog/plan/dispatch with fake engines.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-generic-cli-'));
const shell=process.env.TEST_SHELL||'sh',children=new Set();const q=s=>"'"+s.replaceAll("'","'\\''")+"'";
const run=(cmd,args,env)=>new Promise(resolve=>{const p=spawn(cmd,args,{env,stdio:['ignore','pipe','pipe']});children.add(p);let out='',err='';p.stdout.on('data',x=>out+=x);p.stderr.on('data',x=>err+=x);p.on('close',code=>{children.delete(p);resolve({code,out,err});});});
const port=()=>new Promise(r=>{const s=http.createServer();s.listen(0,'127.0.0.1',()=>{const n=s.address().port;s.close(()=>r(n));});});
// Keep the original time limits and assertions, but report the exact private
// startup/receipt failure before finally removes these synthetic fixtures.
function startupDiagnostics(){
 const rows=[];
 function collect(base,dir,files){
  for(const file of files)try{
   const bytes=fs.readFileSync(path.join(dir,file),'utf8');if(bytes)rows.push(`${base}/${file}: ${bytes.slice(-4096)}`);
  }catch(error){if(error.code!=='ENOENT')rows.push(`${base}/${file}: ${error.message}`);}
 }
 for(const name of fs.readdirSync(tmp))if(/^crouter-local-(?:session|model)\./.test(name))collect(name,path.join(tmp,name),['startup.log','gate.log','error.log']);
 const runtime=path.join(tmp,'runtime-state');if(fs.existsSync(runtime))for(const name of fs.readdirSync(runtime))if(/^(?:mlx-vlm|llama-cpp|splash|bonsai)-[a-f0-9]{24}$/.test(name))collect(name,path.join(runtime,name),['server.log','adapter.log']);
 return rows.length?'\n'+rows.join('\n'):'';
}

(async()=>{
 const repo=path.join(tmp,'repo'),home=path.join(tmp,'home');for(const d of ['bin','lib','providers'])fs.mkdirSync(path.join(repo,d),{recursive:true});fs.mkdirSync(home);
 for(const f of ['crouter','crouter-models','gateway'])fs.copyFileSync(path.join(root,'bin',f),path.join(repo,'bin',f));
 for(const f of fs.readdirSync(path.join(root,'lib')))if(/\.(sh|js|mjs)$/.test(f))fs.copyFileSync(path.join(root,'lib',f),path.join(repo,'lib',f));
 for(const p of ['mlx-vlm','llama-cpp','splash','bonsai','ollama'])fs.copyFileSync(path.join(root,'providers',p+'.sh'),path.join(repo,'providers',p+'.sh'));
 fs.copyFileSync(path.join(root,'VERSION'),path.join(repo,'VERSION'));
 const native=path.join(tmp,'native.cjs'),calls=path.join(tmp,'native-calls.jsonl'),clientEntered=path.join(tmp,'client-entered');
 fs.writeFileSync(native,`const fs=require('node:fs'),http=require('node:http');const a=process.argv.slice(2),arg=k=>a[a.indexOf(k)+1],isSplash=a[0]==='serve',isMLX=a.includes('mlx_vlm.server'),source=arg(isSplash?'--model-dir':'--model'),loaded=arg('--model'),id=isMLX?source:(a.includes('--served-model-name')?arg('--served-model-name'):arg('--alias')||loaded),cap=source.includes('unknown')?null:4096;fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({at:Date.now(),pid:process.pid,source,a})+'\\n');const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');if(req.url==='/v1/models')return res.end(JSON.stringify({data:[...new Set([id,loaded])].map(id=>({id}))}));if(req.url==='/status')return res.end(JSON.stringify({ready:true,instance:{pid:process.pid,id:'fixture-'+process.pid,model:loaded},maximum_context_tokens:cap,memory_plan:{model:{model_name:source}}}));if(req.url==='/health')return res.end(JSON.stringify(isMLX?{status:'healthy',model_ready:true,loaded_model:source,effective_context_limit:cap}:{status:'ok'}));if(req.url==='/props')return res.end(JSON.stringify({model_path:source,default_generation_settings:{n_ctx:cap}}));let body='';req.on('data',x=>body+=x);req.on('end',()=>{const b=JSON.parse(body);if(req.url==='/v1/messages')return res.end(JSON.stringify({id:'m',type:'message',role:'assistant',model:id,content:[{type:'text',text:'OK'}],stop_reason:'end_turn',usage:{input_tokens:12,output_tokens:3}}));if(req.url==='/v1/chat/completions')return res.end(JSON.stringify({id:'c',model:id,choices:[{message:{role:'assistant',content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:12,completion_tokens:3}}));res.statusCode=404;res.end('{}');});});const ready=setInterval(()=>{if(cap===null&&!fs.existsSync(${JSON.stringify(clientEntered)}))return;clearInterval(ready);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({readyAt:Date.now(),source})+'\\n');server.listen(Number(arg('--port')),'127.0.0.1');},20);`);
 const binary=path.join(tmp,'fake-engine');fs.writeFileSync(binary,`#!/bin/sh\nexec ${q(process.execPath)} ${q(native)} "$@"\n`,{mode:0o755});
 const capture=path.join(tmp,'client.json'),client=path.join(tmp,'claude');fs.writeFileSync(client,`#!${process.execPath}\nconst fs=require('node:fs'),http=require('node:http');const row={entered:Date.now(),model:process.env.ANTHROPIC_MODEL,context:process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS||null,output:process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS||null};if(row.model==='cancel-loading-profile'){const until=setInterval(()=>{if(fs.existsSync(${JSON.stringify(calls)})&&fs.readFileSync(${JSON.stringify(calls)},'utf8').split('\\n').filter(Boolean).map(JSON.parse).some(x=>x.pid&&x.source?.includes('cancel-loading-profile'))){clearInterval(until);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({...row,cancelled:true}));}},20);return;}fs.writeFileSync(${JSON.stringify(clientEntered)},'1');const p=http.request(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',headers:{'content-type':'application/json'}},r=>{let s='';r.on('data',x=>s+=x);r.on('end',()=>{row.status=r.statusCode;row.body=JSON.parse(s);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(row));if(r.statusCode!==200)process.exitCode=8;});});p.on('error',e=>{console.error(e.message);process.exitCode=9;});p.end(JSON.stringify({model:row.model,max_tokens:1,messages:[{role:'user',content:'OK'}],stream:false}));`,{mode:0o755});
 const env={PATH:process.env.PATH,HOME:home,TMPDIR:tmp,XDG_CONFIG_HOME:path.join(home,'.config'),STATE_DIR:path.join(tmp,'state'),CROUTER_LOCAL_MODELS_FILE:path.join(tmp,'profiles.json'),CROUTER_LOCAL_RUNTIME_STATE_DIR:path.join(tmp,'runtime-state'),CROUTER_LOCAL_STARTUP_TIMEOUT_SECONDS:'4',CLAUDE_BIN:client,CROUTER_PROVIDER_ASSETS:'0'};
 const invoke=(args,extra={})=>run(shell,[path.join(repo,'bin/crouter'),...args],{...env,...extra});
 for(const provider of ['mlx-vlm','llama-cpp','splash','bonsai']){
  const backend=provider==='bonsai'?'llama-cpp':provider;
  for(const [index,context] of [[0,null],[1,8192]]){
   const id='arbitrary-'+provider+'-'+index+(provider==='mlx-vlm'&&index===0?'@rev[4bit]':''),source=path.join(tmp,`${id}-${index?'known':'unknown'}${backend==='llama-cpp'?'.gguf':''}`);
   if(backend==='llama-cpp')fs.writeFileSync(source,'fixture');else fs.mkdirSync(source);
   const np=await port();let ap;do{ap=await port();}while(ap===np);
   const add=['models',provider,'--add-local',id,'--source',source,'--native-port',String(np),'--adapter-port',String(ap),...(provider==='bonsai'?['--backend',backend]:[]),...(backend==='mlx-vlm'?['--python',binary]:['--binary',binary]),...(context?['--context',String(context),'--max-output','6000']:[])];
   let r=await invoke(add);assert.equal(r.code,0,r.err);assert.equal(JSON.parse(r.out).started,false);const callsBefore=fs.existsSync(calls)?fs.readFileSync(calls,'utf8'):'';
   r=await invoke(['models',provider,'--list']);assert.equal(r.code,0,r.err);assert.ok(r.out.includes(id));r=await invoke([provider,'--model',id,'--plan']);assert.equal(r.code,0,r.err);const plan=JSON.parse(r.out);assert.equal(plan.model,id);assert.equal(plan.contextTokens,context);assert.equal(plan.effort,null);assert.ok(Object.values(plan.tiers).every(x=>x===id));assert.equal(fs.existsSync(calls)?fs.readFileSync(calls,'utf8'):'',callsBefore);
   fs.rmSync(clientEntered,{force:true});
   r=await invoke([provider,'--model',id,'--once',...(index?['-p','OK']:[])]);assert.equal(r.code,0,r.err+'\n'+r.out+'\n'+(fs.existsSync(capture)?fs.readFileSync(capture,'utf8'):'')+(r.code===0?'':startupDiagnostics()));const result=JSON.parse(fs.readFileSync(capture));assert.equal(result.model,id);assert.equal(result.body.model,id);assert.equal(result.status,200);assert.equal(result.context,index?'4096':null);assert.equal(result.output,index?'4096':null);assert.equal(result.body.content[0].text,'OK');const ready=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.source===fs.realpathSync(source)&&x.readyAt).at(-1);assert.ok(ready);assert.ok(index?result.entered>=ready.readyAt:result.entered<ready.readyAt,'interactive entry must precede ready; print entry must follow it');
   const records=fs.readdirSync(env.CROUTER_LOCAL_RUNTIME_STATE_DIR).flatMap(d=>{const f=path.join(env.CROUTER_LOCAL_RUNTIME_STATE_DIR,d,'server.json');return fs.existsSync(f)?[f]:[];});assert.deepEqual(records,[],'last lease must clean managed engine and adapter');
  }
  console.log('ok generic '+provider+': two arbitrary models, pure registration/catalog/plan, native defaults, readable response ID, unknown and actual context, owned cleanup');
 }
 const cancellationId='cancel-loading-profile', cancellationSource=path.join(tmp,'cancel-loading-profile-unknown');
 fs.mkdirSync(cancellationSource);fs.rmSync(clientEntered,{force:true});
 const cancelNative=await port();let cancelAdapter;do{cancelAdapter=await port();}while(cancelAdapter===cancelNative);
 let cancel=await invoke(['models','mlx-vlm','--add-local',cancellationId,'--source',cancellationSource,'--python',binary,'--native-port',String(cancelNative),'--adapter-port',String(cancelAdapter)]);assert.equal(cancel.code,0,cancel.err);
 cancel=await invoke(['mlx-vlm','--model',cancellationId,'--once']);assert.equal(cancel.code,0,cancel.err);
 const cancelled=JSON.parse(fs.readFileSync(capture,'utf8'));assert.equal(cancelled.cancelled,true);
 const cancelledRows=fs.readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse).filter(x=>x.source===fs.realpathSync(cancellationSource));
 assert.equal(cancelledRows.filter(x=>x.pid).length,1);assert.equal(cancelledRows.some(x=>x.readyAt),false);
 const leftover=fs.readdirSync(env.CROUTER_LOCAL_RUNTIME_STATE_DIR).flatMap(d=>{const f=path.join(env.CROUTER_LOCAL_RUNTIME_STATE_DIR,d,'server.json');return fs.existsSync(f)?[f]:[];});
 assert.deepEqual(leftover,[],'early client exit must release its exact startup claim');
 console.log('ok generic early client exit during withheld native readiness releases registered startup');
 const aliasSource=path.join(tmp,'registered-alias-source');fs.mkdirSync(aliasSource);
 let alias=await invoke(['models','splash','--add-local','inkling','--source',aliasSource,'--binary',binary]);assert.equal(alias.code,0,alias.err);
 alias=await invoke(['splash','--model','inkling','--plan']);assert.equal(alias.code,0,alias.err);assert.equal(JSON.parse(alias.out).model,'inkling');assert.equal(JSON.parse(alias.out).contextTokens,null);
 console.log('ok explicit registered ID takes precedence over retained migration alias');
 const r=await invoke(['ollama','--model','arbitrary-installed-model','--plan']);assert.equal(r.code,0,r.err);const p=JSON.parse(r.out);assert.equal(p.effort,null);assert.equal(p.contextTokens,null);assert.equal(p.maxOutputTokens,null);assert.ok(Object.values(p.tiers).every(x=>x==='arbitrary-installed-model'));
 console.log('ok generic Ollama leaves unknown model effort and limits to its Modelfile/backend');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{for(const p of children)p.kill('SIGTERM');if(!process.env.CROUTER_TEST_KEEP)fs.rmSync(tmp,{recursive:true,force:true});else console.log('fixture retained: '+tmp);});
