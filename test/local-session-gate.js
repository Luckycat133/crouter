#!/usr/bin/env node
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {spawn}=require('node:child_process');
const gate=path.resolve(__dirname,'../lib/splash-session.js');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-local-gate-'));
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const children=new Set();let server,sequence=0;
function startChild(args){const c=spawn(process.execPath,args,{stdio:['ignore','pipe','pipe']});children.add(c);let err='';c.stderr.on('data',x=>err+=x);c.exit=new Promise(r=>c.once('close',code=>{children.delete(c);r(code);}));c.errors=()=>err;return c;}
async function run(args){const c=startChild(args);return {code:await c.exit,err:c.errors()};}
async function file(name){for(let n=0;n<500;n++){if(fs.existsSync(name))return JSON.parse(fs.readFileSync(name));await pause(10);}throw new Error('missing fixture '+name);}
function request(url,body='private-body'){const out={};out.response=new Promise((resolve,reject)=>{const req=http.request(url+'/v1/messages',{method:'POST'},res=>{let data='';res.on('data',x=>data+=x);res.on('end',()=>resolve({status:res.statusCode,body:data,headers:res.headers}));res.on('error',reject);});out.req=req;req.on('error',reject);req.end(body);});return out;}
async function start(delay=700,failed=false,context=1048576,cap=1048576,options={}){
 const dir=path.join(root,'session-'+ ++sequence);fs.mkdirSync(dir);
 const workerFile=path.join(dir,'worker.js'),stopped=path.join(dir,'stopped'),url='http://127.0.0.1:'+server.address().port;
 fs.writeFileSync(workerFile,`const fs=require('node:fs');const timer=setTimeout(()=>{fs.writeFileSync(${JSON.stringify(path.join(dir,failed?'failed':'backend.json'))},${JSON.stringify(failed?'failed':JSON.stringify({url:options.backendURL??url,context,model:options.model??'inkling-2-mini:latest',service:options.service}))});},${delay});const keep=setInterval(()=>{},1000);process.on('SIGTERM',()=>{clearTimeout(timer);clearInterval(keep);fs.writeFileSync(${JSON.stringify(stopped)},'stopped');process.exit(0);});`);
 const worker=startChild([workerFile]);
 const child=startChild([gate,'wait',dir,String(worker.pid),String(process.pid),options.mode?'http://127.0.0.1:1':url,cap === null ? '' : String(cap),'inkling-2-mini:latest',...(options.mode?[options.mode]:[])]);
 const frontend=await file(path.join(dir,'frontend.json'));
 return {dir,worker,child,frontend,stopped};
}
async function stop(item){const r=await run([gate,'stop',item.dir]);assert.equal(r.code,0,r.err);assert.equal(await item.child.exit,0,item.child.errors());assert.equal(await item.worker.exit,0,item.worker.errors());assert.ok(fs.existsSync(item.stopped));}
(async()=>{
 let seen=[];
 server=http.createServer((req,res)=>{let data='';req.on('data',x=>data+=x);req.on('end',()=>{seen.push(data);res.writeHead(207,{'x-local-fixture':'unchanged'});res.end(data);});});await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const begin=Date.now(),cold=await start(900);assert.ok(Date.now()-begin<700);assert.equal(cold.frontend.context,1048576);assert.equal(cold.frontend.loading,true);
 const pending=request(cold.frontend.url);await pause(100);assert.equal(seen.length,0);const response=await pending.response;assert.equal(response.status,207);assert.equal(response.body,'private-body');assert.equal(response.headers['x-local-fixture'],'unchanged');assert.equal(seen.length,1);await stop(cold);assert.equal(server.listening,true);console.log('ok local wait - opens before ready, waits, preserves body/status and stops only its worker');
 seen=[];const cancelled=await start(500);const abandoned=request(cancelled.frontend.url,'abandoned');abandoned.response.catch(()=>{});abandoned.req.destroy();await pause(650);assert.equal(seen.length,0);await stop(cancelled);console.log('ok local wait - cancelled pending input never forwards');
 const failed=await start(350,true);const error=await request(failed.frontend.url).response;assert.equal(error.status,503);assert.match(error.body,/could not start/);await stop(failed);console.log('ok local wait - startup failure is an actionable native-shaped error');
 seen=[];const mismatch=await start(200,false,524288);const mismatchResponse=await request(mismatch.frontend.url).response;assert.equal(mismatchResponse.status,503);assert.match(mismatchResponse.body,/CROUTER_LOCAL_WAIT_FOR_READY=1/);assert.equal(seen.length,0);await stop(mismatch);console.log('ok local wait - smaller actual capacity cannot silently shrink or forward input');
 seen=[];const unknown=await start(200,false,null,null);assert.equal(unknown.frontend.context,null);assert.equal(unknown.frontend.context_pending,true);const unknownResponse=await request(unknown.frontend.url).response;assert.equal(unknownResponse.status,207);assert.equal(seen.length,1);await stop(unknown);console.log('ok local wait - unknown client and backend context stay null without inventing a cap');
 seen=[];const discovered=await start(200,false,524288,null);assert.equal(discovered.frontend.context,null);assert.equal(discovered.frontend.context_pending,true);assert.equal((await request(discovered.frontend.url).response).status,207);assert.equal(seen.length,1);await stop(discovered);console.log('ok local wait - unknown client window permits a verified positive backend window');
 seen=[];const unknownBackend=await start(200,false,null);assert.equal(unknownBackend.frontend.context,1048576);assert.equal((await request(unknownBackend.frontend.url).response).status,207);assert.equal(seen.length,1);await stop(unknownBackend);console.log('ok local wait - a missing backend limit is distinct from a smaller measured limit');
 for(const context of [0,false,'524288']){seen=[];const invalidContext=await start(100,false,context,null);assert.equal((await request(invalidContext.frontend.url).response).status,503);assert.equal(seen.length,0);await stop(invalidContext);}console.log('ok local wait - invalid backend context types and values fail closed');
 seen=[];const dynamic=await start(100,false,1048576,1048576,{mode:'songe-dynamic',service:'songe'});assert.equal((await request(dynamic.frontend.url).response).status,207);assert.equal(seen.length,1);await stop(dynamic);console.log('ok local wait - explicit Songe mode permits a verified worker-selected loopback port');
 for(const backendURL of ['https://127.0.0.1:1234','http://example.com:1234','http://user:pass@127.0.0.1:1234','http://127.0.0.1:1234/private','http://127.0.0.1:1234?query=1','http://127.0.0.1:1234#fragment']){seen=[];const invalid=await start(350,false,1048576,1048576,{mode:'songe-dynamic',service:'songe',backendURL});assert.equal((await request(invalid.frontend.url).response).status,503);assert.equal(seen.length,0);await stop(invalid);}
 for(const options of [{mode:'songe-dynamic',service:'other'},{mode:'songe-dynamic',service:'songe',model:'other-model'},{backendURL:'http://127.0.0.1:1'}]){seen=[];const invalid=await start(350,false,1048576,1048576,options);assert.equal((await request(invalid.frontend.url).response).status,503);assert.equal(seen.length,0);await stop(invalid);}console.log('ok local wait - dynamic origin, identity and model checks remain strict; fixed providers reject endpoint drift');
 seen=[];const overCap=await start(350,false,2097152,1048576,{mode:'songe-dynamic',service:'songe'});assert.equal((await request(overCap.frontend.url).response).status,503);assert.equal(seen.length,0);await stop(overCap);console.log('ok local wait - dynamic mode preserves sealed capacity checks');
 const loading=await start(5000);await stop(loading);assert.equal(fs.existsSync(path.join(loading.dir,'backend.json')),false);console.log('ok local wait - exit during loading cancels only owned worker');
 const wrong=path.join(root,'bad-owner');fs.mkdirSync(wrong);const bad=await run([gate,'wait',wrong,String(process.pid),String(process.pid),'http://127.0.0.1:'+server.address().port,'1048576','inkling-2-mini:latest']);assert.notEqual(bad.code,0);assert.match(bad.err,/ownership cannot be verified/);assert.equal(fs.existsSync(path.join(wrong,'frontend.json')),false);console.log('ok local wait - unrelated or wrong-parent worker is refused before entry');
 for(const url of ['http://example.com:1234','http://user:pass@127.0.0.1:1234','http://127.0.0.1:1234/private']){
  const dir=path.join(root,'bad-url-'+ ++sequence);fs.mkdirSync(dir);const invalid=await run([gate,'wait',dir,String(process.pid),String(process.pid),url,'1048576','inkling-2-mini:latest']);assert.notEqual(invalid.code,0);assert.match(invalid.err,/binding/);
 }
 console.log('ok local wait - remote, authenticated and path-bearing targets refused');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{for(const child of children)child.kill('SIGTERM');if(server)await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
