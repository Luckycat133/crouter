'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {identity}=require('../lib/session-process.js');
const {writeRecord}=require('../lib/splash-registry.js');
const {expectedBinding,makeLeaseBinding,validateReceipt,readLease,safeJson}=require('../lib/splash-lease.js');

function fixture(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'splash-lease-record-')));
  const kind='qwen36',model='hauhau/qwen3.6-35b-a3b',port=12345,cap=262144,binary='fixture-native';
  const target=path.join(root,'target'),draft=path.join(root,'draft'),state=path.join(root,'state');
  for(const p of [target,draft,state,path.join(state,kind)])fs.mkdirSync(p,{mode:0o700});
  const file=path.join(state,kind,'server.json'),token=crypto.randomUUID(),owner=identity(process.pid);
  const processRecord={pid:owner.pid,stamp:owner.stamp};
  const record={schema:1,phase:'ready',model,target,draft,port,binary,process:processRecord,instance:'fixture-instance',leases:[{token,session:processRecord}]};
  writeRecord(file,record);
  const expected=expectedBinding({kind,state,model,target,draft,binary,port,cap,token,owner});
  const raw={lease:token,model,url:'http://127.0.0.1:'+port,context:131072,binding:makeLeaseBinding(kind,state,record,token,owner)};
  const receipt=validateReceipt(raw,expected);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {root,file,expected,raw,receipt,record,token,owner};
}
test('exact lease binding survives unrelated sibling lease updates without tying authority to recordSeal',async(t)=>{
  const f=fixture(t);
  assert.deepEqual((await readLease(f.receipt)).process,f.record.process);
  const sibling={token:crypto.randomUUID(),session:f.record.process};
  const extra={...f.record,leases:[...f.record.leases,sibling]};
  writeRecord(f.file,extra);assert.equal((await readLease(f.receipt)).leases.length,2);
  writeRecord(f.file,{...f.record});assert.equal((await readLease(f.receipt)).leases.length,1);
});
test('receipt rejects mismatched owner, selected source, root, native instance/birth and context before trusting it',t=>{
  const f=fixture(t);
  const mutations=[
    r=>r.lease=crypto.randomUUID(),r=>r.context=f.expected.cap+1,r=>r.url='http://127.0.0.1:1',
    r=>r.binding.root=f.root,r=>r.binding.configuration='0'.repeat(64),r=>r.binding.kind='inkling',
    r=>r.binding.owner.stamp='bad',r=>r.binding.owner.pid=2,r=>r.binding.process.pid=1,
    r=>r.binding.instance='',r=>delete r.binding,r=>r.binding.schema=2,
  ];
  for(const mutate of mutations){const bad=structuredClone(f.raw);mutate(bad);assert.throws(()=>validateReceipt(bad,f.expected),/lease or native endpoint identity/);}
  assert.ok(Object.isFrozen(f.receipt));assert.ok(Object.isFrozen(f.receipt.binding.process));
});
test('validly sealed but changed generation, missing token, wrong lease owner and draining state fail closed',async(t)=>{
  const f=fixture(t);
  const mutations=[
    r=>r.instance='other-instance',r=>r.process={...r.process,stamp:'wrong-birth'},r=>r.target=f.root,
    r=>r.port=12346,r=>r.leases=[],r=>r.leases[0].session={pid:2,stamp:'foreign'},
    r=>{r.phase='draining';r.leases=[];r.drain={token:f.token,stopped:false};},
  ];
  for(const mutate of mutations){const bad=structuredClone(f.record);mutate(bad);writeRecord(f.file,bad);await assert.rejects(readLease(f.receipt));}
  writeRecord(f.file,f.record);assert.equal((await readLease(f.receipt)).instance,'fixture-instance');
});
test('tampered seal and symlink or FIFO snapshot never become receipt authority',async(t)=>{
  const f=fixture(t),saved=fs.readFileSync(f.file);
  const tampered=JSON.parse(saved);tampered.instance='bad';fs.writeFileSync(f.file,JSON.stringify(tampered));
  await assert.rejects(readLease(f.receipt),/identity cannot be verified/);
  const legacy=JSON.parse(saved);delete legacy.phase;delete legacy.recordSeal;
  fs.writeFileSync(f.file,JSON.stringify(legacy));
  await assert.rejects(readLease(f.receipt),/identity cannot be verified/,
    'a newly committed receipt must not be downgraded to a legacy unsealed record');
  const other=path.join(f.root,'other.json');fs.writeFileSync(other,saved);
  fs.unlinkSync(f.file);fs.symlinkSync(other,f.file);
  await assert.rejects(readLease(f.receipt));assert.deepEqual(fs.readFileSync(other),saved);
  fs.unlinkSync(f.file);execFileSync('mkfifo',[f.file]);
  await assert.rejects(safeJson(f.file),/cannot be verified/);
});
test('concurrent atomic sibling lease replacements preserve a healthy exact owner',{timeout:10000},async(t)=>{
  const f=fixture(t),sibling={token:crypto.randomUUID(),session:f.record.process};
  let count=0;
  const timer=setInterval(()=>writeRecord(f.file,{...f.record,leases:++count%2?[...f.record.leases,sibling]:f.record.leases}),7);
  try{
    for(let i=0;i<20;i++)assert.ok((await readLease(f.receipt)).leases.some(l=>l.token===f.token));
    assert.ok(count>0,'fixture did not concurrently replace records');
  }finally{clearInterval(timer);writeRecord(f.file,f.record);}
});
