'use strict';
// Direct, bounded native health/catalog handshake. No credentials, redirects,
// process discovery on external hosts, or inference traffic.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const models=require('./omlx-models.js');
const session=require('./session-process.js');
const {positive}=require('./catalog-models.js');
const HEALTH_BYTES=65536,CATALOG_BYTES=2*1024*1024,PROBE_MS=5000;
const mono=()=>Number(process.hrtime.bigint()/1000000n);
const remaining=deadline=>Math.max(0,Math.floor(deadline-mono()));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function read(base,route,deadline,maxBytes) {
  return new Promise((resolve,reject)=>{
    const left=Math.min(PROBE_MS,remaining(deadline));
    if(left<=0){reject(Error('oMLX startup deadline exceeded'));return;}
    const port=Number(models.origin(base).split(':').at(-1));
    let request,response,timer,done=false,connected=false;
    const finish=(error,result)=>{
      if(done)return;
      done=true;clearTimeout(timer);
      if(error){response?.destroy();request?.destroy();reject(error);}
      else resolve(result);
    };
    request=http.request({host:'127.0.0.1',port,path:route,method:'GET',agent:false,headers:{Accept:'application/json'}},res=>{
      response=res;connected=true;
      if(done){res.destroy();return;}
      if(![200,503].includes(res.statusCode)){finish(null,{status:res.statusCode,payload:null});res.destroy();return;}
      const parts=[];let size=0;
      if(Number(res.headers['content-length'])>maxBytes){finish(Error('oMLX metadata exceeds byte limit'));return;}
      res.on('data',chunk=>{
        size+=chunk.length;
        if(size>maxBytes)finish(Error('oMLX metadata exceeds byte limit'));
        else parts.push(chunk);
      });
      res.on('aborted',()=>finish(Error('oMLX metadata response interrupted')));
      res.on('error',()=>finish(Error('oMLX metadata response interrupted')));
      res.on('close',()=>{if(!done)finish(Error('oMLX metadata response interrupted'));});
      res.on('end',()=>{
        if(!res.complete){finish(Error('oMLX metadata response interrupted'));return;}
        try{finish(null,{status:res.statusCode,payload:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts,size)))});}
        catch(_){finish(Error('invalid oMLX metadata JSON'));}
      });
    });
    request.on('socket',socket=>{if(!socket.connecting)connected=true;else socket.once('connect',()=>{connected=true;});});
    request.on('error',error=>{
      if(error.code==='ECONNREFUSED'&&!connected){finish(null,{absent:true});return;}
      finish(Error('oMLX endpoint is unverified'));
    });
    timer=setTimeout(()=>finish(Error('oMLX metadata deadline exceeded')),left);
    request.end();
  });
}
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
async function probe(base,deadline) {
  let result;
  try{result=await read(base,'/health',deadline,HEALTH_BYTES);}
  catch(_){return {state:'unverified'};}
  if(result.absent)return {state:'unreachable'};
  const h=result.payload;
  if(!isObject(h)||!isObject(h.engine_pool)||!Object.hasOwn(h,'default_model')||
     (h.default_model!==null&&typeof h.default_model!=='string')||
     !Number.isSafeInteger(h.pid)||h.pid<=1||h.pid>2147483647)return {state:'invalid'};
  if(result.status===200&&h.status==='healthy')return {state:'healthy',pid:h.pid};
  if(result.status===503&&h.status==='loading')return {state:'loading',pid:h.pid};
  return {state:'invalid'};
}
function directoryOwner(dir,parent) {
  session.requireDirectory(dir);
  const info=fs.lstatSync(dir),raw=session.readRecord(dir,'session.json');
  if(info.dev!==raw.dev||info.ino!==raw.ino||info.uid!==process.getuid()||(info.mode&0o077)||
      raw.pid!==parent.pid||raw.stamp!==parent.stamp)throw Error('oMLX private directory ownership changed; left untouched');
}
function init(dir) {
  session.requireDirectory(dir);
  const parent=session.requireCallerParent(process.ppid),info=fs.lstatSync(dir);
  if(info.uid!==process.getuid()||(info.mode&0o077))throw Error('oMLX session directory is not private');
  session.atomic(path.join(dir,'session.json'),{pid:parent.pid,stamp:parent.stamp,dev:info.dev,ino:info.ino});
}
function cancel(dir) {
  const parent=session.requireCallerParent(process.ppid);directoryOwner(dir,parent);
  const marker=path.join(dir,'cancelled');
  try{fs.writeFileSync(marker,'',{flag:'wx',mode:0o600});}
  catch(err){if(err.code!=='EEXIST'||!fs.lstatSync(marker).isFile())throw err;}
}
function cleanup(dir) {
  const parent=session.requireCallerParent(process.ppid);directoryOwner(dir,parent);
  const known=new Set(['session.json','server.json','engine.json','telemetry.json','launch.sh','server.log','telemetry.log','cancelled']);
  const names=fs.readdirSync(dir);
  if(names.some(name=>!known.has(name)||!fs.lstatSync(path.join(dir,name)).isFile()))throw Error('Unexpected oMLX session files; directory preserved');
  for(const role of ['server','engine','telemetry']){
    const raw=session.readRecord(dir,role+'.json',true);
    if(raw){const record=session.checkRecord(raw,role,parent),current=session.identity(record.pid);
      if(!session.missingOrUnverified(record,current)&&session.sameBirth(record,current)&&session.alive(current))
        throw Error('oMLX session process remains live; directory preserved');}
  }
  directoryOwner(dir,parent);
  for(const name of names.filter(name=>name!=='session.json'))fs.unlinkSync(path.join(dir,name));
  fs.unlinkSync(path.join(dir,'session.json'));fs.rmdirSync(dir);
}
// A crouter-started engine is not a persistent external service. A second
// invocation cannot safely reuse it across the first session's owned stop.
// Reserve only the exact port under this private user runtime directory;
// external already-running servers remain reusable without a reservation.
function reservationPath(root,base,create=false) {
  if(!path.isAbsolute(root))throw Error('invalid oMLX runtime state directory');
  if(create)fs.mkdirSync(root,{mode:0o700,recursive:true});
  let physical;
  try{physical=fs.realpathSync(root);}catch(error){if(error.code==='ENOENT'&&!create)return null;throw error;}
  const info=fs.lstatSync(physical);
  if(!info.isDirectory()||info.uid!==process.getuid()||(info.mode&0o077))throw Error('oMLX runtime state directory is not private');
  return path.join(physical,'port-'+models.origin(base).split(':').at(-1));
}
function reservationCheck(root,base) {
  const file=reservationPath(root,base);
  if(!file)return;
  try{fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return;throw error;}
  throw Error('oMLX endpoint is session-owned by another crouter session or has interrupted ownership; leave it untouched');
}
function reserve(root,base,dir) {
  const parent=session.requireCallerParent(process.ppid);directoryOwner(dir,parent);
  const file=reservationPath(root,base,true);
  try{fs.mkdirSync(file,{mode:0o700});}
  catch(error){if(error.code==='EEXIST')throw Error('oMLX endpoint is session-owned by another crouter session');throw error;}
  const info=fs.lstatSync(file),sessionInfo=fs.lstatSync(dir);
  session.atomic(path.join(file,'owner.json'),{
    pid:parent.pid,stamp:parent.stamp,origin:models.origin(base),directory:path.resolve(dir),
    dev:info.dev,ino:info.ino,sessionDev:sessionInfo.dev,sessionIno:sessionInfo.ino,
  });
}
function release(root,base,dir) {
  const parent=session.requireCallerParent(process.ppid);directoryOwner(dir,parent);
  const file=reservationPath(root,base);
  if(!file)throw Error('oMLX ownership reservation disappeared');
  const info=fs.lstatSync(file),raw=session.readRecord(file,'owner.json'),sessionInfo=fs.lstatSync(dir);
  if(!info.isDirectory()||raw.dev!==info.dev||raw.ino!==info.ino||raw.pid!==parent.pid||raw.stamp!==parent.stamp||
      raw.origin!==models.origin(base)||raw.directory!==path.resolve(dir)||raw.sessionDev!==sessionInfo.dev||
      raw.sessionIno!==sessionInfo.ino||fs.readdirSync(file).join(',')!=='owner.json'){
    throw Error('oMLX ownership reservation changed; left untouched');
  }
  fs.unlinkSync(path.join(file,'owner.json'));fs.rmdirSync(file);
}
function ownedRecord(directory,role) {
  const raw=session.readRecord(directory,role+'.json');
  const parent=session.identity(raw.parent);
  if(!session.alive(parent))throw Error('oMLX startup owner disappeared');
  let caller=session.identity(process.ppid);
  for(let depth=0;depth<32&&session.alive(caller);depth++){
    if(caller.pid===parent.pid&&caller.stamp===parent.stamp){directoryOwner(directory,parent);return session.checkRecord(raw,role,parent);}
    caller=session.identity(caller.parent);
  }
  throw Error('oMLX startup owner cannot be verified');
}
function checkChild(record) {
  const current=session.identity(record.pid);
  if(!session.alive(current)||!session.sameBirth(record,current)||current.parent!==record.parent)
    throw Error('oMLX exited before becoming ready or its process identity changed');
}
function ownedEngine(record,pid) {
  checkChild(record);
  let current=session.identity(pid);
  if(!session.alive(current))throw Error('oMLX reported process identity cannot be verified');
  const leaf=current;
  for(let depth=0;depth<32;depth++){
    if(current.pid===record.pid&&session.sameBirth(record,current))return leaf;
    current=session.identity(current.parent);
    if(!session.alive(current))break;
  }
  throw Error('oMLX endpoint belongs to a different process; left untouched');
}
async function ready(base,requested,ceiling,deadline,expectedPid,dir) {
  let expected=expectedPid?Number(expectedPid):null;
  const owner=dir?ownedRecord(dir,'server'):null;
  while(remaining(deadline)>0){
    if(owner)checkChild(owner);
    const h=await probe(base,deadline);
    if(h.state==='invalid')throw Error('The configured endpoint is not a running oMLX server');
    if(h.state==='unverified')throw Error('The configured oMLX endpoint is unverified or timed out');
    if(h.state==='unreachable'&&!owner)throw Error('oMLX stopped while loading');
    if(h.pid){
      if(expected!==null&&expected!==h.pid)throw Error('oMLX service identity changed during startup');
      expected=h.pid;
      if(owner)ownedEngine(owner,h.pid);
    }
    if(h.state==='healthy'){
      let result;
      try{result=await read(base,'/v1/models',deadline,CATALOG_BYTES);}
      catch(_){throw Error('oMLX model catalog is unavailable or invalid');}
      const catalog=models.catalogRows(result.payload);
      if(result.status!==200||catalog.incomplete)throw Error('oMLX model metadata is invalid');
      const row=catalog.rows.find(item=>item.id===requested);
      if(!row)throw Error('The selected model is not exposed by oMLX');
      const last=await probe(base,deadline);
      if(last.state!=='healthy'||last.pid!==expected)throw Error('oMLX service identity changed during catalog verification');
      if(owner){
        const verified=ownedEngine(owner,last.pid);
        if(verified.pid!==owner.pid)session.atomic(path.join(dir,'engine.json'),{
          pid:verified.pid,stamp:verified.stamp,parent:owner.parent,parentStamp:owner.parentStamp,role:'engine',
        });
      }
      const native=positive(row.context_length),cap=positive(ceiling);
      return native?(cap?Math.min(native,cap):native):null;
    }
    if(remaining(deadline)>0)await pause(Math.min(250,remaining(deadline)));
  }
  throw Error('oMLX did not become ready within the startup deadline');
}
function register(dir,role,pid) {
  if(!['server','telemetry'].includes(role))throw Error('invalid oMLX child role');
  session.requireDirectory(dir);
  const parent=session.requireCallerParent(process.ppid);directoryOwner(dir,parent);
  const record=session.makeRecord(session.identity(session.pidNumber(pid)),parent,role);
  session.atomic(path.join(dir,role+'.json'),record);
}
async function stop(dir,role) {
  if(!['server','telemetry'].includes(role))throw Error('invalid oMLX child role');
  const parent=session.requireCallerParent(process.ppid);directoryOwner(dir,parent);
  const raw=session.readRecord(dir,role+'.json',true);
  if(!raw)return;
  const record=session.checkRecord(raw,role,parent),deadline=Date.now()+session.STOP_TIMEOUT_MS;
  let failure;
  if(role==='server'){
    try{
      const engine=session.readRecord(dir,'engine.json',true);
      if(engine){const e=session.checkRecord(engine,'engine',parent);await session.stopOwned(e,deadline);}
    }catch(error){failure=error;}
  }
  try{await session.stopOwned(record,deadline,{directChild:true});}
  catch(error){failure??=error;}
  if(failure)throw failure;
}
function gate(dir,role) {
  const parent=session.identity(process.ppid);
  if(!session.alive(parent))throw Error('oMLX child parent disappeared');
  // This is called from the wrapper child, not a second producer. The
  // parent-published record must identify this exact wrapper process.
  const owner=session.identity(parent.parent);
  if(!session.alive(owner))throw Error('oMLX child owner disappeared');
  directoryOwner(dir,owner);
  const raw=session.readRecord(dir,role+'.json');
  const record=session.checkRecord(raw,role,owner);
  if(record.pid!==parent.pid||!session.sameBirth(record,parent)||fs.existsSync(path.join(dir,'cancelled')))
    throw Error('oMLX child registration changed or cancelled');
}
if(require.main===module)(async()=>{
  const [action,...args]=process.argv.slice(2);
  if(action==='deadline'){
    const seconds=Number(args[0]);if(!Number.isSafeInteger(seconds)||seconds<1||seconds>3600)throw Error('invalid oMLX startup timeout');
    process.stdout.write(String(mono()+seconds*1000));
  }else if(action==='probe'){
    const result=await probe(models.origin(args[0]),args[1]?Number(args[1]):mono()+3000);
    process.stdout.write(result.state+(result.pid?' '+result.pid:''));
  }else if(action==='ready'){
    const [base,id,cap,deadline,pid,dir]=args;
    const context=await ready(models.origin(base),id,cap,Number(deadline),pid,dir);
    if(context)process.stdout.write(String(context));
  }else if(action==='init')init(...args);
  else if(action==='cancel')cancel(...args);
  else if(action==='cleanup')cleanup(...args);
  else if(action==='reservation-check')reservationCheck(...args);
  else if(action==='reserve')reserve(...args);
  else if(action==='release')release(...args);
  else if(action==='register')register(...args);
  else if(action==='stop')await stop(...args);
  else if(action==='gate')gate(...args);
  else throw Error('invalid oMLX metadata operation');
})().catch(error=>{console.error('oMLX: '+error.message);process.exitCode=1;});
module.exports={probe,ready,reservationCheck};
