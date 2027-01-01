'use strict';

const test=require('node:test'),assert=require('node:assert/strict');
const net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process'),{once}=require('node:events');
const {identity,alive}=require('../lib/session-process.js');
const {procInodes,lsofOwnsPeer,lsofPaths,ownsExactPeer,connectVerifiedPeer}=require('../lib/splash-endpoint.js');

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function procRow(local,remote,state,inode){
  return ['1:',local,remote,state,'00000000:00000000','00:00000000','00000000','1000','0',String(inode),'1'].join(' ');
}
test('Linux proof uses only the reverse established loopback tuple and exact nonzero inode',()=>{
  const p=12345,q=45678;
  const server='0100007F:3039',client='0100007F:B26E';
  const mapped='0000000000000000FFFF00000100007F';
  const rows=[
    procRow(client,server,'01',1),procRow(server,client,'0A',2),
    procRow(server,client,'01',0),procRow('0200007F:3039',client,'01',3),
    procRow(server,client,'01',4),procRow(mapped+':3039',mapped+':B26E','01',5),
  ].join('\n');
  assert.deepEqual(procInodes(rows,p,q),['4','5']);
  assert.deepEqual(procInodes(rows,p,q+1),[]);
});
test('Darwin lsof proof requires exactly one expected PID and the reverse endpoint; mapped IPv4 accepted',()=>{
  const exact='n127.0.0.1:12345->127.0.0.1:45678';
  assert.equal(lsofOwnsPeer('p77\n'+exact+'\n',77,12345,45678),true);
  assert.equal(lsofOwnsPeer('p77\nn[::ffff:127.0.0.1]:12345->[::ffff:7f00:1]:45678\n',77,12345,45678),true);
  assert.equal(lsofOwnsPeer('p88\n'+exact+'\n',77,12345,45678),false);
  assert.equal(lsofOwnsPeer('p77\n'+exact+'\np88\n'+exact+'\n',77,12345,45678),false);
  assert.equal(lsofOwnsPeer('p77\n'+exact+'\n'+exact,77,12345,45678),false);
  assert.equal(lsofOwnsPeer('p77\nn127.0.0.1:45678->127.0.0.1:12345\n',77,12345,45678),false);
  assert.equal(lsofOwnsPeer('p77\nn127.0.0.1:12345->127.0.0.1:456780\n',77,12345,45678),false);
  assert.equal(lsofOwnsPeer('p77\nn*:12345\n',77,12345,45678),false);
});
test('Darwin system lsof discovery is independent of a launcher PATH omitting /usr/sbin',()=>{
  assert.deepEqual(lsofPaths('darwin',file=>file==='/usr/sbin/lsof'),['/usr/sbin/lsof','lsof']);
  assert.deepEqual(lsofPaths('darwin',file=>file==='/usr/bin/lsof'),['/usr/bin/lsof','lsof']);
  assert.deepEqual(lsofPaths('darwin',()=>false),['lsof']);
});
async function listener(t){
  const sockets=new Set();const received=[];
  const server=net.createServer(socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));socket.on('data',chunk=>received.push(String(chunk)));});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));});
  return {port:server.address().port,received,sockets};
}
test('real TCP proof accepts the native PID and sends no bytes until the caller writes',{timeout:7000},async(t)=>{
  const f=await listener(t),record=identity(process.pid);
  const peer=await connectVerifiedPeer(record,f.port);
  t.after(()=>peer.destroy());
  assert.equal(f.received.length,0);
  peer.write('fixture-only');
  const end=Date.now()+5000;while(!f.received.length){assert.ok(Date.now()<end);await sleep(5);}
  assert.deepEqual(f.received,['fixture-only']);
});
test('wrong live PID and changed birth cannot authorize any bytes on the real unrelated socket',{timeout:7000},async(t)=>{
  const f=await listener(t),other=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
  t.after(async()=>{if(other.exitCode===null&&other.signalCode===null){other.kill('SIGTERM');await once(other,'close');}});
  const wrong=identity(other.pid);assert.ok(alive(wrong));
  await assert.rejects(connectVerifiedPeer(wrong,f.port),/ownership cannot be verified/);
  await assert.rejects(connectVerifiedPeer({...identity(process.pid),stamp:'wrong-birth'},f.port),/process identity cannot be verified/);
  assert.deepEqual(f.received,[]);
});
test('Darwin-style no-proc proof uses a real system lsof with a PATH containing only ps',{timeout:7000},async(t)=>{
  const f=await listener(t),record=identity(process.pid);
  const peer=net.createConnection({host:'127.0.0.1',port:f.port});await once(peer,'connect');
  t.after(()=>peer.destroy());
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'splash-no-lsof-path-'));
  const ps=execFileSync('/bin/sh',['-c','command -v ps'],{encoding:'utf8'}).trim();
  fs.symlinkSync(ps,path.join(dir,'ps'));
  const old=process.env.PATH;
  try{
    process.env.PATH=dir;
    assert.equal(await ownsExactPeer(peer,record,f.port,undefined,{platform:'darwin',procLookup:()=>{throw Error('Darwin must not read procfs');}}),true);
  }finally{process.env.PATH=old;fs.rmSync(dir,{recursive:true,force:true});}
  assert.deepEqual(f.received,[]);
});
test('a temporarily unavailable kernel proof rejects this connection without poisoning future checks',{timeout:7000},async(t)=>{
  const f=await listener(t),record=identity(process.pid);
  const peer=net.createConnection({host:'127.0.0.1',port:f.port});await once(peer,'connect');t.after(()=>peer.destroy());
  let fallback=0;
  const limited=new AbortController(),timer=setTimeout(()=>limited.abort(),100);
  try{assert.equal(await ownsExactPeer(peer,record,f.port,limited.signal,{platform:'linux',procLookup:async()=>null,lsofLookup:async()=>{fallback++;return '';}}),false);}
  finally{clearTimeout(timer);}
  assert.ok(fallback>=1);
  assert.equal(await ownsExactPeer(peer,record,f.port),true);
  assert.deepEqual(f.received,[]);
});
test('already cancelled endpoint preparation never opens a socket',{timeout:7000},async(t)=>{
  const f=await listener(t),record=identity(process.pid),controller=new AbortController();
  controller.abort();
  await assert.rejects(connectVerifiedPeer(record,f.port,controller.signal),/ownership cannot be verified/);
  assert.equal(f.sockets.size,0);
});
test('a legitimate native accept delayed inside the existing proof deadline is not mistaken for a foreign peer',{timeout:7000},async(t)=>{
  const native=spawn(process.execPath,['-e',`const net=require('node:net');
    const server=net.createServer(socket=>socket.on('error',()=>{}));server.listen(0,'127.0.0.1',()=>{
      process.stdout.write(String(server.address().port)+'\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,350);
    });`],{stdio:['ignore','pipe','pipe']});
  t.after(async()=>{if(native.exitCode===null&&native.signalCode===null){native.kill('SIGTERM');await once(native,'close');}});
  let data='';for await(const chunk of native.stdout){data+=chunk;if(data.includes('\n'))break;}
  const listener=Number(data.trim()),record=identity(native.pid);
  assert.ok(listener>0&&alive(record));
  const peer=await connectVerifiedPeer(record,listener);t.after(()=>peer.destroy());
  assert.equal(peer.remotePort,listener);
});
