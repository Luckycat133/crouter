'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {identity}=require('../lib/session-process.js');
const {plan}=require('../lib/local-runtime-plan.js');
const {modelKey,writeRecord,read}=require('../lib/local-runtime-registry.js');
const {expectedBinding,makeLeaseBinding,validateReceipt,readLease}=require('../lib/local-runtime-lease.js');
const {readJson,readJsonSync}=require('../lib/registry-snapshot.js');
async function fixture(t,backend='mlx-vlm'){
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'registered-lease-'))),source=path.join(dir,'source'),root=path.join(dir,'state');fs.mkdirSync(source);fs.mkdirSync(root);
 const raw={schema:1,provider:backend,backend,id:'fixture/owned',source,binary:process.execPath,python:process.execPath,draft:null,mmproj:null,nativePort:12345,adapterPort:12346,contextTokens:8192,maxOutputTokens:null,effort:null,extraArgs:[],profileSha256:'a'.repeat(64)};
 const p=plan(raw),key=modelKey(p),file=path.join(root,key,'server.json');fs.mkdirSync(path.dirname(file));
 const children=[];t.after(async()=>{for(const c of children)if(c.exitCode===null&&c.signalCode===null){c.kill('SIGTERM');await once(c,'close');}fs.rmSync(dir,{recursive:true,force:true});});
 async function native(){const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});children.push(c);await once(c,'spawn');const p=identity(c.pid);assert.ok(p);return {pid:p.pid,stamp:p.stamp};}
 const owner=identity(process.pid),processRecord={pid:owner.pid,stamp:owner.stamp},token=crypto.randomUUID();
 const r={schema:1,key,phase:'ready',verified:true,plan:p,native:await native(),adapter:backend==='splash'?null:await native(),instance:backend==='splash'?'fixture-instance':null,leases:[{token,session:processRecord}]};writeRecord(file,r);
 const expected=expectedBinding(raw,root,token,owner),result={key,lease:token,context:4096,url:expected.url,model:p.id,binding:makeLeaseBinding(root,r,token,owner)},receipt=validateReceipt(result,expected);
 return {dir,raw,root,key,file,r,owner,token,expected,result,receipt};
}
test('receipt is bound to independent selected plan, exact owner token, runtime key and immutable pair',async t=>{
 const f=await fixture(t),mutations=[r=>r.lease=crypto.randomUUID(),r=>r.key='splash-'+'1'.repeat(24),r=>r.url='http://127.0.0.1:1',r=>r.context=8193,r=>r.context=null,r=>r.binding.root=f.dir,r=>r.binding.configuration='0'.repeat(64),r=>r.binding.owner.stamp='different',r=>r.binding.adapter=null,r=>r.binding.native.pid=1,r=>r.binding.adapter.pid=r.binding.native.pid,r=>r.binding.instance='unexpected'];
 for(const mutate of mutations){const bad=structuredClone(f.result);mutate(bad);assert.throws(()=>validateReceipt(bad,f.expected),/lease or endpoint identity/);}
 assert.ok(Object.isFrozen(f.receipt.binding.native));assert.ok(Object.isFrozen(f.receipt.binding.adapter));assert.deepEqual((await readLease(f.receipt)).native,f.r.native);
});
test('one ready token cannot authorize changed native/adapter generation, owner or sealed plan',async t=>{
 const f=await fixture(t),mutations=[r=>r.native.stamp='different',r=>r.adapter.stamp='different',r=>r.leases=[],r=>r.leases[0].session.stamp='different',r=>{r.phase='draining';r.leases=[];r.drain={token:f.token,adapterStopped:false,nativeStopped:false};},r=>delete r.phase];
 for(const mutate of mutations){const bad=structuredClone(f.r);mutate(bad);writeRecord(f.file,bad);await assert.rejects(readLease(f.receipt));}
 writeRecord(f.file,f.r);assert.equal((await readLease(f.receipt)).leases[0].token,f.token);
});
test('registered native Splash retains instance and nullable context semantics',async t=>{
 const f=await fixture(t,'splash');assert.equal(f.receipt.binding.adapter,null);
 const bad=structuredClone(f.r);bad.instance='other-native-generation';writeRecord(f.file,bad);await assert.rejects(readLease(f.receipt));
 const unknown={...f.raw,contextTokens:null},expected=expectedBinding(unknown,f.root,f.token,f.owner);
 // An independently selected unknown client limit can carry an unknown
 // native limit, but not a mismatched source plan.
 const result={...f.result,context:null,binding:{...f.result.binding,configuration:expected.configuration}};
 assert.equal(validateReceipt(result,expected).context,null);await assert.rejects(readLease(validateReceipt(result,expected)));
});
test('bounded FD snapshot rejects corrupt seal, oversize, symlink and FIFO without opening a different document',async t=>{
 const f=await fixture(t),saved=fs.readFileSync(f.file);const tampered=JSON.parse(saved);tampered.verified=false;fs.writeFileSync(f.file,JSON.stringify(tampered));await assert.rejects(readLease(f.receipt));
 fs.writeFileSync(f.file,Buffer.from([0x7b,0xff,0x7d]));assert.throws(()=>readJsonSync(f.file));await assert.rejects(readJson(f.file));
 fs.writeFileSync(f.file,Buffer.alloc(8*1024*1024+1));assert.throws(()=>read(f.file));await assert.rejects(readJson(f.file));
 const other=path.join(f.dir,'other.json');fs.writeFileSync(other,saved);fs.unlinkSync(f.file);fs.symlinkSync(other,f.file);await assert.rejects(readLease(f.receipt));assert.throws(()=>read(f.file));assert.deepEqual(fs.readFileSync(other),saved);
 fs.unlinkSync(f.file);execFileSync('mkfifo',[f.file]);await assert.rejects(readJson(f.file));assert.throws(()=>readJsonSync(f.file));
});
test('sibling atomic changes do not revoke exact immutable receipt or block regular fd snapshots',{timeout:10000},async t=>{
 const f=await fixture(t),sibling={token:crypto.randomUUID(),session:f.r.leases[0].session};let count=0;
 const timer=setInterval(()=>writeRecord(f.file,{...f.r,leases:++count%2?[...f.r.leases,sibling]:f.r.leases}),7);
 try{for(let i=0;i<20;i++)assert.ok((await readLease(f.receipt)).leases.some(l=>l.token===f.token));assert.ok(count>0);}finally{clearInterval(timer);writeRecord(f.file,f.r);}
});
test('late native peer after adapter-side cancellation is destroyed before any HTTP writer is attached',{timeout:10000},async t=>{
 const http=require('node:http'),net=require('node:net');
 const {createMlxAdapterServer,resolveMlxConfig}=await import('../lib/anthropic-openai-proxy.mjs');
 const sockets=new Set();let calls=0;
 const native=http.createServer((req,res)=>{calls++;req.resume();res.end(JSON.stringify({choices:[{message:{content:'owned'},finish_reason:'stop'}]}));});
 native.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s));});native.listen(0,'127.0.0.1');await once(native,'listening');
 let entered,unblock,held,attempts=0;
 const arrived=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>unblock=resolve);
 const policy={
  async preparePeer(signal){
   const socket=net.createConnection({host:'127.0.0.1',port:native.address().port});socket.on('error',()=>{});await once(socket,'connect');
   if(++attempts===1){held=socket;entered(signal);await barrier;} // deliberately ignore cancellation while blocked
   return socket;
  },
 };
 const adapter=createMlxAdapterServer(resolveMlxConfig([], {MLX_MODEL:'fixture',MLX_UPSTREAM_HOST:'127.0.0.1',MLX_UPSTREAM_PORT:String(native.address().port)}),policy);
 adapter.listen(0,'127.0.0.1');await once(adapter,'listening');
 t.after(async()=>{unblock();held?.destroy();adapter.closeAllConnections();for(const s of sockets)s.destroy();await Promise.all([new Promise(r=>adapter.close(r)),new Promise(r=>native.close(r))]);});
 const body=JSON.stringify({model:'fixture',max_tokens:8,messages:[{role:'user',content:'synthetic'}]});
 function request(onResponse){const req=http.request({host:'127.0.0.1',port:adapter.address().port,path:'/v1/messages',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}},onResponse);req.on('error',()=>{});req.end(body);return req;}
 const cancelled=request(res=>res.resume());const signal=await arrived;
 const observed=signal.aborted?Promise.resolve():once(signal,'abort');cancelled.destroy();await observed;unblock();
 const deadline=Date.now()+5000;while(!held.destroyed){assert.ok(Date.now()<deadline,'uncooperative late peer remained attached');await new Promise(r=>setTimeout(r,10));}
 assert.equal(calls,0,'cancelled input opened a native HTTP request');
 const response=await new Promise(resolve=>request(res=>{let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}));}));
 assert.equal(response.status,200);assert.match(response.text,/owned/);assert.equal(calls,1);
});
