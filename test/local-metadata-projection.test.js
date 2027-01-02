'use strict';
// The actual passive catalog combiner, with an in-memory metadata transport
// and exact synthetic selection records. No socket, backend, or subprocess.
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {declaration,combine}=require('../lib/local-catalog.js');

const PROVIDERS=['splash','llama-cpp','mlx-vlm','bonsai','ollama','songe','omlx'];
const OLLAMA='http://127.0.0.1:18001',SONGE='http://127.0.0.1:18002',OMLX='http://127.0.0.1:18003';
const defaultDirectory={ollama:OLLAMA+'/v1/models',songe:SONGE+'/v1/models',omlx:OMLX+'/v1/models'};
function dec(provider,values={}){
  return {provider,ids:[],aliases:[],blocked:[],contexts:[],efforts:[],profiles:[],
    ...(defaultDirectory[provider]?{modelsUrl:defaultDirectory[provider]}:{}),...values};
}
const songeRow=(id,context,output,extra={})=>({id,context_length:context,max_output_tokens:output,...extra});
const metadata=(rows,extra={})=>({data:rows,...extra});
const tags=(...names)=>({models:names.map(name=>({name}))});
function fixture(t,{ollama=tags(),shows={},songe=metadata([]),omlx=metadata([])}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'local-metadata-projection-'));
  const state=path.join(root,'state'),stateDir=path.join(state,'crouter');
  fs.mkdirSync(stateDir,{recursive:true});
  const keys=['HOME','XDG_STATE_HOME','XDG_CONFIG_HOME','CROUTER_LOCAL_MODELS_FILE'];
  const previous=new Map(keys.map(key=>[key,process.env[key]]));
  Object.assign(process.env,{HOME:root,XDG_STATE_HOME:state,XDG_CONFIG_HOME:path.join(root,'config'),
    CROUTER_LOCAL_MODELS_FILE:path.join(root,'profiles.json')});
  const calls=[];
  t.mock.method(http,'request',(url,options,callback)=>{
    const request=new EventEmitter();
    request.destroy=()=>{};
    request.end=body=>{
      const selected=body?JSON.parse(body).model:null;
      const route=url.origin+url.pathname;
      const source=route===OLLAMA+'/api/tags'?ollama:
        route===OLLAMA+'/api/show'?shows[selected]:
        route===SONGE+'/v1/models'?songe:
        route===OMLX+'/v1/models'?omlx:undefined;
      const result=typeof source==='function'?source():source;
      calls.push({route,selected,method:options.method});
      queueMicrotask(()=>{
        const response=new EventEmitter();response.statusCode=result===undefined?404:200;
        response.destroy=()=>{};callback(response);
        if(result!==undefined){response.emit('data',Buffer.from(JSON.stringify(result)));response.emit('end');}
      });
    };
    return request;
  });
  t.after(()=>{
    for(const [key,value] of previous)if(value===undefined)delete process.env[key];else process.env[key]=value;
    fs.rmSync(root,{recursive:true,force:true});
  });
  function saved(provider,model,context,output){
    const record={schema_version:1,provider,model,context_length:context,max_output_tokens:output,updated_at:100};
    fs.writeFileSync(path.join(stateDir,'selection-'+provider+'.json'),JSON.stringify(record));
  }
  async function run(...active){
    const map=new Map(active.map(d=>[d.provider,d]));
    const doc=await combine(PROVIDERS.map(p=>map.get(p)||dec(p,{disabled:true})),'fixture',{OLLAMA_MODELS_URL:OLLAMA+'/v1/models'});
    const rows=new Map(doc.models.map(row=>[row.id,row]));
    assert.equal(doc.schema,1);assert.equal(doc.version,'fixture');assert.ok(Date.parse(doc.generatedAt));
    assert.equal(rows.size,doc.models.length);
    return {doc,rows,row(provider,id){return rows.get(provider+'/'+id);}};
  }
  return {run,saved,calls};
}

test('bare alias tokens cannot truncate their key and silently rename another model',async t=>{
  const f=fixture(t);
  const d=declaration({LC_PROVIDER:'ollama',LC_MODELS:'fo foo',LC_ALIASES:'foo'});
  const result=await f.run(d);
  assert.deepEqual([...result.rows.keys()],['ollama/fo','ollama/foo']);
});
test('an explicit empty alias target does not turn back into a valid canonical identity',async t=>{
  const f=fixture(t);
  const d=declaration({LC_PROVIDER:'ollama',LC_MODELS:'alpha beta',LC_ALIASES:'alpha='});
  assert.deepEqual([...(await f.run(d)).rows.keys()],['ollama/beta']);
});
test('a first bare identity alias keeps the declared exact first-match behavior',async t=>{
  const f=fixture(t);
  const d=declaration({LC_PROVIDER:'ollama',LC_MODELS:'same',LC_ALIASES:'same same=other'});
  assert.deepEqual([...(await f.run(d)).rows.keys()],['ollama/same']);
});
test('a bare numeric context token is not an override for its truncated model ID',async t=>{
  const f=fixture(t);
  const d=declaration({LC_PROVIDER:'ollama',LC_MODELS:'819',LC_CONTEXTS:'8192'});
  assert.equal((await f.run(d)).row('ollama','819').context_length,undefined);
});
test('a declared empty or invalid primary override cannot reintroduce the superseded default cap',async t=>{
  const f=fixture(t);
  for(const value of ['', '0','bad','0x1000']){
    const d=dec('splash',{ids:['primary'],primary:'primary',context:65536,contexts:[['primary',value]]});
    assert.equal((await f.run(d)).row('splash','primary').context_length,undefined,value);
  }
});
test('legacy context override order is the same exact/colon-prefix first-match policy as the declaration',async t=>{
  const f=fixture(t);
  const d=dec('splash',{ids:['model:variant'],contexts:[['model:','8192'],['model:variant','4096']]});
  assert.equal((await f.run(d)).row('splash','model:variant').context_length,8192);
});
test('registered exact identities keep empty metadata instead of borrowing a former preset',async t=>{
  const f=fixture(t);
  const d=dec('splash',{ids:['primary'],primary:'primary',context:65536,output:32000,
    contexts:[['primary','12345']],efforts:[['primary','max']],aliases:[['primary','another']],blocked:['primary'],
    profiles:[{id:'primary'}]});
  assert.deepEqual((await f.run(d)).row('splash','primary'),{id:'splash/primary',provider:'splash',label:'primary'});
});
test('alias targets resolve one declaration hop and remain provider-specific',async t=>{
  const f=fixture(t);
  const d=dec('mlx-vlm',{ids:['a'],aliases:[['a','b'],['b','c']]});
  assert.deepEqual([...(await f.run(d)).rows.keys()],['mlx-vlm/b']);
});
test('saved exact model limits tighten declared limits and constrain output to context',async t=>{
  const f=fixture(t);
  f.saved('splash','main',4096,8192);
  const d=dec('splash',{ids:['main','other'],primary:'main',context:65536,output:32768,
    contexts:[['other','16384']]});
  const r=await f.run(d);
  assert.equal(r.row('splash','main').context_length,4096);
  assert.equal(r.row('splash','main').max_output_tokens,4096);
  assert.equal(r.row('splash','other').context_length,16384);
  assert.equal(r.row('splash','other').max_output_tokens,undefined);
});
test('native Ollama configured context tightens both dimensions of the final export',async t=>{
  const f=fixture(t,{ollama:tags('main'),shows:{main:{parameters:'num_ctx 4096',capabilities:['completion']}}});
  const r=await f.run(dec('ollama',{ids:['main'],primary:'main',context:65536,output:32768}));
  assert.equal(r.row('ollama','main').context_length,4096);
  assert.equal(r.row('ollama','main').max_output_tokens,4096);
});
test('a newly learned Ollama context caps an existing output-only saved selection',async t=>{
  const f=fixture(t,{ollama:tags('local'),shows:{local:{parameters:'num_ctx 2048'}}});
  f.saved('ollama','local',null,8192);
  const r=await f.run(dec('ollama'));
  assert.equal(r.row('ollama','local').context_length,2048);
  assert.equal(r.row('ollama','local').max_output_tokens,2048);
});
test('Songe native limits are constrained within the same model context',async t=>{
  const f=fixture(t,{songe:metadata([songeRow('main',4096,32000)])});
  const r=await f.run(dec('songe'));
  assert.equal(r.row('songe','main').context_length,4096);
  assert.equal(r.row('songe','main').max_output_tokens,4096);
});
test('every Songe alias order yields one canonical row with consistent context/output bounds',async t=>{
  const rows=[songeRow('a',65536,32000,{root:'shared'}),songeRow('b',4096,16000,{root:'shared'}),
    songeRow('c',undefined,undefined,{root:'shared'})];
  let response=metadata(rows);
  const f=fixture(t,{songe:()=>response});
  for(const order of [rows,[...rows].reverse()]){
    response=metadata(order);
    const r=await f.run(dec('songe'));
    assert.equal(r.rows.size,1);
    assert.equal(r.row('songe','shared').context_length,4096);
    assert.equal(r.row('songe','shared').max_output_tokens,4096);
  }
});
test('Songe native context also constrains an inherited exact primary output ceiling',async t=>{
  const f=fixture(t,{songe:metadata([songeRow('main',2048,undefined)])});
  const r=await f.run(dec('songe',{ids:['main'],primary:'main',output:8192}));
  assert.equal(r.row('songe','main').max_output_tokens,2048);
});
test('oMLX local bounds remain tight across native duplicate metadata',async t=>{
  const f=fixture(t,{omlx:metadata([{id:'m',context_length:8192,max_output_tokens:16000},{id:'m',max_model_len:4096}])});
  const r=await f.run(dec('omlx'));
  assert.equal(r.row('omlx','m').context_length,4096);
  assert.equal(r.row('omlx','m').max_output_tokens,4096);
});
test('an explicit oMLX native modality list survives into the public metadata row',async t=>{
  const f=fixture(t,{omlx:metadata([{id:'m',model_type:'vlm',input_modalities:['text','image']}])});
  assert.deepEqual((await f.run(dec('omlx'))).row('omlx','m').input_modalities,['text','image']);
});
test('Songe explicit model modalities survive under the canonical model root',async t=>{
  const f=fixture(t,{songe:metadata([songeRow('public',8192,4096,{root:'root/model',input_modalities:['text','image','text']})])});
  assert.deepEqual((await f.run(dec('songe'))).row('songe','root/model').input_modalities,['text','image']);
});
test('different Songe aliases intersect known modalities rather than widening them',async t=>{
  const f=fixture(t,{songe:metadata([
    {id:'p1',root:'root/model',input_modalities:['text','image']},{id:'p2',root:'root/model',input_modalities:['text']},
    {id:'p3',root:'root/model'},
  ])});
  assert.deepEqual((await f.run(dec('songe'))).row('songe','root/model').input_modalities,['text']);
});
test('contradictory alias modalities stay unknown even if another alias repeats a previous modality',async t=>{
  const f=fixture(t,{songe:metadata([
    {id:'p1',root:'root/model',input_modalities:['text']},{id:'p2',root:'root/model',input_modalities:['image']},
    {id:'p3',root:'root/model',input_modalities:['text']},
  ])});
  assert.equal((await f.run(dec('songe'))).row('songe','root/model').input_modalities,undefined);
});
test('oMLX model type alone does not invent modalities or configured output',async t=>{
  const f=fixture(t,{omlx:metadata([{id:'m',model_type:'vlm'}])});
  const row=(await f.run(dec('omlx'))).row('omlx','m');
  assert.equal(row.input_modalities,undefined);assert.equal(row.max_output_tokens,undefined);
});
test('a split-line num_ctx token and integer are not a configured Ollama setting',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'num_ctx\n4096'}}});
  assert.equal((await f.run(dec('ollama'))).row('ollama','m').context_length,undefined);
});
test('conflicting repeated Ollama num_ctx settings do not invent an exact model window',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'num_ctx 4096\nnum_ctx 16384'}}});
  assert.equal((await f.run(dec('ollama'))).row('ollama','m').context_length,undefined);
});
test('a malformed repeated Ollama num_ctx setting invalidates the asserted exact window',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'num_ctx 4096\nnum_ctx auto'}}});
  assert.equal((await f.run(dec('ollama'))).row('ollama','m').context_length,undefined);
});
test('equivalent repeated num_ctx lines and normal CRLF formatting remain known',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'  num_ctx\t4096\r\nnum_ctx 04096\r\n',capabilities:['completion','vision']}}});
  const row=(await f.run(dec('ollama'))).row('ollama','m');
  assert.equal(row.context_length,4096);assert.deepEqual(row.input_modalities,['text','image']);
});
test('architectural model_info context is not a configured Ollama window',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{model_info:{'fixture.context_length':999999}}}});
  const row=(await f.run(dec('ollama'))).row('ollama','m');
  assert.equal(row.context_length,undefined);
});
test('an explicit recognized Ollama setting cannot widen a tighter declared model setting',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'num_ctx 65536'}}});
  const r=await f.run(dec('ollama',{ids:['m'],primary:'m',context:4096}));
  assert.equal(r.row('ollama','m').context_length,4096);
});
test('a Songe paginated inventory is marked incomplete even when its current page is valid',async t=>{
  const f=fixture(t,{songe:metadata([{id:'one'}],{has_more:true,last_id:'one'})});
  assert.deepEqual((await f.run(dec('songe'))).doc.incompleteProviders,['songe']);
});
test('a malformed Songe pagination indicator is not a complete inventory',async t=>{
  const f=fixture(t,{songe:metadata([{id:'one'}],{has_more:'false'})});
  assert.deepEqual((await f.run(dec('songe'))).doc.incompleteProviders,['songe']);
});
test('a malformed oMLX pagination indicator is not a complete inventory',async t=>{
  const f=fixture(t,{omlx:metadata([{id:'one'}],{has_more:'false'})});
  assert.deepEqual((await f.run(dec('omlx'))).doc.incompleteProviders,['omlx']);
});
test('a partial Ollama tags response does not report a complete inventory',async t=>{
  const f=fixture(t,{ollama:{...tags('one'),has_more:true},shows:{one:{capabilities:['completion']}}});
  const r=await f.run(dec('ollama'));
  assert.deepEqual(r.doc.incompleteProviders,['ollama']);
  assert.ok(r.row('ollama','one'));
});
test('successful empty native inventories, including explicit final pages, are complete',async t=>{
  const f=fixture(t,{ollama:{models:[],has_more:false},songe:metadata([],{has_more:false}),omlx:metadata([],{has_more:false})});
  const r=await f.run(dec('ollama'),dec('songe'),dec('omlx'));
  assert.deepEqual(r.doc.models,[]);assert.equal(r.doc.incompleteProviders,undefined);
});
test('individual missing capability details do not make a complete tag inventory incomplete',async t=>{
  const f=fixture(t,{ollama:tags('one','two'),shows:{one:{parameters:'num_ctx 4096'}}});
  const r=await f.run(dec('ollama'));
  assert.equal(r.doc.incompleteProviders,undefined);
  assert.equal(r.row('ollama','one').context_length,4096);
  assert.equal(r.row('ollama','two').context_length,undefined);
});
test('legacy latest aliases trigger exactly one canonical capability lookup and one output row',async t=>{
  const f=fixture(t,{ollama:tags('m:latest','m'),shows:{m:{parameters:'num_ctx 4096'}}});
  const r=await f.run(dec('ollama',{ids:['m:latest','m'],aliases:[['m:latest','m']]}));
  assert.deepEqual([...r.rows.keys()],['ollama/m']);
  assert.deepEqual(f.calls.filter(x=>x.route.endsWith('/api/show')).map(x=>x.selected),['m']);
});

test('a bare configured effort token cannot rename itself into a different model override',async t=>{
  const f=fixture(t);
  const d=declaration({LC_PROVIDER:'ollama',LC_MODELS:'hig high',LC_EFFORTS:'high'});
  const r=await f.run(d);
  assert.equal(r.row('ollama','hig').effort,undefined);
  assert.equal(r.row('ollama','high').effort,'high');
});
test('CR-only native settings lines retain the same ordinary configured context',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'num_ctx 4096\rtemperature 0.7'}}});
  assert.equal((await f.run(dec('ollama'))).row('ollama','m').context_length,4096);
});
test('valid scientific-looking non-integer settings do not substitute architectural values',async t=>{
  const f=fixture(t,{ollama:tags('m'),shows:{m:{parameters:'num_ctx 4e3',model_info:{'fixture.context_length':8192}}}});
  assert.equal((await f.run(dec('ollama'))).row('ollama','m').context_length,undefined);
});
test('known oMLX exact native architecture modalities are retained without guessing a text capability',async t=>{
  const f=fixture(t,{omlx:metadata([{id:'m',architecture:{input_modalities:['image','text','image']}}])});
  assert.deepEqual((await f.run(dec('omlx'))).row('omlx','m').input_modalities,['text','image']);
});
test('Songe source-level and architecture-level explicit modalities agree only on their intersection',async t=>{
  const f=fixture(t,{songe:metadata([{id:'m',input_modalities:['text','image'],architecture:{input_modalities:['text','audio']}}])});
  assert.deepEqual((await f.run(dec('songe'))).row('songe','m').input_modalities,['text']);
});
test('Ollama tags with an untyped pagination flag retain the incomplete-provider result',async t=>{
  const f=fixture(t,{ollama:{...tags('one'),has_more:'false'}});
  assert.deepEqual((await f.run(dec('ollama'))).doc.incompleteProviders,['ollama']);
});
test('partial native directories retain declared models and known exact rows separately',async t=>{
  const f=fixture(t,{songe:metadata([{id:'one',context_length:4096}],{has_more:true,last_id:'one'}),
    omlx:metadata([{id:'two'}],{has_more:true,last_id:'two'})});
  const r=await f.run(dec('songe',{ids:['declared']}),dec('omlx',{ids:['declared']}));
  assert.deepEqual(r.doc.incompleteProviders,['songe','omlx']);
  assert.ok(r.row('songe','declared'));assert.equal(r.row('songe','one').context_length,4096);
  assert.ok(r.row('omlx','declared'));
});
test('the 64 capability-query ceiling still preserves all 80 discovered model names',async t=>{
  const names=Array.from({length:80},(_,i)=>'model-'+i),shows=Object.fromEntries(names.map(id=>[id,{parameters:'num_ctx 4096'}]));
  const f=fixture(t,{ollama:tags(...names),shows});
  const r=await f.run(dec('ollama'));
  const queried=f.calls.filter(x=>x.route.endsWith('/api/show'));
  assert.equal(queried.length,64);
  assert.deepEqual(queried.map(x=>x.selected),names.slice(0,64));
  assert.equal(r.rows.size,80);
  assert.equal(r.doc.incompleteProviders,undefined);
  assert.equal(r.row('ollama','model-63').context_length,4096);
  assert.equal(r.row('ollama','model-79').context_length,undefined);
});
test('a shuffled 60-model alias matrix preserves independent minima and modality intersections',async t=>{
  const rows=[],expect=new Map();
  for(let i=0;i<60;i++){
    const root='fixture/model-'+i,context=4096*(1+i%7),output=2048*(1+i%13),later=1024*(1+i%11);
    rows.push({id:'public/a-'+i,root,context_length:context*2,max_output_tokens:output*3,input_modalities:['image','text','audio']},
      {id:'public/b-'+i,root,context_length:context,max_output_tokens:output,input_modalities:['audio','text']},
      {id:'public/c-'+i,root,context_length:later,input_modalities:['text','image']});
    expect.set(root,{context:Math.min(context,later),output:Math.min(context,later,output)});
  }
  let response=metadata(rows);
  const f=fixture(t,{songe:()=>response});
  for(const permutation of [rows,[...rows].reverse(),[...rows].sort((a,b)=>a.id.localeCompare(b.id))]){
    response=metadata(permutation);
    const r=await f.run(dec('songe'));
    assert.equal(r.rows.size,60);
    for(const [root,expected] of expect){
      const actual=r.row('songe',root);
      assert.equal(actual.context_length,expected.context,root);
      assert.equal(actual.max_output_tokens,expected.output,root);
      assert.deepEqual(actual.input_modalities,['text'],root);
    }
  }
});
test('one schema-1 result composes all seven local providers without crossing model identity or bounds',async t=>{
  const f=fixture(t,{ollama:tags('local'),shows:{local:{parameters:'num_ctx 4096',capabilities:['completion']}},
    songe:metadata([{id:'local',context_length:8192,max_output_tokens:16000}]),
    omlx:metadata([{id:'local',context_length:16384,max_output_tokens:32000}])});
  const active=PROVIDERS.map((provider,i)=>dec(provider,{ids:['local'],primary:'local',context:32768+i*1024,output:32768}));
  const r=await f.run(...active);
  assert.equal(r.rows.size,7);
  assert.deepEqual([...r.rows.values()].map(row=>row.provider),PROVIDERS);
  assert.equal(r.row('splash','local').context_length,32768);
  assert.equal(r.row('ollama','local').max_output_tokens,4096);
  assert.equal(r.row('songe','local').max_output_tokens,8192);
  assert.equal(r.row('omlx','local').max_output_tokens,16384);
  assert.equal(r.doc.incompleteProviders,undefined);
});
