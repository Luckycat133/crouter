'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const cp=require('node:child_process');
const {test,after}=require('node:test');

const implementation=path.join(__dirname,'../lib/local-model-profiles.js');
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'crouter-profile-write-limits-')));
const model='/fixture/model',one=1024*1024;
const row=(i,location=model)=>({provider:'mlx-vlm',id:'model-'+i,source:location});
const encode=(models,pretty=false)=>JSON.stringify({schema:1,models},null,pretty?2:undefined)+'\n';
let count=0;
function fixture(original){
  // Real bounded filesystem publication, rather than a VM stand-in with
  // unmodeled descriptor identity/mode. Existing limit and exact-byte
  // assertions apply to the actual CLI and its private staging/lock paths.
  const base=path.join(root,String(++count)),config=path.join(base,'config'),source=path.join(base,'model'),home=path.join(base,'home');
  for(const dir of [config,source,home])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(config,'local-models.json');
  fs.writeFileSync(file,original,{mode:0o600});
  const env={PATH:process.env.PATH,HOME:home,CROUTER_LOCAL_MODELS_FILE:file,LANG:'C.UTF-8',TMPDIR:base};
  function cli(...args){
    const result=cp.spawnSync(process.execPath,[implementation,...args],{env,encoding:'utf8',maxBuffer:2*one,timeout:30000});
    if(result.error)throw result.error;
    return {code:result.status,output:result.stdout,stderr:result.stderr};
  }
  const add=(id,...extra)=>cli('register','mlx-vlm',id,'--source',source,...extra);
  const list=()=>cli('list','mlx-vlm');
  const contents=()=>fs.readFileSync(file,'utf8');
  return {add,list,contents,config,file};
}
function untouched(f,original){
  assert.equal(f.contents(),original);
  assert.deepEqual(fs.readdirSync(f.config),[path.basename(f.file)]);
}
after(()=>fs.rmSync(root,{recursive:true,force:true}));

test('registration at the maximum profile count leaves a readable inventory',()=>{
  const before=encode(Array.from({length:4095},(_,i)=>row(i)));
  const f=fixture(before);
  assert.equal(f.add('new-last-slot').code,0);
  assert.equal(f.list().output.split('\n').length,4096);
  const saved=f.contents();
  const rejected=f.add('over-the-limit');
  assert.equal(rejected.code,1);
  assert.match(rejected.stderr,/too many model profiles/);
  untouched(f,saved);
  assert.equal(f.add('new-last-slot','--replace','--context','4096').code,0);
  assert.equal(f.list().output.split('\n').length,4096);
});

test('registration refuses to replace a readable compact UTF-8 file with oversized output',()=>{
  const rows=Array.from({length:1500},(_,i)=>row(i,'/fixture/'+'界'.repeat(210)));
  const original=encode(rows);
  assert.ok(Buffer.byteLength(original)<one);
  const pretty=encode([...rows,row('incoming')],true);
  assert.ok(pretty.length<one&&Buffer.byteLength(pretty)>one);
  const f=fixture(original);
  assert.equal(f.list().code,0);
  const refused=f.add('incoming');
  assert.equal(refused.code,1);
  assert.match(refused.stderr,/output exceeds 1 MiB/);
  untouched(f,original);
  assert.equal(f.list().output.split('\n').length,rows.length);
});
