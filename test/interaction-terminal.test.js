'use strict';
// The same picker exposed by the old/current real Node entry point. Replace
// stdin only with a synthetic EventEmitter stream; never a real terminal.
const {test}=require('node:test'),assert=require('node:assert/strict');
const {PassThrough}=require('node:stream'),{EventEmitter}=require('node:events');
const {picker}=require('../bin/crouter-models');
const SIGS=['SIGINT','SIGTERM','SIGHUP','SIGWINCH'];
class Input extends PassThrough {
  constructor(rawFailure=false){super();this.isTTY=true;this.isRaw=false;this.rawFailure=rawFailure;}
  setRawMode(value){this.isRaw=value;if(value&&this.rawFailure)throw Error('fixture raw-mode failure');return this;}
}
class Output extends EventEmitter {
  constructor({columns=80,rows=24,failAt=0}={}){super();this.columns=columns;this.rows=rows;this.isTTY=true;this.chunks=[];this.failAt=failAt;this.calls=0;}
  write(text){this.calls++;if(this.calls===this.failAt)throw Error('fixture draw failure');this.chunks.push(String(text));return true;}
  text(){return this.chunks.join('');}
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function fixture(t,options={}){
  const input=new Input(options.rawFailure),output=new Output(options),descriptor=Object.getOwnPropertyDescriptor(process,'stdin');
  const listeners=new Map(SIGS.map(sig=>[sig,new Set(process.listeners(sig))]));
  Object.defineProperty(process,'stdin',{value:input,configurable:true});
  t.after(()=>{
    Object.defineProperty(process,'stdin',descriptor);
    input.removeAllListeners();input.pause();output.removeAllListeners();
    for(const sig of SIGS)for(const fn of process.listeners(sig))if(!listeners.get(sig).has(fn))process.removeListener(sig,fn);
  });
  const models=options.models||[{id:'target',name:'A'},{id:'other',name:'中文'}];
  const selected=picker(models,'fixture','target','fixture',{...options,input,output});
  return {input,output,selected,assertRestored(){
    assert.equal(input.isRaw,false,'raw mode left active');
    assert.equal(input.listenerCount('keypress'),0,'keypress listener leaked');
    for(const sig of SIGS)assert.deepEqual(new Set(process.listeners(sig)),listeners.get(sig),'signal listener leaked');
  }};
}

test('a failed first redraw restores raw mode, input listeners and alternate screen',async t=>{
  const f=fixture(t,{failAt:2});
  await assert.rejects(f.selected,/fixture draw failure/);
  f.assertRestored();assert.match(f.output.text(),/\x1b\[\?1049l/);
});
test('an exception after enabling raw mode still restores the previous mode',async t=>{
  const f=fixture(t,{rawFailure:true});
  await assert.rejects(f.selected,/fixture raw-mode failure/);
  f.assertRestored();
});
test('a close without end cancels and releases terminal ownership',async t=>{
  const f=fixture(t);
  f.input.destroy();
  const result=await Promise.race([f.selected,delay(250).then(()=>Symbol.for('timeout'))]);
  // Old broken readers must not keep this test process alive after the
  // counterexample has been observed.
  if(result===Symbol.for('timeout'))f.input.emit('end');
  assert.equal(result,null);
  f.assertRestored();
});
test('pasted multiline controls do not save, favorite, filter or change source',async t=>{
  let toggles=0;
  const f=fixture(t,{allowSave:true,chooseSource:true,favorite:{has:()=>false,toggle:()=>{toggles++;return true;}}});
  f.input.write(Buffer.from('\x1b[200~target\x13\x06\x12\r\n\t\x1b[201~\r'));
  f.input.end();
  const selected=await f.selected;
  assert.equal(selected?.id,'target');assert.equal(selected.saveDefault,undefined);
  assert.equal(toggles,0);f.assertRestored();
});
test('backspace deletes one combined emoji rather than one code point',async t=>{
  const f=fixture(t);
  f.input.write('A👩‍💻\x7f\r');f.input.end();
  assert.equal((await f.selected)?.id,'target');
  f.assertRestored();
});
test('split UTF-8 search text remains the exact selected model',async t=>{
  const f=fixture(t);
  const b=Buffer.from('中文');
  for(const byte of b){f.input.write(Buffer.from([byte]));await tick();}
  f.input.write('\r');f.input.end();
  assert.equal((await f.selected)?.id,'other');
  f.assertRestored();
});
test('large bursts of text are bounded and not redrawn once per character',async t=>{
  const f=fixture(t,{chooseSource:true});
  f.input.write('x'.repeat(1600)+'\x12');f.input.end();
  const result=await f.selected;
  assert.equal(result?.chooseSource,true);
  assert.ok(result.query.length<=1024,'unbounded search input');
  assert.ok(f.output.calls<=8,'each pasted character triggered a new full frame');
  f.assertRestored();
});
test('narrow short screens keep one selected row and no wide or split cells',async t=>{
  const f=fixture(t,{columns:16,rows:5,models:[{id:'wide',name:'中文',context_length:123456789}]});
  f.input.end();await f.selected;
  const frame=f.output.text().split('\x1b[2J\x1b[H').at(-1).replace(/\x1b\[[?0-9;]*[A-Za-z]/g,'');
  const lines=frame.split('\n').filter(Boolean);
  assert.ok(lines.length<=5,lines.join(' | '));
  for(const line of lines){
    const width=Array.from(line).reduce((sum,c)=>sum+(/[\u2e80-\u9fff\uff00-\uffef]/.test(c)?2:1),0);
    assert.ok(width<=16,line);
  }
  assert.match(frame,/> wide/);
  f.assertRestored();
});
