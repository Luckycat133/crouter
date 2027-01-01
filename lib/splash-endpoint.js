'use strict';

// An HTTP response may claim any PID or model. Verify the actual connected
// server-side TCP socket BEFORE attaching an HTTP writer. Linux uses the
// exact reverse tuple and the registered process's socket FD; Darwin uses
// its system lsof. Never cache a permit across connections.
const fs=require('node:fs'),path=require('node:path'),net=require('node:net'),http=require('node:http');
const {execFile}=require('node:child_process');
const {identityAsync,alive,sameBirth,pause}=require('./session-process.js');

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
    if(signal?.aborted)throw Error('Splash inspection cancelled');
    const block=Buffer.allocUnsafe(Math.min(65536,limit+1-total));
    const {bytesRead}=await handle.read(block,0,block.length,null);
    if(!bytesRead)break;
    total+=bytesRead;if(total>limit)throw Error('Splash inspection exceeds byte limit');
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
async function lsofRows(args,signal,platform=process.platform){
  for(const binary of lsofPaths(platform)){
    if(signal?.aborted)return '';
    const result=await new Promise(resolve=>{
      execFile(binary,args,{encoding:'utf8',timeout:PEER_CHECK_MS,maxBuffer:65536,signal,killSignal:'SIGKILL'},
        (error,stdout)=>resolve({error,stdout}));
    });
    if(!result.error)return result.stdout;
    if(!['ENOENT','EACCES'].includes(result.error.code))return '';
  }
  return '';
}
async function ownsExactPeer(socket,record,port,signal,{platform=process.platform,procLookup=linuxOwnsPeer,lsofLookup=lsofRows}={}){
  if(signal?.aborted||socket.destroyed||socket.localAddress!==LOOPBACK||socket.remoteAddress!==LOOPBACK||
    socket.remotePort!==port||!positivePort(socket.localPort))return false;
  const deadline=Date.now()+STATUS_TIMEOUT_MS;
  let negative=0;
  while(!signal?.aborted&&!socket.destroyed&&!socket.readableEnded&&Date.now()<deadline){
    let found=platform==='linux'?await procLookup(record.pid,port,socket.localPort,signal):null;
    if(found===null){
      const rows=await lsofLookup(['-nP','-iTCP:'+port,'-sTCP:ESTABLISHED','-Fpn'],signal,platform);
      found=lsofPeerEvidence(rows,record.pid,port,socket.localPort);
    }
    if(found===true){
      const birth=await identityAsync(record.pid,signal);
      return !signal?.aborted&&!socket.destroyed&&!socket.readableEnded&&alive(birth)&&sameBirth(record,birth);
    }
    // Confirm a negative snapshot once; a not-yet-accepted socket is only
    // pending and can be retried without exceeding the original 2s budget.
    if(found===false){if(++negative>=2)return false;}else negative=0;
    if(!signal?.aborted&&Date.now()<deadline)await pause(Math.min(PEER_RETRY_MS,deadline-Date.now()));
  }
  return false;
}
function waitSocket(peer,signal){
  return new Promise((resolve,reject)=>{
    function cleanup(){peer.removeListener('connect',connected);peer.removeListener('error',failed);peer.removeListener('close',closed);signal.removeEventListener('abort',aborted);}
    function connected(){cleanup();resolve();}
    function failed(error){cleanup();reject(error);}
    function closed(){failed(Error('Splash endpoint closed before verification'));}
    function aborted(){failed(Error('Splash endpoint verification cancelled or timed out'));}
    peer.once('connect',connected);peer.once('error',failed);peer.once('close',closed);signal.addEventListener('abort',aborted,{once:true});
    if(signal.aborted)aborted();
  });
}
async function connectVerifiedPeer(record,port,signal,timeout=STATUS_TIMEOUT_MS){
  if(!positivePort(port)||!record||!Number.isSafeInteger(record.pid)||record.pid<=1||!record.stamp||signal?.aborted)throw Error('Splash endpoint ownership cannot be verified');
  // This short proof deadline must NOT become the lifetime of a successfully
  // authenticated 30-minute native response. The caller's own signal is
  // attached to the socket; the inspection's timer is cleared at handoff.
  const limit=new AbortController(),timer=setTimeout(()=>limit.abort(),timeout);
  const checking=signal?AbortSignal.any([signal,limit.signal]):limit.signal;
  let peer,verified=false;
  try{
    const birth=await identityAsync(record.pid,checking);
    if(checking.aborted||!alive(birth)||!sameBirth(record,birth))throw Error('Splash process identity cannot be verified');
    peer=net.createConnection({host:LOOPBACK,port,signal});
    peer.on('error',noop);
    await waitSocket(peer,checking);
    if(!await ownsExactPeer(peer,record,port,checking)||checking.aborted||peer.destroyed)
      throw Error('Splash endpoint ownership cannot be verified');
    verified=true;return peer;
  }finally{
    clearTimeout(timer);
    if(!verified)peer?.destroy();
  }
}

async function probeJson(record,route,{signal,deadline=Infinity}={}){
  const budget=Math.min(STATUS_TIMEOUT_MS,deadline-Date.now());
  if(budget<=0)throw Error('Splash status timeout');
  const timeout=new AbortController(),timer=setTimeout(()=>timeout.abort(),budget);
  const checking=signal?AbortSignal.any([signal,timeout.signal]):timeout.signal;
  let peer;
  try{
    peer=await connectVerifiedPeer(record.process,record.port,checking,budget);
    return await new Promise((resolve,reject)=>{
      let request,response,settled=false,bytes=0;const chunks=[];
      function finish(error,value){
        if(settled)return;settled=true;checking.removeEventListener('abort',aborted);
        if(error){response?.destroy();request?.destroy();reject(error);}else resolve(value);
      }
      function aborted(){finish(Error('Splash status timeout or cancellation'));}
      checking.addEventListener('abort',aborted,{once:true});
      if(checking.aborted){aborted();return;}
      request=http.get({host:LOOPBACK,port:record.port,path:route,headers:{connection:'close'},signal:checking,
        createConnection:()=>peer},res=>{
        response=res;
        res.on('data',chunk=>{bytes+=chunk.length;if(bytes>MAX_STATUS_BYTES)return finish(Error('status too large'));chunks.push(chunk);});
        res.once('end',()=>{try{if(res.statusCode!==200)throw Error('status unavailable');finish(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch(error){finish(error);}});
        res.on('error',finish);res.on('aborted',()=>finish(Error('status interrupted')));
        res.once('close',()=>{if(!res.readableEnded)finish(Error('status interrupted'));});
      });
      request.on('error',finish);request.once('close',()=>{if(!response)finish(Error('status interrupted'));});
    });
  }finally{clearTimeout(timer);peer?.destroy();}
}
async function projectorIdentity(record,signal,deadline=Infinity){
  // The owned native assembly records and links the actual GGUF projector;
  // the status response itself has no trustworthy projector-path field.
  const budget=Math.min(STATUS_TIMEOUT_MS,deadline-Date.now());
  if(budget<=0)return false;
  const command=await new Promise(resolve=>execFile('ps',['-ww','-p',String(record.process.pid),'-o','command='],
    {encoding:'utf8',timeout:budget,maxBuffer:65536,signal,killSignal:'SIGKILL'},(error,stdout)=>resolve(error?'':stdout)));
  const match=command.match(/(?:^|\s)-m server\.server (.+?\/\.resolved\/[a-f0-9]{64})(?=\s--model\s)/);
  if(!match||!path.isAbsolute(match[1]))return false;
  const assembly=await fs.promises.realpath(match[1]);
  const metadata=JSON.parse(await boundedText(path.join(assembly,'model.json'),MAX_STATUS_BYTES,signal));
  return metadata?.target_format==='gguf'&&metadata.vision_format==='gguf'&&
    await fs.promises.realpath(metadata.model)===record.target&&
    await fs.promises.realpath(metadata.files?.['vision/mmproj.gguf']?.path)===record.mmproj&&
    await fs.promises.realpath(path.join(assembly,'vision/mmproj.gguf'))===record.mmproj;
}
async function inspectNative(record,ready=true,options={}){
  const {signal:callerSignal,deadline=Infinity}=options;
  const remaining=deadline-Date.now();
  if(callerSignal?.aborted||remaining<=0)return null;
  const limit=Number.isFinite(remaining)?new AbortController():null;
  const timer=limit?setTimeout(()=>limit.abort(),remaining):null;
  const signal=limit?(callerSignal?AbortSignal.any([callerSignal,limit.signal]):limit.signal):callerSignal;
  const bounded={signal,deadline};
  try{
    if(signal?.aborted||Date.now()>=deadline)return null;
    const s=await probeJson(record,'/status',bounded);
    if((ready&&!s.ready)||typeof s.instance?.id!=='string'||!s.instance.id||s.instance.pid!==record.process.pid||
      s.instance.model!==(record.nativeModel||record.model)||(record.instance&&s.instance.id!==record.instance)||
      await fs.promises.realpath(s.memory_plan?.model?.model_name)!==record.target)return null;
    if((record.mmproj||record.model==='inkling-2-mini-unbound-v3')&&
      (!record.mmproj||s.vision!==true||!await projectorIdentity(record,signal,deadline)))return null;
    const models=await probeJson(record,'/v1/models',bounded);
    if(!Array.isArray(models.data)||!models.data.some(m=>m?.id===record.model))return null;
    if(record.nativeModel&&(models.data[0]?.id!==record.model||!models.data.some(m=>m?.id===record.nativeModel)))return null;
    const process=await identityAsync(record.process.pid,signal);
    return !signal?.aborted&&Date.now()<deadline&&alive(process)&&sameBirth(record.process,process)?s:null;
  }catch{return null;}finally{clearTimeout(timer);}
}
module.exports={STATUS_TIMEOUT_MS,MAX_STATUS_BYTES,readBounded,procInodes,lsofOwnsPeer,lsofPaths,canInspectPeer,ownsExactPeer,connectVerifiedPeer,inspectNative};
