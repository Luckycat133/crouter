#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawn} = require('node:child_process');
const source = path.resolve(__dirname,'../lib/splash-session.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'crouter-splash-session-'));
const pause = ms => new Promise(r=>setTimeout(r,ms));
const childProcesses = new Set();
let upstream;
async function run(args) {
  const child = spawn(process.execPath,args,{stdio:['ignore','pipe','pipe']});
  let out='',err=''; child.stdout.on('data',x=>out+=x); child.stderr.on('data',x=>err+=x);
  const code = await new Promise(r=>child.on('close',r));return {code,out,err};
}
async function waitFile(file) {
  const end=Date.now()+5000;
  while(Date.now()<end) { if(fs.existsSync(file)) return JSON.parse(fs.readFileSync(file));await pause(10); }
  throw new Error('timed out waiting for frontend');
}
function request(url,body='body-sentinel',route='/v1/messages') {
  const result={};
  result.response=new Promise((resolve,reject)=>{
    const req=http.request(url+route,{method:'POST',headers:{'content-type':'application/json'}},res=>{
      let data='';res.on('data',chunk=>data+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:data}));res.on('error',reject);
    });result.req=req;req.on('error',reject);req.end(body);
  });return result;
}
let sequence=0;
async function start(delay,context=262144,fail=false,early=false) {
  const dir=path.join(tmp,'case-'+ ++sequence),lib=path.join(dir,'lib'),session=path.join(dir,'session');
  fs.mkdirSync(lib,{recursive:true});fs.mkdirSync(session);
  const gate=path.join(lib,'splash-session.js');fs.copyFileSync(source,gate);
  const released=path.join(dir,'released'),started=path.join(dir,'acquire-started');
  fs.writeFileSync(path.join(lib,'splash-runtime.js'),`
const fs=require('node:fs');
const args=process.argv.slice(2);
if(args[0]==='release'){fs.appendFileSync(${JSON.stringify(released)},args[3]+'\\n');process.exit(0);}
fs.writeFileSync(${JSON.stringify(started)},String(process.pid));
let timer=setTimeout(()=>{${fail ? "console.error('fixture startup failure');process.exit(1);" : `process.stdout.write(JSON.stringify({lease:'owned-test-lease',context:${context},model:args[3],url:'http://127.0.0.1:'+args[6]}));`}},${delay});
process.on('SIGTERM',()=>{clearTimeout(timer);process.exit(1);});
`);
  const target=path.join(dir,'target'),draft=path.join(dir,'draft');fs.mkdirSync(target);fs.mkdirSync(draft);
  const child=spawn(process.execPath,[gate,'serve',session,'qwen36',path.join(dir,'state'),'hauhau/qwen3.6-35b-a3b',target,draft,String(upstream.address().port),'262144',String(process.pid),'fake-splash','10'],{stdio:['ignore','pipe','pipe']});
  childProcesses.add(child);let err='';child.stderr.on('data',x=>err+=x);
  const exit=new Promise(resolve=>child.on('close',code=>{childProcesses.delete(child);resolve(code);}));
  const frontend=await waitFile(path.join(session,early?'owner.json':'frontend.json'));
  if(early) { const deadline=Date.now()+2000;while(!fs.existsSync(started)&&Date.now()<deadline) await pause(5);assert.ok(fs.existsSync(started)); }
  return {dir,gate,session,child,exit,frontend,released,started,error:()=>err};
}
async function stop(instance) {
  const result=await run([instance.gate,'stop',instance.session]);assert.equal(result.code,0,result.err);assert.equal(await instance.exit,0,instance.error());
}
(async()=>{
  let seen=[];
  upstream=http.createServer((req,res)=>{
    let body='';req.on('data',x=>body+=x);req.on('end',()=>{
      seen.push({url:req.url,body,headers:req.headers});
      if(req.url==='/stream') {res.writeHead(201,{'content-type':'text/event-stream','x-native':'yes'});res.write('event: content_block_delta\ndata: {"partial_json":"{\\"x\\":"}\n\n');setTimeout(()=>res.end('event: message_stop\ndata: {}\n\n'),25);}
      else {res.writeHead(202,{'x-native':'unchanged'});res.end(body);}
    });
  });await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
  const began=Date.now(),cold=await start(1000);
  assert.ok(Date.now()-began<900,'frontend must open before backend startup');assert.equal(cold.frontend.loading,true);
  const held=request(cold.frontend.url,'body-sentinel');await pause(200);assert.equal(seen.length,0);
  const forwarded=await held.response;assert.equal(forwarded.status,202);assert.equal(forwarded.body,'body-sentinel');assert.equal(forwarded.headers['x-native'],'unchanged');assert.equal(seen.length,1);assert.equal(seen[0].headers.host,'127.0.0.1:'+upstream.address().port);
  const stream=await request(cold.frontend.url,'tool-payload','/stream').response;assert.equal(stream.status,201);assert.match(stream.body,/content_block_delta/);assert.match(stream.body,/message_stop/);assert.equal(stream.headers['x-native'],'yes');
  await stop(cold);assert.equal(fs.readFileSync(cold.released,'utf8'),'owned-test-lease\n');assert.equal(upstream.listening,true);
  console.log('ok - early frontend, delayed single forwarding, native status/headers/SSE and exact lease release');

  seen=[];const cancelled=await start(800);const pending=request(cancelled.frontend.url,'cancelled-body');pending.response.catch(()=>{});pending.req.destroy();await pause(1000);assert.equal(seen.length,0);await stop(cancelled);console.log('ok - cancelled loading request never reaches native backend');

  seen=[];const mismatch=await start(700,131072);const rejected=await request(mismatch.frontend.url).response;assert.equal(rejected.status,503);assert.match(rejected.body,/131072/);assert.match(rejected.body,/SPLASH_WAIT_FOR_READY=1 crouter splash --model hauhau\/qwen3.6-35b-a3b/);assert.equal(seen.length,0);await stop(mismatch);console.log('ok - reduced automatic context fails closed without truncation or forwarding');

  const warm=await start(0,131072);assert.equal(warm.frontend.context,131072);assert.equal(warm.frontend.loading,false);assert.equal((await request(warm.frontend.url).response).status,202);await stop(warm);console.log('ok - already ready backend supplies actual client context');

  seen=[];const failure=await start(700,262144,true);const failed=await request(failure.frontend.url).response;assert.equal(failed.status,503);assert.match(failed.body,/could not load/);assert.equal(seen.length,0);await stop(failure);assert.equal(fs.existsSync(failure.released),false);console.log('ok - background startup failure returns actionable API error without fallback');

  const interrupted=await start(5000);await stop(interrupted);assert.equal(fs.existsSync(interrupted.released),false);console.log('ok - stop during loading cancels only owned acquisition child');

  const early=await start(5000,262144,false,true);await stop(early);const acquiringPid=Number(fs.readFileSync(early.started,'utf8'));assert.throws(()=>process.kill(acquiringPid,0),{code:'ESRCH'});console.log('ok - stop before frontend publication reaps owned acquisition');

  // A valid start time alone does not grant permission to stop another process.
  const foreign=path.join(tmp,'foreign');fs.mkdirSync(foreign);fs.writeFileSync(path.join(foreign,'owner.json'),JSON.stringify({...cold.frontend,pid:process.pid,stamp:require('node:child_process').execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',env:{...process.env,LC_ALL:'C',LANG:'C'}}).trim()}));
  const refused=await run([cold.gate,'stop',foreign]);assert.notEqual(refused.code,0);assert.match(refused.err,/identity changed/);console.log('ok - foreign process is never signaled');
  const badStamp=JSON.parse(fs.readFileSync(path.join(foreign,'owner.json')));badStamp.stamp='wrong-start-time';fs.writeFileSync(path.join(foreign,'owner.json'),JSON.stringify(badStamp));const unknown=await run([cold.gate,'stop',foreign]);assert.notEqual(unknown.code,0);assert.match(unknown.err,/cannot be verified/);console.log('ok - live owner with unverifiable stamp is preserved and reported');

  for(const entry of fs.readdirSync(tmp,{recursive:true})) if(String(entry).endsWith('.log')) assert.ok(!fs.readFileSync(path.join(tmp,entry),'utf8').includes('body-sentinel'));
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{
  for(const child of childProcesses) child.kill('SIGTERM');
  if(upstream) await new Promise(r=>upstream.close(r));
  fs.rmSync(tmp,{recursive:true,force:true});
});
