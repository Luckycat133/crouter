'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {runOperation}=require('../lib/interactive-child.js');
const {parseInventory}=require('../lib/home-inventory.js');
const tick=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(predicate){
  const end=Date.now()+5000;
  while(Date.now()<end){if(predicate())return;await tick(30);}
  assert.fail('fixture did not reach expected ready state');
}
function listeners(){return ['SIGINT','SIGTERM','SIGHUP'].map(x=>process.listenerCount(x));}
test('capture is lossless UTF-8 and ordinary exit keeps no signal listeners',async()=>{
  const before=listeners();
  const result=await runOperation(process.execPath,['-e','process.stdout.write("中文👩‍💻")'],{capture:true});
  assert.deepEqual(result,{code:0,signal:null,stdout:'中文👩‍💻'});assert.deepEqual(listeners(),before);
});
test('invalid UTF-8 cannot be accepted as inventory text',async()=>{
  await assert.rejects(runOperation(process.execPath,['-e','process.stdout.write(Buffer.from([0xff]))'],{capture:true}),
    error=>error.kind==='output');
});
test('overflow stops the read-only capture even when the child ignores TERM',async()=>{
  const before=listeners();
  await assert.rejects(runOperation(process.execPath,['-e','process.on("SIGTERM",()=>{});process.stdout.write(Buffer.alloc(8192));setInterval(()=>{},100)'],
    {capture:true,maxBytes:1024,timeoutMs:5000}),error=>error.kind==='limit');
  assert.deepEqual(listeners(),before);
});
test('deadline stops a silent capture and removes all process handlers',async()=>{
  const before=listeners();
  await assert.rejects(runOperation(process.execPath,['-e','setInterval(()=>{},100)'],{capture:true,timeoutMs:200}),error=>error.kind==='timeout');
  assert.deepEqual(listeners(),before);
});
test('abort reaches both the captured status helper and its spawned worker',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-interaction-child-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const worker='const fs=require("fs"),p=process.argv[1];process.on("SIGTERM",()=>{fs.writeFileSync(p+".stopped","");process.exit()});fs.writeFileSync(p,"");setInterval(()=>{},100)';
  const parent='const fs=require("fs"),cp=require("child_process"),p=process.argv[1];cp.spawn(process.execPath,["-e",process.argv[2],p+"/worker"],{stdio:"inherit"});process.on("SIGTERM",()=>{fs.writeFileSync(p+"/parent.stopped","");process.exit()});fs.writeFileSync(p+"/parent","");setInterval(()=>{},100)';
  const control=new AbortController(),before=listeners();
  const result=runOperation(process.execPath,['-e',parent,dir,worker],{capture:true,signal:control.signal});
  const rejected=assert.rejects(result,error=>error.kind==='cancelled');
  try{await waitFor(()=>fs.existsSync(path.join(dir,'parent'))&&fs.existsSync(path.join(dir,'worker')));}
  finally{control.abort();}
  await rejected;
  assert.ok(fs.existsSync(path.join(dir,'parent.stopped')));
  assert.ok(fs.existsSync(path.join(dir,'worker.stopped')));
  assert.deepEqual(listeners(),before);
});
test('a signalled inherited operation has a real nonzero status',async()=>{
  const value=await runOperation(process.execPath,['-e','process.kill(process.pid,"SIGTERM")']);
  assert.deepEqual(value,{code:143,signal:'SIGTERM'});
});
const provider={schema_version:1,name:'demo',description:'demo',status:'local',model:'alpha',hasPlan:false,hasApi:false,
  authMode:'none',keys:[{surface:'main',ref:'fixture'}],models:[{id:'alpha',name:'Alpha'}]};
test('inventory rejects scalar, malformed version, duplicate identities and non-string references',()=>{
  for(const payload of [null,[],{...provider,schema_version:2},{...provider,name:123},
    {...provider,localProfileRevision:['a'.repeat(64)]},{...provider,keys:[{surface:'main',ref:123}]},
    {...provider,models:[{id:'alpha'},{id:'alpha'}]}])
    assert.throws(()=>parseInventory(JSON.stringify(payload)),/invalid provider inventory/);
  assert.throws(()=>parseInventory(JSON.stringify(provider)+'\n'+JSON.stringify(provider)),/invalid provider inventory/);
});
test('inventory preserves same-named models across providers and distinct key surfaces',()=>{
  const first={...provider,keys:[...provider.keys,...provider.keys,{surface:'api',ref:'fixture'}]};
  const second={...provider,name:'second'};
  const rows=parseInventory(JSON.stringify(first)+'\n'+JSON.stringify(second));
  assert.deepEqual(rows.map(x=>x.name),['demo','second']);
  assert.deepEqual(rows[0].keys,[{surface:'main',ref:'fixture'},{surface:'api',ref:'fixture'}]);
});
