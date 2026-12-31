'use strict';
// Real dispatcher/launch integration, with event/file handshakes instead of
// assuming model readiness or process startup will fit a short sleep.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-local-entry-'));
const shell=process.env.TEST_SHELL||'sh',children=new Set();let upstream;
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function startRun(cmd,args,env){
  const proc=spawn(cmd,args,{env,stdio:['ignore','pipe','pipe']});children.add(proc);
  let out='',err='',done=false,processExited=false;
  proc.stdout.on('data',data=>out+=data);proc.stderr.on('data',data=>err+=data);proc.on('error',error=>err+=error.message);
  proc.once('exit',()=>{processExited=true;});
  proc.exit=new Promise(resolve=>proc.once('close',(code,signal)=>{children.delete(proc);done=true;resolve({code,signal,out,err});}));
  proc.done=()=>done;proc.processExited=()=>processExited;proc.errors=()=>err;return proc;
}
async function until(predicate,message,timeout=10000){const end=Date.now()+timeout;while(!predicate()){assert.ok(Date.now()<end,message);await pause(20);}}
async function finish(proc,detail,timeout=18000){await until(proc.done,`${detail}: ${proc.errors()}`,timeout);return proc.exit;}
function remove(...files){for(const file of files)fs.rmSync(file,{force:true});}
function write(file,value='fixture'){fs.writeFileSync(file,value);}
function json(file){return JSON.parse(fs.readFileSync(file,'utf8'));}
function stamp(pid){try{return execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'},stdio:['ignore','pipe','ignore']}).trim();}catch{return null;}}
function signalFixture(record,signal='SIGTERM'){if(record.stamp&&stamp(record.pid)===record.stamp){try{process.kill(record.pid,signal);}catch(error){if(error.code!=='ESRCH')throw error;}}}
function gone(pid){try{process.kill(pid,0);return false;}catch(error){if(error.code==='ESRCH')return true;throw error;}}
function stopped(pid){try{return execFileSync('ps',['-p',String(pid),'-o','stat='],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().startsWith('Z');}catch{return gone(pid);}}
(async()=>{
  let forwarded=[];
  upstream=http.createServer((req,res)=>{let body='';req.on('data',chunk=>body+=chunk);req.on('end',()=>{
    forwarded.push({at:Date.now(),body});res.writeHead(200,{'content-type':'application/json','x-native':'yes'});res.end(JSON.stringify({ok:true}));
  });});await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+upstream.address().port;
  for(const provider of ['mlx-vlm','llama-cpp','bonsai']){
    const dir=path.join(tmp,provider),repo=path.join(dir,'repo'),home=path.join(dir,'home');fs.mkdirSync(home,{recursive:true});
    for(const folder of ['bin','lib','providers'])fs.mkdirSync(path.join(repo,folder),{recursive:true});
    for(const f of ['crouter','crouter-models','gateway'])fs.copyFileSync(path.join(root,'bin',f),path.join(repo,'bin',f));
    for(const f of fs.readdirSync(path.join(root,'lib')))if(/\.(sh|js|mjs)$/.test(f))fs.copyFileSync(path.join(root,'lib',f),path.join(repo,'lib',f));
    fs.copyFileSync(path.join(root,'VERSION'),path.join(repo,'VERSION'));
    const ready=path.join(dir,'ready'),cleanup=path.join(dir,'cleanup'),capture=path.join(dir,'client.json'),reply=path.join(dir,'reply.json'),owned=path.join(dir,'owned.pid');
    const started=path.join(dir,'hook-started'),release=path.join(dir,'hook-release'),fail=path.join(dir,'fail'),exitClient=path.join(dir,'exit-client');
    const start=path.join(dir,'start.sh');fs.writeFileSync(start,`#!/bin/sh
${quote(process.execPath)} -e 'setInterval(()=>{},1000)' &
_fixture_owned=$!
printf '%s' "$_fixture_owned" > ${quote(owned)}
printf started > ${quote(started)}
while [ ! -f ${quote(release)} ]; do sleep 0.05; done
[ ! -f ${quote(fail)} ] || die 'fixture startup failure'
${quote(process.execPath)} -e 'require("fs").writeFileSync(process.argv[1],String(Date.now()))' ${quote(ready)}
`);
    const providerFile=path.join(repo,'providers',provider+'.sh'),providerText=fs.readFileSync(path.join(root,'providers',provider+'.sh'),'utf8');
    fs.writeFileSync(providerFile,providerText+`\nfixture_plan(){ BASE_URL=${quote(url)}; }\nMODEL_SETUP=fixture_plan\nPRE_START='. ${quote(start)}'\nPOST_STOP='if [ -n "\u0024{_fixture_owned:-}" ]; then kill "$_fixture_owned" 2>/dev/null || true; wait "$_fixture_owned" 2>/dev/null || true; fi; printf cleaned > ${quote(cleanup)}'\n`);
    const client=path.join(dir,'claude');fs.writeFileSync(client,`#!${process.execPath}
const fs=require('node:fs'),http=require('node:http');
const file=${JSON.stringify(capture)};fs.writeFileSync(file+'.tmp',JSON.stringify({pid:process.pid,at:Date.now(),url:process.env.ANTHROPIC_BASE_URL,model:process.env.ANTHROPIC_MODEL}));fs.renameSync(file+'.tmp',file);
if(process.argv.includes('--fixture-exit')){const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(started)})){clearInterval(timer);process.exit(0);}},10);return;}
if(process.argv.includes('--fixture-hold')){const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(exitClient)})){clearInterval(timer);process.exit(0);}},10);return;}
const req=http.request(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST'},res=>{let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>fs.writeFileSync(${JSON.stringify(reply)},JSON.stringify({status:res.statusCode,body})));});req.on('error',()=>process.exitCode=2);req.end('private-body-sentinel');
`,{mode:0o755});
    const env={PATH:process.env.PATH,HOME:home,STATE_DIR:path.join(dir,'state'),TMPDIR:dir,CLAUDE_BIN:client,CROUTER_PROVIDER_ASSETS:'0',CROUTER_ALLOW_UNSAFE_HOOKS:'1',TEST_SHELL:shell};
    const entry=[path.join(repo,'bin/crouter'),provider,'--once'];
    const reset=()=>remove(ready,cleanup,capture,reply,owned,started,release,fail,exitClient);
    const launched=()=>until(()=>fs.existsSync(started)&&fs.existsSync(capture),'worker and client did not reach fixture handshake');
    const sessionDirs=()=>new Set(fs.readdirSync(dir).filter(name=>name.startsWith('crouter-local-session.')));
    async function waitSession(old,record){let session;await until(()=>{session=fs.readdirSync(dir).find(name=>name.startsWith('crouter-local-session.')&&!old.has(name)&&fs.existsSync(path.join(dir,name,record)));return Boolean(session);},`session ${record} did not appear`);return path.join(dir,session);}
    function assertOwnedStopped(){assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');assert.ok(gone(Number(fs.readFileSync(owned))), 'owned fixture process was left running');}

    reset();let before=forwarded.length;let proc=startRun(shell,entry,env);await launched();
    let entered=json(capture);assert.notEqual(entered.url,url);assert.equal(fs.existsSync(ready),false,'frontend must open before the withheld startup');assert.equal(forwarded.length,before);
    write(release);let result=await finish(proc,'interactive client did not exit');assert.equal(result.code,0,result.err);assert.equal(json(reply).status,200);assert.ok(entered.at<=Number(fs.readFileSync(ready)));assert.ok(forwarded.at(-1).at>=Number(fs.readFileSync(ready)));assertOwnedStopped();

    reset();before=forwarded.length;proc=startRun(shell,[...entry,'--fixture-exit'],env);await launched();result=await finish(proc,'early client exit did not clean worker');assert.equal(result.code,0,result.err);assert.equal(forwarded.length,before);assert.equal(fs.existsSync(ready),false,'withheld startup must not complete after early client exit');assertOwnedStopped();

    reset();write(fail);const beforeFailure=sessionDirs();proc=startRun(shell,entry,env);await launched();write(release);result=await finish(proc,'late startup failure did not resolve client');assert.equal(result.code,0,result.err);assert.equal(json(reply).status,503);assert.equal(forwarded.length,before);assertOwnedStopped();
    const failedSession=fs.readdirSync(dir).find(name=>name.startsWith('crouter-local-session.')&&!beforeFailure.has(name)&&fs.existsSync(path.join(dir,name,'startup.log')));
    assert.ok(failedSession,'failed startup diagnostics were erased');

    reset();proc=startRun(shell,entry,{...env,CROUTER_LOCAL_WAIT_FOR_READY:'1'});await until(()=>fs.existsSync(started),'synchronous hook did not start');assert.equal(fs.existsSync(capture),false,'synchronous mode must not open client while startup withheld');
    write(release);result=await finish(proc,'synchronous client did not exit');assert.equal(result.code,0,result.err);entered=json(capture);assert.equal(entered.url,url);assert.ok(entered.at>=Number(fs.readFileSync(ready)));assertOwnedStopped();

    if(provider==='mlx-vlm'){
      // Parent death while native startup is explicitly withheld, not faster
      // than an assumed fixture timer. Reap only the owned fixture client.
      reset();const orphan=startRun(shell,[...entry,'--fixture-hold'],env);await launched();
      const heldClient={pid:json(capture).pid};heldClient.stamp=stamp(heldClient.pid);const nativePid=Number(fs.readFileSync(owned));
      try {orphan.kill('SIGKILL');await until(orphan.processExited,'killed fixture parent did not exit');await until(()=>fs.existsSync(cleanup),'orphan worker did not run cleanup',5000);assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');assert.ok(gone(nativePid));}
      finally {signalFixture(heldClient);await finish(orphan,'killed parent pipes did not close');}
      console.log('ok parent death during loading: worker guard cleans owned native child without parent traps');

      // A dead gate must not leave its worker alive and make crouter wait for
      // a process it still owns. Kill only the gate recorded for this fixture.
      reset();let old=sessionDirs();const broken=startRun(shell,[...entry,'--fixture-hold'],env);await launched();
      const brokenSession=await waitSession(old,'owner.json');const gateRecord=json(path.join(brokenSession,'owner.json'));const workerRecord=json(path.join(brokenSession,'worker.json'));
      try {signalFixture(gateRecord,'SIGKILL');await until(()=>stopped(gateRecord.pid),'fixture gate did not exit');write(exitClient);result=await finish(broken,'parent must reap worker after gate crash');assert.equal(result.code,0,result.err);assertOwnedStopped();assert.equal(fs.existsSync(ready),false);}
      finally {if(!broken.done()){signalFixture(workerRecord);await finish(broken,'baseline fixture cleanup');}}
      console.log('ok gate crash during loading: original parent reaps the registered worker independently');

      // Before the gate imports, hold its wrapper at an explicit marker. The
      // parent must stop its registered child instead of waiting for import.
      reset();const delayedNode=path.join(dir,'node-with-held-gate'),gateHeld=path.join(dir,'gate-held'),gateRelease=path.join(dir,'gate-release');remove(gateHeld,gateRelease);
      fs.writeFileSync(delayedNode,`#!/bin/sh\ncase "$1:$2" in *splash-session.js:wait) printf '%s' "$$" > ${quote(gateHeld)}.tmp.$$ && mv -f ${quote(gateHeld)}.tmp.$$ ${quote(gateHeld)}; while [ ! -f ${quote(gateRelease)} ]; do sleep 0.05; done ;; esac\nexec ${quote(process.execPath)} "$@"\n`,{mode:0o755});
      old=sessionDirs();const earlyStop=startRun(shell,entry,{...env,NODE_BIN:delayedNode});
      const earlySession=await waitSession(old,'worker.json');await until(()=>fs.existsSync(gateHeld),'gate wrapper never held');assert.equal(fs.existsSync(path.join(earlySession,'owner.json')),false);
      const heldPid=Number(fs.readFileSync(gateHeld));
      await until(()=>fs.existsSync(path.join(earlySession,'gate.json')),'parent did not register the held gate child');
      assert.equal(json(path.join(earlySession,'gate.json')).pid,heldPid);
      for(const record of ['gate.json','worker.json'])assert.equal(fs.statSync(path.join(earlySession,record)).mode&0o777,0o600);
      try {earlyStop.kill('SIGTERM');await finish(earlyStop,'early interrupt must stop held gate');assert.ok(gone(heldPid),'unimported gate child remained alive');assert.equal(fs.readFileSync(cleanup,'utf8'),'cleaned');assert.ok(fs.existsSync(path.join(earlySession,'cancelled')));assert.equal(fs.existsSync(path.join(earlySession,'owner.json')),false);}
      finally {write(gateRelease);if(!earlyStop.done())await finish(earlyStop,'baseline held gate cleanup');}
      console.log('ok early interrupt before gate import: registered gate and worker stop without waiting for readiness');

      reset();const originalProvider=fs.readFileSync(providerFile,'utf8');fs.appendFileSync(providerFile,`\nPOST_STOP="$POST_STOP; false"\n`);
      const dirsBefore=sessionDirs();proc=startRun(shell,entry,env);await launched();write(release);result=await finish(proc,'cleanup-failure client did not exit');assert.equal(result.code,0,result.err);
      const failedCleanup=fs.readdirSync(dir).find(name=>!dirsBefore.has(name)&&name.startsWith('crouter-local-session.')&&fs.existsSync(path.join(dir,name,'cleanup-failed')));
      assert.ok(failedCleanup,'failed cleanup evidence must be preserved');fs.writeFileSync(providerFile,originalProvider);
      console.log('ok cleanup failure keeps private diagnostics');
    }
    assert.equal(upstream.listening,true);console.log('ok '+provider+': early entry, queued request, loading exit, startup failure, synchronous override and owned cleanup');
  }
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  for(const proc of children)proc.kill('SIGTERM');
  if(upstream){upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));}
  fs.rmSync(tmp,{recursive:true,force:true});
});
