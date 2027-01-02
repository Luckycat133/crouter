'use strict';

// A native or adapter HTTP response may claim any PID or model. Verify the actual connected
// server-side TCP socket BEFORE attaching an HTTP writer. Linux uses the
// exact reverse tuple and the registered process's socket FD; Darwin uses
// its system lsof. Never cache a permit across connections.
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),http=require('node:http');
const {runInspection,inspectionWindow,createInspectionAdmission}=require('./process-inspection.js');
const {performance}=require('node:perf_hooks');
const {createBoundedBuffer}=require('./http-proxy-utils.js');
const {setTimeout:delay}=require('node:timers/promises');
const {identityAsync,alive,sameBirth}=require('./session-process.js');

const STATUS_TIMEOUT_MS=2000;
const MAX_STATUS_BYTES=8*1024*1024;
const PEER_CHECK_MS=500;
const PEER_RETRY_MS=25;
const LOOPBACK='127.0.0.1';
const v4hex='0100007F',mappedHex='0000000000000000FFFF00000100007F';
const hexPort=port=>port.toString(16).padStart(4,'0').toUpperCase();
const positivePort=port=>Number.isInteger(port)&&port>0&&port<=65535;
const noop=()=>{};

async function readBounded(handle,limit,signal){
  const chunks=[];let total=0;
  while(true){
    if(signal?.aborted)throw Error('Local endpoint inspection cancelled');
    const block=Buffer.allocUnsafe(Math.min(65536,limit+1-total));
    const {bytesRead}=await handle.read(block,0,block.length,null);
    if(!bytesRead)break;
    total+=bytesRead;if(total>limit)throw Error('Local endpoint inspection exceeds byte limit');
    chunks.push(block.subarray(0,bytesRead));
  }
  return Buffer.concat(chunks,total).toString('utf8');
}
async function boundedText(file,limit,signal){
  const handle=await fs.promises.open(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK);
  try{return await readBounded(handle,limit,signal);}finally{await handle.close();}
}
function procInodes(text,port,localPort){
  const server=new Set([v4hex+':'+hexPort(port),mappedHex+':'+hexPort(port)]);
  const client=new Set([v4hex+':'+hexPort(localPort),mappedHex+':'+hexPort(localPort)]);
  const inodes=[];
  for(const line of text.split('\n')){
    const f=line.trim().split(/\s+/);
    if(server.has(f[1]?.toUpperCase())&&client.has(f[2]?.toUpperCase())&&f[3]==='01'&&/^[1-9]\d*$/.test(f[9]||''))inodes.push(f[9]);
  }
  return inodes;
}
async function linuxOwnsPeer(pid,port,localPort,signal){
  // null means unavailable, not permission to trust self-reported HTTP.
  // false means this inspection did not prove this exact socket.
  try{
    const base='/proc/'+pid;
    const tables=[];
    for(const family of ['tcp','tcp6']){
      try{tables.push(await boundedText(base+'/net/'+family,MAX_STATUS_BYTES,signal));}
      catch(error){if(family!=='tcp6'||error.code!=='ENOENT')throw error;}
    }
    const inodes=tables.flatMap(text=>procInodes(text,port,localPort));
    // A completed TCP connect can still be in the server's accept queue,
    // with no owner FD assigned yet. Absence is not evidence of a foreign
    // process: give the native listener its existing bounded proof window.
    if(!inodes.length)return 'pending';
    if(inodes.length!==1)return false;
    const wanted='socket:['+inodes[0]+']';
    const descriptors=await fs.promises.opendir(base+'/fd');
    for await(const item of descriptors){
      if(signal?.aborted)return false;
      try{if(await fs.promises.readlink(base+'/fd/'+item.name)===wanted)return true;}
      catch(error){if(!['ENOENT','EBADF'].includes(error.code))throw error;}
    }
    return false;
  }catch{return signal?.aborted?false:null;}
}
function lsofPeerEvidence(rows,pid,port,localPort){
  const loopbackEndpoint=(value,expected)=>{
    const match=/^(127\.0\.0\.1|\[::ffff:(?:127\.0\.0\.1|7f00:1)\]|::ffff:(?:127\.0\.0\.1|7f00:1)):(\d+)$/i.exec(value);
    return Boolean(match&&Number(match[2])===expected);
  };
  let current=null,matches=0,foreign=false;
  for(const raw of rows.split('\n')){
    const line=raw.trimEnd().replace(/ \(ESTABLISHED\)$/,'');
    if(/^p\d+$/.test(line))current=Number(line.slice(1));
    else if(line.startsWith('p'))current=null;
    else if(line.startsWith('n')){
      const [server,client,...extra]=line.slice(1).split('->');
      if(!extra.length&&server&&client&&loopbackEndpoint(server,port)&&loopbackEndpoint(client,localPort)){
        matches++;if(current!==pid)foreign=true;
      }
    }
  }
  return matches===0?'pending':matches===1&&!foreign;
}
function lsofOwnsPeer(rows,pid,port,localPort){return lsofPeerEvidence(rows,pid,port,localPort)===true;}
function lsofPaths(platform,exists=fs.existsSync){
  // macOS does not expose Linux /proc. The stock system lsof is available
  // even when a launcher's PATH omits /usr/sbin. No third-party installation
  // or PATH-only dependency is required on a normal Mac.
  const known=platform==='darwin'?['/usr/sbin/lsof','/usr/bin/lsof']:['/usr/bin/lsof','/usr/sbin/lsof'];
  return [...known.filter(exists),'lsof'];
}
function canInspectPeer(){
  if(process.platform==='linux'&&fs.existsSync('/proc/self/net/tcp')&&fs.existsSync('/proc/self/fd'))return true;
  const candidates=lsofPaths(process.platform).filter(file=>path.isAbsolute(file));
  for(const base of (process.env.PATH||'').split(path.delimiter))if(base)candidates.push(path.join(base,'lsof'));
  return candidates.some(file=>{try{fs.accessSync(file,fs.constants.X_OK);return true;}catch{return false;}});
}
async function lsofRows(args,signal,platform=process.platform,expiresAt=Infinity){
  for(const binary of lsofPaths(platform)){
    if(signal?.aborted)return '';
    const result=await runInspection(binary,args,{signal,timeoutMs:PEER_CHECK_MS,expiresAt});
    if(!result.error)return result.stdout;
    if(!['ENOENT','EACCES'].includes(result.error.code))return '';
  }
  return '';
}
// Discover a current-user loopback listener candidate. The listener row is
// never a permit to send HTTP: every consumer must still prove its actual
// accepted socket and the captured process birth. Preserve the stock lsof
// fallback, wildcard compatibility and checked-absence distinction.
const LISTENER_CHECK_MS=1000;
function parseListener(rows,uid,broadPort=null){
 let pid=null,owner=null,count=0,names=0;
 for(const raw of rows.trimEnd().split('\n')){
  const row=raw.trimEnd().replace(/ \(LISTEN\)$/,'');
  if(/^p[1-9]\d*$/.test(row)){if(pid!==null)return null;pid=Number(row.slice(1));count++;}
  else if(/^u\d+$/.test(row)){if(pid===null||owner!==null)return null;owner=Number(row.slice(1));}
  else if(broadPort!==null&&row.startsWith('n')){
   const match=/^n(\*|0\.0\.0\.0|127\.0\.0\.1|\[::\]|::|\[::ffff:(?:127\.0\.0\.1|7f00:1)\]|::ffff:(?:127\.0\.0\.1|7f00:1)):(\d+)$/i.exec(row);
   if(!match||Number(match[2])!==broadPort||++names!==1)return null;
  }else return null;
 }
 return count===1&&Number.isSafeInteger(pid)&&pid>1&&pid<=2147483647&&owner===uid&&(broadPort===null||names===1)?pid:null;
}
async function listenerRows(args,{signal,expiresAt}={}){
 for(const binary of ['lsof',...lsofPaths(process.platform).filter(x=>x!=='lsof')]){
  const result=await runInspection(binary,args,{signal,expiresAt,timeoutMs:LISTENER_CHECK_MS,captureStderr:true});
  if(!result.error)return result.stdout;
  if(['ENOENT','EACCES'].includes(result.error.code))continue;
  if(result.error.code===1&&!result.stdout.trim())return '';
  throw Error('Local listener inspection failed');
 }
 throw Error('Local listener inspection is unavailable');
}
function confirmAbsent(port,{signal,expiresAt}={}){
 const scope=inspectionWindow({signal,expiresAt,timeoutMs:LISTENER_CHECK_MS});
 if(scope.expired()){scope.close();return Promise.resolve(false);}
 return new Promise(resolve=>{
  const peer=net.createConnection({host:LOOPBACK,port});let done=false;
  function finish(absent){if(done)return;done=true;scope.signal.removeEventListener('abort',aborted);const checked=absent&&!scope.expired();scope.close();peer.destroy();resolve(checked);}
  const aborted=()=>finish(false);
  peer.once('connect',()=>finish(false));peer.once('error',error=>finish(error.code==='ECONNREFUSED'));peer.once('close',()=>finish(false));
  scope.signal.addEventListener('abort',aborted,{once:true});if(scope.expired())aborted();
 });
}
async function discoverListener(port,{lookup=listenerRows,identify=identityAsync,uid=process.getuid(),absent=confirmAbsent,signal,expiresAt}={}){
 if(!positivePort(port))throw Error('Invalid local listener port');
 const scope=inspectionWindow({signal,expiresAt}),options={signal:scope.signal,expiresAt:scope.expiresAt};
 const requireCurrent=()=>{if(scope.expired())throw Error('Local listener inspection cancelled or timed out');};
 const invalid=()=>Error('Local endpoint is occupied or cannot be verified');
 try{
  requireCurrent();
  const exact=await lookup(['-nP','-i4TCP@127.0.0.1:'+port,'-sTCP:LISTEN','-Fpu'],options);requireCurrent();
  let pid;
  if(exact.trim())pid=parseListener(exact,uid);
  else{
   const broad=await lookup(['-nP','-iTCP:'+port,'-sTCP:LISTEN','-Fpun'],options);requireCurrent();
   if(!broad.trim()){const empty=await absent(port,options);requireCurrent();if(!empty)throw invalid();return null;}
   pid=parseListener(broad,uid,port);
  }
  if(!pid)throw invalid();
  const current=await identify(pid,scope.signal,{expiresAt:scope.expiresAt});requireCurrent();
  if(!alive(current)||current.pid!==pid||typeof current.stamp!=='string'||!current.stamp||current.stamp.length>256)throw invalid();
  return {pid,stamp:current.stamp};
 }finally{scope.close();}
}
function exactSocket(socket,port,localPort=socket?.localPort){
  return Boolean(socket&&!socket.destroyed&&!socket.readableEnded&&!socket.writableEnded&&socket.localAddress===LOOPBACK&&
    socket.remoteAddress===LOOPBACK&&socket.remotePort===port&&positivePort(localPort)&&socket.localPort===localPort);
}
async function ownsExactPeer(socket,record,port,signal,{platform=process.platform,procLookup=linuxOwnsPeer,lsofLookup=lsofRows,expiresAt}={}){
  if(signal?.aborted||!exactSocket(socket,port))return false;
  const scope=inspectionWindow({signal,timeoutMs:STATUS_TIMEOUT_MS,expiresAt});
  const localPort=socket.localPort,usable=()=>!scope.expired()&&exactSocket(socket,port,localPort);
  let negative=0;
  try{
    while(usable()){
      let found=platform==='linux'?await procLookup(record.pid,port,localPort,scope.signal):null;
      if(!usable())return false;
      if(found===null){
        const rows=await lsofLookup(['-nP','-iTCP:'+port,'-sTCP:ESTABLISHED','-Fpn'],scope.signal,platform,scope.expiresAt);
        if(!usable())return false;
        found=lsofPeerEvidence(rows,record.pid,port,localPort);
      }
      if(found===true){
        const birth=await identityAsync(record.pid,scope.signal,{expiresAt:scope.expiresAt});
        return usable()&&alive(birth)&&sameBirth(record,birth);
      }
      // A negative is confirmed once; pending accepts get the remaining
      // original two-second budget. No late result becomes a permit.
      if(found===false){if(++negative>=2)return false;}else negative=0;
      if(usable())try{await delay(Math.max(1,Math.ceil(scope.remaining(PEER_RETRY_MS))),undefined,{signal:scope.signal});}catch{return false;}
    }
    return false;
  }finally{scope.close();}
}
function waitSocket(peer,signal){
  return new Promise((resolve,reject)=>{
    function cleanup(){peer.removeListener('connect',connected);peer.removeListener('error',failed);peer.removeListener('close',closed);signal.removeEventListener('abort',aborted);}
    function connected(){cleanup();resolve();}
    function failed(error){cleanup();reject(error);}
    function closed(){failed(Error('Local endpoint closed before verification'));}
    function aborted(){failed(Error('Local endpoint verification cancelled or timed out'));}
    peer.once('connect',connected);peer.once('error',failed);peer.once('close',closed);signal.addEventListener('abort',aborted,{once:true});
    if(signal.aborted)aborted();
  });
}
async function connectVerifiedPeer(record,port,signal,timeout=STATUS_TIMEOUT_MS,{expiresAt}={}){
  if(!positivePort(port)||!record||!Number.isSafeInteger(record.pid)||record.pid<=1||!record.stamp||signal?.aborted)throw Error('Local endpoint ownership cannot be verified');
  // Destroy a timed-out raw socket while inspection is still running. Once
  // verified, detach the proof deadline: only the caller owns the stream.
  const scope=inspectionWindow({signal,timeoutMs:timeout,expiresAt});
  let peer,verified=false;
  function abortProof(){peer?.destroy();}
  try{
    if(scope.expired())throw Error('Local endpoint verification cancelled or timed out');
    const birth=await identityAsync(record.pid,scope.signal,{expiresAt:scope.expiresAt});
    if(scope.expired()||!alive(birth)||!sameBirth(record,birth))throw Error('Local process identity cannot be verified');
    peer=net.createConnection({host:LOOPBACK,port,signal});peer.on('error',noop);
    scope.signal.addEventListener('abort',abortProof,{once:true});
    if(scope.expired())throw Error('Local endpoint verification cancelled or timed out');
    await waitSocket(peer,scope.signal);
    if(scope.expired()||!await ownsExactPeer(peer,record,port,scope.signal,{expiresAt:scope.expiresAt})||scope.expired()||!exactSocket(peer,port))
      throw Error('Local endpoint ownership cannot be verified');
    verified=true;return peer;
  }finally{
    scope.signal?.removeEventListener('abort',abortProof);scope.close();
    if(!verified)peer?.destroy();
  }
}

// Exactly one fresh connected proof per inference. The queue and physical
// proof are bounded separately from the admitted stream's own lifetime.
function bindExactPeer(record,port,{timeoutMs}){
 const admissions=createInspectionAdmission({timeoutMs});
 async function preparePeer(signal){
  const result=await admissions.submit(async(checking,deadline)=>{
   let peer,granted=false;
   try{
    const budget=deadline-performance.now();if(budget<=0)return {kind:'unverified'};
    peer=await connectVerifiedPeer(record,port,checking,budget,{expiresAt:deadline});
    if(checking.aborted||signal?.aborted||!exactSocket(peer,port))return {kind:'unverified'};
    granted=true;return {kind:'peer',peer};
   }catch{return {kind:'unverified'};}finally{if(!granted)peer?.destroy();}
  },signal);
  return result.kind==='peer'?result.peer:null;
 }
 async function authorize(signal){const peer=await preparePeer(signal);peer?.destroy();return Boolean(peer);}
 return Object.freeze({authorize,preparePeer});
}
async function probeJson(record,route,{signal,deadline=Infinity,expiresAt,timeout=STATUS_TIMEOUT_MS,maxBytes=MAX_STATUS_BYTES,headers={},acceptStatus=status=>status===200,decode=bytes=>JSON.parse(bytes.toString('utf8'))}={}){
  const scope=inspectionWindow({signal,deadline,expiresAt,timeoutMs:timeout});
  const timeoutError=()=>Error('Local status timeout or cancellation');
  let peer;
  try{
    if(scope.expired())throw timeoutError();
    peer=await connectVerifiedPeer(record.process,record.port,scope.signal,scope.remaining(),{expiresAt:scope.expiresAt});
    if(scope.expired())throw timeoutError();
    return await new Promise((resolve,reject)=>{
      let request,response,settled=false;const buffer=createBoundedBuffer(maxBytes);
      function finish(error,value){
        if(settled)return;settled=true;scope.signal.removeEventListener('abort',aborted);buffer.clear();
        if(!error&&scope.expired())error=timeoutError();
        if(error){response?.destroy();request?.destroy();reject(error);}else resolve(value);
      }
      function aborted(){finish(timeoutError());}
      scope.signal.addEventListener('abort',aborted,{once:true});
      if(scope.expired()){aborted();return;}
      try{request=http.get({host:LOOPBACK,port:record.port,path:route,headers:{...headers,connection:'close'},signal:scope.signal,
        createConnection:()=>peer},res=>{
        response=res;
        if(!acceptStatus(res.statusCode)){finish(Error('status unavailable'));return;}
        const declared=res.headers['content-length'];
        if(typeof declared==='string'&&/^\d+$/.test(declared)&&Number(declared)>maxBytes){finish(Error('status too large'));return;}
        res.on('data',chunk=>{if(settled)return;if(scope.expired())return aborted();if(!buffer.append(chunk))finish(Error('status too large'));});
        res.once('end',()=>{if(settled)return;try{
          if(scope.expired())throw timeoutError();
          if(!res.complete)throw Error('status interrupted');
          const value=decode(buffer.take());
          finish(null,value); // parsing itself may cross the deadline
        }catch(error){finish(error);}});
        res.on('error',finish);res.on('aborted',()=>finish(Error('status interrupted')));
        res.once('close',()=>{if(!res.readableEnded)finish(Error('status interrupted'));});
      });
      request.on('error',finish);request.once('close',()=>{if(!response)finish(Error('status interrupted'));});
      }catch(error){finish(error);}
    });
  }finally{scope.close();peer?.destroy();}
}

module.exports={STATUS_TIMEOUT_MS,MAX_STATUS_BYTES,readBounded,boundedText,procInodes,lsofOwnsPeer,lsofPaths,canInspectPeer,parseListener,discoverListener,ownsExactPeer,connectVerifiedPeer,bindExactPeer,probeJson};
