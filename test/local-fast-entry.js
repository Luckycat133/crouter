'use strict';
// Real dispatcher/launch integration with isolated provider hook and HTTP fixtures.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-local-entry-'));
const shell=process.env.TEST_SHELL||'sh',children=new Set();let upstream;
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const run=(cmd,args,env)=>new Promise(resolve=>{const p=spawn(cmd,args,{env,stdio:['ignore','pipe','pipe']});children.add(p);let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('close',code=>{children.delete(p);resolve({code,out,err});});});
(async()=>{
 let forwarded=[];upstream=http.createServer((req,res)=>{let body='';req.on('data',x=>body+=x);req.on('end',()=>{forwarded.push({at:Date.now(),body});res.writeHead(200,{'content-type':'application/json','x-native':'yes'});res.end(JSON.stringify({ok:true}));});});await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+upstream.address().port;
 for(const provider of ['mlx-vlm','llama-cpp','bonsai']){
  const dir=path.join(tmp,provider),repo=path.join(dir,'repo'),home=path.join(dir,'home');fs.mkdirSync(home,{recursive:true});
  for(const folder of ['bin','lib','providers'])fs.mkdirSync(path.join(repo,folder),{recursive:true});
  for(const f of ['crouter','crouter-models','gateway'])fs.copyFileSync(path.join(root,'bin',f),path.join(repo,'bin',f));
  for(const f of fs.readdirSync(path.join(root,'lib')))if(/\.(sh|js|mjs)$/.test(f))fs.copyFileSync(path.join(root,'lib',f),path.join(repo,'lib',f));
  fs.copyFileSync(path.join(root,'VERSION'),path.join(repo,'VERSION'));
  const ready=path.join(dir,'ready'),cleanup=path.join(dir,'cleanup'),capture=path.join(dir,'client.json'),reply=path.join(dir,'reply.json'),owned=path.join(dir,'owned.pid');
  const start=path.join(dir,'start.sh');fs.writeFileSync(start,`#!/bin/sh\n${quote(process.execPath)} -e 'setInterval(()=>{},1000)' &\n_fixture_owned=$!\nprintf '%s' "$_fixture_owned" > ${quote(owned)}\nsleep 1.2\n[ ! -f ${quote(path.join(dir,'fail'))} ] || die 'fixture startup failure'\n${quote(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1],String(Date.now()))' ${quote(ready)}\n`);
  const providerText=fs.readFileSync(path.join(root,'providers',provider+'.sh'),'utf8');
  fs.writeFileSync(path.join(repo,'providers',provider+'.sh'),providerText+`\nfixture_plan(){ BASE_URL=${quote(url)}; }\nMODEL_SETUP=fixture_plan\nPRE_START='. ${quote(start)}'\nPOST_STOP='if [ -n "\u0024{_fixture_owned:-}" ]; then kill "$_fixture_owned" 2>/dev/null || true; wait "$_fixture_owned" 2>/dev/null || true; fi; printf cleaned > ${quote(cleanup)}'\n`);
  const client=path.join(dir,'claude');fs.writeFileSync(client,`#!${process.execPath}\nconst fs=require('node:fs'),http=require('node:http');fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({pid:process.pid,at:Date.now(),url:process.env.ANTHROPIC_BASE_URL,model:process.env.ANTHROPIC_MODEL}));if(process.argv.includes('--fixture-exit'))process.exit(0);if(process.argv.includes('--fixture-hold')){setInterval(()=>{},1000);return;}const p=http.request(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST'},r=>{let body='';r.on('data',x=>body+=x);r.on('end',()=>fs.writeFileSync(${JSON.stringify(reply)},JSON.stringify({status:r.statusCode,body})));});p.on('error',()=>process.exitCode=2);p.end('private-body-sentinel');\n`,{mode:0o755});
  const env={PATH:process.env.PATH,HOME:home,STATE_DIR:path.join(dir,'state'),TMPDIR:dir,CLAUDE_BIN:client,CROUTER_PROVIDER_ASSETS:'0',CROUTER_ALLOW_UNSAFE_HOOKS:'1',TEST_SHELL:shell};
  const entry=[path.join(repo,'bin/crouter'),provider,'--once'];
  let result=await run(shell,entry,env);assert.equal(result.code,0,result.err);let entered=JSON.parse(fs.readFileSync(capture));assert.ok(entered.at<Number(fs.readFileSync(ready)),'client entered after model readiness');assert.notEqual(entered.url,url);assert.equal(JSON.parse(fs.readFileSync(reply)).status,200);assert.ok(forwarded.at(-1).at>=Number(fs.readFileSync(ready)));assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');assert.throws(()=>process.kill(Number(fs.readFileSync(owned)),0),{code:'ESRCH'});
  fs.rmSync(ready);fs.rmSync(cleanup);const before=forwarded.length;
  result=await run(shell,[...entry,'--fixture-exit'],env);assert.equal(result.code,0,result.err);assert.equal(forwarded.length,before);assert.equal(fs.existsSync(ready),false);assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');
  fs.writeFileSync(path.join(dir,'fail'),'fail');result=await run(shell,entry,env);assert.equal(result.code,0,result.err);assert.equal(JSON.parse(fs.readFileSync(reply)).status,503);assert.equal(forwarded.length,before);fs.rmSync(path.join(dir,'fail'));
  result=await run(shell,entry,{...env,CROUTER_LOCAL_WAIT_FOR_READY:'1'});assert.equal(result.code,0,result.err);entered=JSON.parse(fs.readFileSync(capture));assert.equal(entered.url,url);assert.ok(entered.at>=Number(fs.readFileSync(ready)));
  if(provider==='mlx-vlm'){
   fs.rmSync(capture);fs.rmSync(ready);fs.rmSync(cleanup);
   const orphan=spawn(shell,[...entry,'--fixture-hold'],{env,stdio:['ignore','ignore','pipe']});children.add(orphan);
   const end=Date.now()+5000;while(!fs.existsSync(capture)&&Date.now()<end)await new Promise(r=>setTimeout(r,20));
   assert.ok(fs.existsSync(capture));const heldClient=JSON.parse(fs.readFileSync(capture));const nativePid=Number(fs.readFileSync(owned));
   orphan.kill('SIGKILL');await new Promise(r=>orphan.once('exit',r));children.delete(orphan);
   const cleanedBy=Date.now()+5000;while(!fs.existsSync(cleanup)&&Date.now()<cleanedBy)await new Promise(r=>setTimeout(r,30));
   assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');assert.throws(()=>process.kill(nativePid,0),{code:'ESRCH'});
   process.kill(heldClient.pid,'SIGTERM');
   console.log('ok parent death during loading: worker guard cleans owned native child without parent traps');
   fs.rmSync(cleanup);
   const delayedNode=path.join(dir,'node-with-delayed-gate');
   fs.writeFileSync(delayedNode,`#!/bin/sh\ncase "$1:$2" in *splash-session.js:wait) sleep 2 ;; esac\nexec ${quote(process.execPath)} "$@"\n`,{mode:0o755});
   const previous=new Set(fs.readdirSync(dir));
   const earlyStop=spawn(shell,entry,{env:{...env,NODE_BIN:delayedNode},stdio:['ignore','ignore','pipe']});children.add(earlyStop);
   let session;const registerBy=Date.now()+5000;
   while(Date.now()<registerBy){session=fs.readdirSync(dir).find(n=>!previous.has(n)&&n.startsWith('crouter-local-session.')&&fs.existsSync(path.join(dir,n,'worker.json')));if(session)break;await new Promise(r=>setTimeout(r,20));}
   assert.ok(session);assert.equal(fs.existsSync(path.join(dir,session,'owner.json')),false);
   earlyStop.kill('SIGTERM');await new Promise(r=>earlyStop.once('close',r));children.delete(earlyStop);
   assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');
   console.log('ok early interrupt before gate import: registered worker is cleaned without waiting for readiness');
   const providerFile=path.join(repo,'providers',provider+'.sh'),originalProvider=fs.readFileSync(providerFile,'utf8');
   fs.appendFileSync(providerFile,`\nPOST_STOP="$POST_STOP; false"\n`);
   const dirsBefore=new Set(fs.readdirSync(dir));result=await run(shell,entry,env);assert.equal(result.code,0,result.err);
   const failedCleanup=fs.readdirSync(dir).find(n=>!dirsBefore.has(n)&&n.startsWith('crouter-local-session.')&&fs.existsSync(path.join(dir,n,'cleanup-failed')));
   assert.ok(failedCleanup,'failed cleanup evidence must be preserved');fs.writeFileSync(providerFile,originalProvider);
   console.log('ok cleanup failure keeps private diagnostics');

  }
  assert.equal(upstream.listening,true);console.log('ok '+provider+': early entry, queued request, loading exit, startup failure, synchronous override and owned cleanup');
 }
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{for(const child of children)child.kill('SIGTERM');if(upstream)await new Promise(r=>upstream.close(r));fs.rmSync(tmp,{recursive:true,force:true});});
