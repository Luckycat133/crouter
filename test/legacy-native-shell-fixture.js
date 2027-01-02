'use strict';
// This file is copied into the synthetic repo by the three existing CLI
// fixtures, never used in a real checkout. Exercise actual validation,
// command/result contracts and owned-child cleanup, substituting only the
// kernel/HTTP boundary transcripts already supplied by their curl/lsof stubs.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const dir=process.env.FIXTURE_DIR;
if(!dir||!path.isAbsolute(dir)||!fs.existsSync(path.join(dir,'bin/curl')))throw Error('private legacy shell fixture required');
const impl=require('./legacy-local-runtime-under-test.js');
const {identity}=require('./session-process.js');
function lookup(args){try{return execFileSync(path.join(dir,'bin/lsof'),args,{encoding:'utf8',stdio:['ignore','pipe','ignore']});}catch(error){if(error.status===1)return '';throw error;}}
function identify(pid){
 // These two placeholders are external synthetic listeners, never signalled.
 for(const file of ['native-pid','adapter-pid'])try{if(Number(fs.readFileSync(path.join(dir,file),'utf8'))===pid)return identity(pid);}catch{}
 return {pid,stamp:'synthetic-external-'+pid,state:'S'};
}
const io={...impl.defaultIO,listener:port=>impl.listener(port,{lookup,identify,absent:async()=>true}),probe(_record,port,route,timeout){
 const h=JSON.parse(execFileSync(path.join(dir,'bin/curl'),['--noproxy','*','-fsS','--max-time',String(timeout/1000),'http://127.0.0.1:'+port+route],{encoding:'utf8',stdio:['ignore','pipe','ignore']}));
 if([11439,11440,11441].includes(port)&&route==='/health'&&fs.existsSync(path.join(dir,'adapter-pid'))){
   const b=JSON.parse(fs.readFileSync(path.join(dir,'adapter-binding'),'utf8'));
   h.legacy_native_binding={schema:1,native:b.native};
 }
 return h;
}};
impl.main(process.argv.slice(2),io);
