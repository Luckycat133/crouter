'use strict';
// Shared private runtime registry snapshot. Atomic sibling lease updates can
// unlink the opened inode; in-place mutation and nonregular leaves cannot
// masquerade as a committed document. Keep the existing Splash 8 MiB bound.
const fs=require('node:fs');
const MAX_REGISTRY_BYTES=8*1024*1024;
const FLAGS=fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW;
function check(before,after){
 if(!before.isFile()||before.size<=0||before.size>MAX_REGISTRY_BYTES)throw Error('invalid local registry file');
 if(after&&(before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||
   (before.ctimeMs!==after.ctimeMs&&before.nlink===after.nlink)))throw Error('local registry changed during read');
}
function decode(chunks,length){return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,length)));}
function readJsonSync(file){
 const fd=fs.openSync(file,FLAGS);
 try{
  const before=fs.fstatSync(fd);check(before);const chunks=[];let length=0;
  while(true){const block=Buffer.allocUnsafe(Math.min(65536,MAX_REGISTRY_BYTES+1-length));const n=fs.readSync(fd,block,0,block.length,null);if(!n)break;
   length+=n;if(length>MAX_REGISTRY_BYTES)throw Error('invalid local registry file');chunks.push(block.subarray(0,n));}
  check(before,fs.fstatSync(fd));if(length!==before.size)throw Error('local registry changed during read');return decode(chunks,length);
 }finally{fs.closeSync(fd);}
}
async function readJson(file,signal){
 if(signal?.aborted)throw Error('local registry read cancelled');
 const handle=await fs.promises.open(file,FLAGS);
 try{
  const before=await handle.stat();check(before);const chunks=[];let length=0;
  while(true){if(signal?.aborted)throw Error('local registry read cancelled');const block=Buffer.allocUnsafe(Math.min(65536,MAX_REGISTRY_BYTES+1-length));const {bytesRead:n}=await handle.read(block,0,block.length,null);if(!n)break;
   length+=n;if(length>MAX_REGISTRY_BYTES)throw Error('invalid local registry file');chunks.push(block.subarray(0,n));}
  check(before,await handle.stat());if(signal?.aborted||length!==before.size)throw Error('local registry changed during read');return decode(chunks,length);
 }finally{await handle.close();}
}
module.exports={MAX_REGISTRY_BYTES,readJsonSync,readJson};
