'use strict';
// Synthetic input events and captured output. No TTY, child, account or service.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {EventEmitter}=require('node:events');
const {picker,menuLine,formatRow,fit,cellWidth,QUERY_LIMIT}=require('../lib/model-picker.js');

class Input extends PassThrough {
  constructor(){super();this.isTTY=true;this.isRaw=false;}
  setRawMode(value){this.isRaw=value;return this;}
}
class Output extends EventEmitter {
  constructor(columns,rows){super();this.columns=columns;this.rows=rows;this.frames=[];}
  write(text){this.frames.push(String(text));return true;}
  frame(){
    const current=[...this.frames].reverse().find(x=>x.startsWith('\x1b[2J\x1b[H'));
    assert.ok(current,'missing picker frame');
    return current.slice('\x1b[2J\x1b[H'.length);
  }
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function session(t,models,options={}){
  const {columns=80,rows=14,selectedId='',...opts}=options;
  const input=new Input(),output=new Output(columns,rows),controller=new AbortController();
  const result=picker(models,'fixture',selectedId,'fixture',{input,output,signal:controller.signal,...opts});
  result.catch(()=>{});
  t.after(()=>{controller.abort();input.destroy();});
  const press=(name,value='',ctrl=false)=>input.emit('keypress',value,{name,ctrl});
  return {input,output,result,press,text(value){press(undefined,value);},
    async selected(){
      press('return','\r');input.emit('end');return result;
    },
    async source(){
      press('r','',true);input.emit('end');return result;
    }};
}
function menuSession(t){
  const input=new Input(),output=new Output(80,24),controller=new AbortController();
  const result=menuLine('fixture: ',{input,output,signal:controller.signal});
  result.catch(()=>{});
  t.after(()=>{controller.abort();input.destroy();});
  return {input,output,result,type(value){input.emit('keypress',value,{});},
    done(){input.emit('keypress','\r',{name:'return'});input.emit('end');return result;}};
}
const model=(id,name='',extra={})=>({id,name,...extra});
const free={pricing:{prompt:0,completion:0}},paid={pricing:{prompt:0,completion:.00001}};
const catalog=()=>Array.from({length:50},(_,i)=>model('model-'+String(i).padStart(2,'0')));
function visible(frame){return frame.split('\n').map(s=>s.match(/^(> |  )model-(\d+)/)).filter(Boolean).map(m=>({selected:m[1]==='> ',index:Number(m[2])}));}
function selection(frame){return visible(frame).find(row=>row.selected)?.index;}
function visibleIndices(frame){return visible(frame).map(row=>row.index);}

test('multiword query matches separate pieces of a model identity',async t=>{
  const f=session(t,[model('mistral-27b'),model('qwen-3.8-27b'),model('qwen-7b')]);
  f.text('qwen 27b');
  assert.equal((await f.selected())?.id,'qwen-3.8-27b');
});
test('terms match across source, model id and display name in any order',async t=>{
  const f=session(t,[model('m-a','large',{provider:'first'}),model('m-b','small',{provider:'second'})]);
  f.text('second small m-b');
  assert.equal((await f.selected())?.id,'m-b');
});
test('model names can be found using a fullwidth keyboard',async t=>{
  const f=session(t,[model('qwen','Qwen Language Model')]);
  f.text('ＱＷＥＮ');
  assert.equal((await f.selected())?.id,'qwen');
});
test('canonical composed and decomposed Unicode names find the same model',async t=>{
  const f=session(t,[model('coffee','Café language model')]);
  f.text('Cafe\u0301');
  assert.equal((await f.selected())?.id,'coffee');
});
test('surrounding and repeated spaces do not invalidate a useful query',async t=>{
  const f=session(t,[model('qwen-27b'),model('other')]);f.text('  qwen   27b  ');
  assert.equal((await f.selected())?.id,'qwen-27b');
});
test('declared human-facing aliases can find the provided exact model row',async t=>{
  const f=session(t,[model('canonical','',{aliases:['友好名称','Large Model']})]);f.text('友好名称');
  assert.equal((await f.selected())?.id,'canonical');
});
test('narrowing a query retains the explicitly selected model if it still matches',async t=>{
  const f=session(t,[model('qwen-a'),model('qwen-b')],{selectedId:'qwen-b'});f.text('qwen');
  assert.equal((await f.selected())?.id,'qwen-b');
});
test('widening a query retains the selected row instead of choosing the first result',async t=>{
  const f=session(t,[model('qwen-a'),model('qwen-b')],{initialQuery:'qwen-b',selectedId:'qwen-b'});
  f.press('backspace','\x7f');
  assert.equal((await f.selected())?.id,'qwen-b');
});
test('a query that excludes the selected model moves to a genuine result',async t=>{
  const f=session(t,[model('qwen-a'),model('gemini')],{selectedId:'qwen-a'});f.text('gemini');
  assert.equal((await f.selected())?.id,'gemini');
});
test('enabling free filter retains the selected free model',async t=>{
  const f=session(t,[model('alpha','',free),model('beta','',free),model('paid','',paid)],{selectedId:'beta'});f.press('tab','\t');
  assert.equal((await f.selected())?.id,'beta');
});
test('disabling free filter retains the selected free model',async t=>{
  const f=session(t,[model('aaa','',paid),model('beta','',free)],{initialFreeOnly:true,selectedId:'beta'});f.press('tab','\t');
  assert.equal((await f.selected())?.id,'beta');
});
test('free filtering never confirms a model if no rows match',async t=>{
  const f=session(t,[model('alpha','',paid)]);f.press('tab','\t');
  assert.equal(await f.selected(),null);
});
test('plain source chooser has no price filter even with a copied model-view option',async t=>{
  const f=session(t,[model('plain','',{label:'Source Plain'})],{plain:true,initialFreeOnly:true});
  assert.equal((await f.selected())?.id,'plain');
});
test('free-only mode is visibly active and its key label explains how to undo it',async t=>{
  const f=session(t,[model('alpha','',paid),model('beta','',free)]);f.press('tab','\t');await tick();
  const output=f.output.frame();
  assert.match(output,/免费/);
  assert.match(output,/Tab 全部价格/);
  assert.doesNotMatch(output,/Tab 免费筛选/);
});
test('favorite notifications stay visible on short viewports',async t=>{
  let favorite=false;
  const f=session(t,[model('alpha')],{rows:4,favorite:{has:()=>favorite,toggle:()=>favorite=!favorite}});
  f.press('f','',true);await tick();
  assert.match(f.output.frame(),/已收藏/);
  assert.match(f.output.frame(),/> ★ alpha/);
});
test('reordering favorite rows preserves the selected exact model',async t=>{
  const favorite=new Set();
  const f=session(t,[model('one'),model('two')],{selectedId:'two',
    favorite:{has:m=>favorite.has(m.id),toggle:m=>{favorite.add(m.id);return true;}},
    order:(a,b)=>Number(favorite.has(b.id))-Number(favorite.has(a.id))});
  f.press('f','',true);
  assert.equal((await f.selected())?.id,'two');
});
test('a failed favorite refresh does not select a different row after reordering',async t=>{
  let reversed=false;
  const f=session(t,[model('alpha'),model('beta')],{selectedId:'beta',
    favorite:{has:()=>false,toggle:()=>{reversed=true;throw Error('fixture unavailable');}},
    order:(a,b)=>reversed?b.id.localeCompare(a.id):a.id.localeCompare(b.id)});
  f.press('f','',true);
  assert.equal((await f.selected())?.id,'beta');
});
test('page down on short terminal moves by exactly one visible page',async t=>{
  const f=session(t,catalog(),{columns:70,rows:8});
  const size=visible(f.output.frame()).length;
  assert.ok(size>0&&size<10);
  f.press('pagedown');await tick();
  assert.equal(selection(f.output.frame()),size);
  assert.equal(visibleIndices(f.output.frame())[0],size);
});
test('page down on tall terminal moves by exactly one visible page',async t=>{
  const f=session(t,catalog(),{columns:80,rows:26});
  const size=visible(f.output.frame()).length;
  assert.ok(size>10);
  f.press('pagedown');await tick();
  assert.equal(selection(f.output.frame()),size);
  assert.equal(visibleIndices(f.output.frame())[0],size);
});
test('paging after a resize uses the current not the previous page size',async t=>{
  const f=session(t,catalog(),{columns:80,rows:24});
  f.output.rows=8;
  // Trigger an ordinary redraw through an innocuous search that leaves all rows.
  f.text('model');await tick();
  const size=visible(f.output.frame()).length;
  f.press('pagedown');await tick();
  assert.equal(selection(f.output.frame()),size);
});
test('page up reverses one short page while keeping the visible cursor row',async t=>{
  const f=session(t,catalog(),{columns:80,rows:10});
  const size=visible(f.output.frame()).length;
  f.press('down');f.press('pagedown');await tick();
  assert.equal(selection(f.output.frame()),size+1);
  f.press('pageup');await tick();
  assert.equal(selection(f.output.frame()),1);
  assert.equal(visibleIndices(f.output.frame())[0],0);
});
test('moving upward inside a scrolled viewport does not jerk the list upward',async t=>{
  const f=session(t,catalog(),{columns:80,rows:10});
  const size=visible(f.output.frame()).length;
  for(let i=0;i<size;i++)f.press('down');
  await tick();
  const before=visibleIndices(f.output.frame());
  f.press('up');await tick();
  assert.deepEqual(visibleIndices(f.output.frame()),before);
  assert.equal(selection(f.output.frame()),size-1);
});
test('viewport clamps at both ends and never loses its exact selected row',async t=>{
  const f=session(t,catalog(),{columns:80,rows:10});
  for(let i=0;i<60;i++)f.press('down');await tick();
  assert.equal(selection(f.output.frame()),49);
  assert.equal(visibleIndices(f.output.frame()).at(-1),49);
  for(let i=0;i<60;i++)f.press('up');await tick();
  assert.equal(selection(f.output.frame()),0);
  assert.equal(visibleIndices(f.output.frame())[0],0);
});
test('an ordinary source-filter transition returns the current search and exact identity',async t=>{
  const f=session(t,[model('test','',free)],{initialQuery:'test',initialFreeOnly:true,selectedId:'test',chooseSource:true});
  assert.deepEqual(await f.source(),{chooseSource:true,query:'test',freeOnly:true,selectedId:'test'});
});
test('query size limit stops before an entire combined grapheme rather than taking its first code point',async t=>{
  const f=session(t,[],{chooseSource:true});
  f.text('x'.repeat(QUERY_LIMIT-1)+'👩‍💻');
  const state=await f.source();
  assert.equal(state.query,'x'.repeat(QUERY_LIMIT-1));
});
test('menu line size limit also stops before an entire combined grapheme',async t=>{
  const f=menuSession(t);f.type('x'.repeat(127)+'👩‍💻');
  assert.equal(await f.done(),'x'.repeat(127));
});
test('backspace deletes a complete combined grapheme in ordinary menu input',async t=>{
  const f=menuSession(t);f.type('alpha👩‍💻');
  // Recreate the final key through its synthetic transport to avoid a TTY.
  f.input.emit('keypress','\x7f',{name:'backspace'});
  assert.equal(await f.done(),'alpha');
});
test('nonprinting Unicode format joiners occupy zero standalone columns',()=>{
  assert.equal(cellWidth('\u200d'),0);
  assert.equal(cellWidth('\u200b'),0);
  assert.equal(cellWidth('A\u200bB'),2);
  assert.equal(fit('A\u200bB',2),'A\u200bB');
});
test('a text-default pictograph is one cell, an emoji variant remains two',()=>{
  assert.equal(cellWidth('♥'),1);
  assert.equal(cellWidth('♥️'),2);
  assert.equal(cellWidth('👩‍💻'),2);
  assert.equal(cellWidth('🇨🇳'),2);
  assert.equal(cellWidth('6️⃣'),2);
});
test('even a one-column terminal preserves the selected row marker',()=>{
  assert.equal(formatRow(model('abcdef'),true,1),'>');
  assert.equal(formatRow(model('abcdef'),true,1,{plain:true}),'>');
});
test('a fully occupied terminal frame does not end by advancing below its last row',async t=>{
  const f=session(t,catalog(),{columns:40,rows:5});
  const frame=f.output.frame();
  assert.doesNotMatch(frame,/\n$/);
  assert.equal(frame.split('\n').length,5);
});

test('a long search shows its editable tail, not only the beginning that is unchanged by typing',async t=>{
  const f=session(t,[model('alpha')],{columns:24,rows:9,initialQuery:'alpha-'+('x'.repeat(50))+'LAST'});
  const line=f.output.frame().split('\n').find(row=>row.startsWith('Filter: '));
  assert.match(line,/^Filter: …/);
  assert.match(line,/LAST$/);
  assert.ok(cellWidth(line)<=24);
});
test('active free filtering remains visible at the beginning of a narrow heading',async t=>{
  const f=session(t,[model('alpha','',free)],{columns:13,rows:4,initialFreeOnly:true});
  assert.match(f.output.frame().split('\n')[0],/免费/);
});
test('page navigation after a notice uses the page the person was actually seeing',async t=>{
  const f=session(t,catalog(),{rows:10,favorite:{has:()=>false,toggle:()=>true}});
  f.press('f','',true);await tick();
  const size=visible(f.output.frame()).length;
  assert.ok(size>0);
  f.press('pagedown');await tick();
  assert.equal(selection(f.output.frame()),size);
});

test('view helper: confirmed source changes preserve search, free filter and selected identity',async t=>{
  const {resumeSourceFilter}=require('../lib/model-picker.js');
  const snapshot={query:'qwen 27b',freeOnly:true,selectedId:'alpha/qwen-27b'};
  const next=resumeSourceFilter('alpha',snapshot,{id:'beta'});
  assert.deepEqual(next,{scope:'beta',...snapshot});
  const rows=[model('beta/gemini-27b','',free),model('beta/qwen-27b-paid','',paid),model('beta/qwen-27b','',free)];
  const f=session(t,rows,{initialQuery:next.query,initialFreeOnly:next.freeOnly,selectedId:next.selectedId});
  assert.equal((await f.selected())?.id,'beta/qwen-27b');
});
test('view helper: cancellation, choosing all scopes and zero matches preserve the same search',()=>{
  const {resumeSourceFilter,createPickerView}=require('../lib/model-picker.js');
  const snapshot={query:'missing',freeOnly:true,selectedId:undefined};
  const canceled=resumeSourceFilter('alpha',snapshot,null);
  const all=resumeSourceFilter('alpha',snapshot,{id:''});
  assert.deepEqual(canceled,{scope:'alpha',query:'missing',freeOnly:true,selectedId:''});
  assert.deepEqual(all,{scope:'',query:'missing',freeOnly:true,selectedId:''});
  const view=createPickerView([model('alpha/other','',free)],{initialQuery:all.query,initialFreeOnly:all.freeOnly,selectedId:all.selectedId});
  assert.deepEqual(view.rows(),[]);
  assert.equal(view.current(),undefined);
  assert.deepEqual(view.snapshot(),{query:'missing',freeOnly:true,selectedId:undefined});
});
test('view helper: visible selection is exact and clamped across a deterministic 1,200-step navigation trace',()=>{
  const {createPickerView}=require('../lib/model-picker.js');
  const models=Array.from({length:79},(_,i)=>model('p'+(i%3)+'/m'+i,i%2===0?'even':'odd',i%5===0?free:paid));
  let reversed=false;
  const view=createPickerView(models,{selectedId:'p2/m5',order:(a,b)=>reversed?b.id.localeCompare(a.id):a.id.localeCompare(b.id)});
  let query='',freeOnly=false,anchor='p2/m5',seed=0x33,cursor=0;
  const rand=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
  const refresh=()=>{
    const list=models.filter(row=>query.split(/\s+/).filter(Boolean).every(term=>(row.id+' '+row.name).includes(term))&&
      (!freeOnly||row.pricing.completion===0)).sort((a,b)=>reversed?b.id.localeCompare(a.id):a.id.localeCompare(b.id));
    const index=list.findIndex(row=>row.id===anchor);cursor=index<0?0:index;
    if(list[cursor])anchor=list[cursor].id;
    return list;
  };
  for(let i=0;i<1200;i++){
    const action=rand(7),height=1+rand(24);
    if(action===0){const x=['p','2','m','odd',' '][rand(5)];query+=x;view.append(x);}
    else if(action===1){query=query.slice(0,-1);view.backspace();}
    else if(action===2){freeOnly=!freeOnly;view.toggleFree();}
    else if(action===3){reversed=!reversed;view.reorder();}
    else if(action===4||action===5){
      const list=refresh(),direction=rand(2)?1:-1,delta=action===4?direction:direction*height;
      cursor=Math.min(Math.max(0,list.length-1),Math.max(0,cursor+delta));
      if(list[cursor])anchor=list[cursor].id;
      if(action===4)view.move(direction);else view.page(direction,height);
    }else if(query.length){while(query.length){query=query.slice(0,-1);view.backspace();}}
    const expected=refresh(),actual=view.window(height);
    assert.deepEqual(view.rows().map(m=>m.id),expected.map(m=>m.id));
    assert.equal(view.current()?.id,expected[cursor]?.id);
    assert.ok(actual.top>=0&&actual.top<=Math.max(0,expected.length-height));
    assert.deepEqual(actual.rows.map(m=>m.id),expected.slice(actual.top,actual.top+height).map(m=>m.id));
    if(expected.length)assert.ok(cursor>=actual.top&&cursor<actual.top+actual.rows.length);
  }
});
test('view helper: free pricing evidence is evaluated only for search matches and reused in that snapshot',()=>{
  const {createPickerView}=require('../lib/model-picker.js');
  let reads=0;
  const rows=Array.from({length:1500},(_,i)=>({id:'fixture-'+String(i).padStart(4,'0'),
    get pricing(){reads++;return {prompt:0,completion:0};}}));
  const view=createPickerView(rows,{initialFreeOnly:true,initialQuery:'fixture-1499'});
  assert.equal(view.rows().length,1);
  assert.equal(reads,1);
  view.backspace();
  const matches=view.rows().length;
  assert.equal(matches,10);
  assert.equal(reads,10);
  view.toggleFree();view.rows();view.toggleFree();view.rows();
  assert.equal(reads,10);
});
test('view helper: empty-result searches recover their retained identity if the query becomes valid again',()=>{
  const {createPickerView}=require('../lib/model-picker.js');
  const view=createPickerView([model('qwen-a'),model('qwen-b')],{selectedId:'qwen-b'});
  assert.equal(view.current().id,'qwen-b');
  view.append('nonexistent');assert.equal(view.current(),undefined);
  for(const _ of 'nonexistent')view.backspace();
  assert.equal(view.current().id,'qwen-b');
});
