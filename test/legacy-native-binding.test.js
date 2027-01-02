'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),net=require('node:net');
const {execFile,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {parseListener,listener,preset,validateNative,healthBinding,adapterIdentity,validateReady,binding}=require('../lib/legacy-local-runtime.js');
const mod=path.resolve(__dirname,'../lib/legacy-local-runtime.js');
const current={pid:111,stamp:'native-generation'},adapter={pid:222,stamp:'adapter-generation'};
const plan=preset('llama-cpp','inkling-2-mini-unbound-v3',524288);
const receipt={...plan,backend:'llama-cpp',source:'/synthetic/weights.gguf',upstreamModel:plan.model,native:current};
const health={service:'crouter-mlx-anthropic-adapter',model:plan.model,upstream:'127.0.0.1:8085',upstream_model:plan.model,inherit_defaults:true};
test('listener transcript requires one exact current-user process and owner',()=>{
 assert.equal(parseListener('p321\nu501\n',501),321);
 for(const rows of ['','p321','u501\np321','p321\nu502','p321\nu501\nu501','p321\nu501\np321\nu501','p1\nu501','p999999999999999999999\nu501','p321\nu501\nunknown'])assert.equal(parseListener(rows,501),null,rows);
});
test('wildcard fallback needs one actual matching listener address, never an unrelated port owner',()=>{
 for(const host of ['*','0.0.0.0','127.0.0.1','[::]','[::ffff:127.0.0.1]','[::ffff:7f00:1]','::ffff:127.0.0.1','::'])assert.equal(parseListener('p321\nu501\nn'+host+':8085\n',501,8085),321,host);
 assert.equal(parseListener('p321\nu501\nn*:8085 (LISTEN)\n',501,8085),321);
 for(const rows of ['p321\nu501','p321\nu501\nn*:8086','p321\nu501\nn192.0.2.5:8085','p321\nu501\nn*:8085\nn*:8085','p321\nu502\nn*:8085'])assert.equal(parseListener(rows,501,8085),null,rows);
});
test('a hidden occupied socket is not mistaken for an empty port when inspection supplies no rows',async()=>{
 const lookup=async()=>'',identify=async()=>{throw Error('must not infer PID');};
 await assert.rejects(listener(8085,{lookup,identify,absent:async()=>false,uid:501}),/occupied|verified/);
 assert.equal(await listener(8085,{lookup,identify,absent:async()=>true,uid:501}),null);
});
test('an exact listener prevents an unrelated broad fallback; duplicate and foreign evidence stays closed',async()=>{
 let queries=0;const lookup=async()=>{queries++;return 'p321\nu502';};
 await assert.rejects(listener(8085,{lookup,identify:async()=>current,absent:async()=>true,uid:501}),/occupied|verified/);
 assert.equal(queries,1);
});
test('stock lsof works when the PATH contains ps but not lsof, through an actual current-UID loopback listener',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-legacy-inspect-')),server=net.createServer();
 server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});});
 const ps=execFileSync('sh',['-c','command -v ps'],{encoding:'utf8'}).trim();fs.symlinkSync(ps,path.join(dir,'ps'));
 const result=await new Promise((resolve,reject)=>execFile(process.execPath,['-e','require(process.argv[1]).listener(Number(process.argv[2])).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1})',mod,String(server.address().port)],{env:{PATH:dir,LANG:'C'},timeout:5000},(error,stdout,stderr)=>error?reject(Error(stderr||error.message)):resolve(JSON.parse(stdout))));
 assert.equal(result.pid,process.pid);assert.equal(typeof result.stamp,'string');
});
test('native plan preserves exact GGUF realpath, alias and context, not an advertised friendly model alone',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-legacy-plan-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const real=path.join(dir,'weights.gguf'),alias=path.join(dir,'symlink.gguf');fs.writeFileSync(real,'fixture');fs.symlinkSync(real,alias);
 const h={status:'ok'},models={data:[{id:plan.model}]},props={model_path:alias,default_generation_settings:{n_ctx:524288}},declared={model_path:real,alias:plan.model,context_tokens:524288};
 assert.deepEqual(validateNative(plan,dir,h,models,props,declared),{backend:'llama-cpp',upstreamModel:plan.model,source:real});
 for(const bad of [{...declared,alias:'other'},{...declared,context_tokens:1048576},{...declared,model_path:'relative.gguf'}])assert.throws(()=>validateNative(plan,dir,h,models,props,bad));
 assert.throws(()=>validateNative(plan,dir,h,models,{...props,default_generation_settings:{n_ctx:524287}},declared));
});
test('new adapters must report exact native generation; registered and mismatched legacy markers are not adopted',()=>{
 assert.equal(healthBinding(receipt,health,{allowUnbound:true}),false);
 assert.throws(()=>healthBinding(receipt,health));
 assert.equal(healthBinding(receipt,{...health,legacy_native_binding:{schema:1,native:current}}),true);
 for(const bad of [{...health,registered_native_binding:1},{...health,legacy_native_binding:{schema:1,native:{...current,stamp:'old'}}},{...health,inherit_defaults:false},{...health,upstream:'127.0.0.1:8082'}])assert.throws(()=>healthBinding(receipt,bad,{allowUnbound:true}));
});
test('only the captured startup child is treated as managed even if an external adapter reports the same marker',async()=>{
 const marked={...health,legacy_native_binding:{schema:1,native:current}},calls=[];
 const io={listener:async port=>port===8085?current:adapter,probe:async(r,port,route,timeout)=>{calls.push({r,port,route,timeout});return marked;}};
 const borrowed=await adapterIdentity(receipt,null,io),owned=await adapterIdentity(receipt,adapter,io);
 assert.equal(borrowed.bound,false);assert.equal(owned.bound,true);assert.deepEqual(calls,[{r:adapter,port:11441,route:'/health',timeout:1000},{r:adapter,port:11441,route:'/health',timeout:1000}]);
 const count=calls.length;await assert.rejects(adapterIdentity(receipt,{...adapter,stamp:'other'},io),/startup child/);assert.equal(calls.length,count);
});
test('the gate receipt validates provider/model/origin and refuses malformed or cross-generation process identities',()=>{
 const r={...receipt,adapter,bound:true};assert.equal(validateReady(r,{provider:'llama-cpp',model:plan.model,url:'http://127.0.0.1:11441'}).adapter.pid,222);
 for(const change of [{nativePort:8081},{adapter:current},{bound:1},{native:{pid:0,stamp:'bad'}},{upstreamModel:'other'}])assert.throws(()=>validateReady({...r,...change}));
 assert.throws(()=>validateReady(r,{url:'http://127.0.0.1:11439'}));assert.throws(()=>binding({...receipt,provider:'constructor'}));
});
