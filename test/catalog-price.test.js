'use strict';
// In-process catalog and picker projections: no provider, device or service.
const test = require('node:test');
const assert = require('node:assert/strict');
const {normalizeModels, createModelCollector, pricingOf, fmtPrice, isFree} = require('../lib/catalog.js');
const {formatRow,cellWidth} = require('../lib/model-picker.js');

const flat = (prompt, completion, extra={}) => ({pricing:{prompt,completion,...extra}});
const tier = (threshold, input, output, extra={}) =>
  ({prompt_tokens_threshold:threshold,input_price:input,output_price:output,...extra});
const scheduled = (...rows) => ({pricing:rows});
const model = (pricing, extra={}) => ({id:'fixture-model',...pricing,...extra});
const once = value => normalizeModels([model(value)])[0];
const roundtrip = value => normalizeModels(JSON.parse(JSON.stringify([once(value)])))[0];
const outcomes = value => [pricingOf(value),isFree(value),fmtPrice(value)];
const expectedPair = (prompt,completion) => ({prompt,completion});

test('legacy flat and one-band tier prices still display per million tokens',()=>{
  for (const [value,expected] of [
    [flat('0','0'),'FREE'],
    [{pricing:{input:' 1e-6 ',output:'+.000002'}},'$1.00/$2.00'],
    [{pricing:{per_input_token:.000001,per_output_token:.000005}},'$1.00/$5.00'],
    [scheduled(tier(0,0,0)),'FREE'],
    [scheduled(tier(0,.0000005,.0000025)),'$0.50/$2.50'],
  ]) {
    assert.equal(fmtPrice(value),expected);
    assert.equal(fmtPrice(roundtrip(value)),expected);
  }
});
test('a free base band does not make a charged higher-context schedule free',()=>{
  const p=scheduled(tier(0,0,0),tier(1000,.000002,.000005));
  assert.equal(isFree(p),false);
  assert.deepEqual(pricingOf(p),expectedPair(0,0));
  assert.equal(fmtPrice(p),'tiered base $0.00/$0.00');
});
test('a known paid base band is explicitly labeled when more bands exist',()=>{
  const p=scheduled(tier(0,.000003,.000005),tier(2000,.000001,.000004));
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'tiered base $3.00/$5.00');
});
test('an entirely known zero-priced multi-band schedule is free',()=>{
  const p=scheduled(tier(1000,'0',0),tier('0',0,'0e-5'),tier(2000,0,0));
  assert.equal(isFree(p),true);
  assert.equal(fmtPrice(p),'FREE');
});
test('malformed threshold does not allow a free claim from another band',()=>{
  for(const threshold of [null,false,'',-1,1.5,'0.0000001','0x0', '1e999'])
    assert.equal(isFree(scheduled(tier(0,0,0),tier(threshold,0,0))),false,String(threshold));
});
test('unknown rates in any declared tier prevent free classification',()=>{
  for(const value of [undefined,null,false,'','unknown',-1,'1e-999'])
    assert.equal(isFree(scheduled(tier(0,0,0),tier(10,0,value))),false,String(value));
});
test('a paid band with duplicate zero-priced threshold is contradictory, not free',()=>{
  const a=tier(0,0,0),b=tier('0',0,.000002);
  for(const rows of [[a,b],[b,a]]) {
    const p=scheduled(...rows);
    assert.equal(isFree(p),false);
    assert.equal(fmtPrice(p),'unknown');
  }
});
test('duplicate equivalent threshold declarations survive losslessly',()=>{
  const p=scheduled(tier('0.0','0','1e-6'),tier(0,0,.000001));
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'$0.00/$1.00');
});
test('duplicate nonbase thresholds with inconsistent values are not free',()=>{
  const p=scheduled(tier(0,0,0),tier(100,0,0),tier(100,0,.000001));
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'tiered base $0.00/$0.00 (incomplete)');
});
test('no implicit base price from the first nonzero threshold',()=>{
  const p=scheduled(tier(100,0,0),tier(200,.000001,.000001));
  assert.equal(isFree(p),false);
  assert.deepEqual(pricingOf(p),expectedPair(null,null));
  assert.equal(fmtPrice(p),'unknown');
});
test('malformed tier entries do not erase a known base but keep schedule incomplete',()=>{
  const p=scheduled(null,tier(0,0,0),false,'tier');
  assert.equal(fmtPrice(p),'tiered base $0.00/$0.00 (incomplete)');
});
test('flat aliases may be semantically equivalent but must not conflict',()=>{
  const equivalent=flat('0.0000010','+2e-6',{input:1e-6,output:'0.000002'});
  assert.equal(fmtPrice(equivalent),'$1.00/$2.00');
  for(const p of [
    flat(0,0,{input:1e-6,output:0}),
    flat(0,0,{output:1e-6}),
    flat(0,0,{per_input_token:false}),
    flat('1.000000000000000001e-6',0,{input:'1.000000000000000002e-6',output:0}),
  ]) {
    assert.equal(isFree(p),false);
    assert.equal(fmtPrice(p),'unknown');
  }
});
test('incomplete alternative schemas cannot assemble fake complete free pricing',()=>{
  const p={pricing:{prompt:0,output:0}};
  assert.equal(fmtPrice(p),'unknown');
  assert.equal(isFree(p),false);
});
test('explicit per-request fees prevent a zero token pair from becoming a free model',()=>{
  const p=flat(0,0,{request:'0.001',image:0});
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'fees + $0.00/$0.00');
});
test('supplementary unknown fee evidence remains unknown, not zero',()=>{
  const p=flat(0,0,{request:null});
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'fees unknown $0.00/$0.00');
});
test('explicitly zero supplementary fees do not hide an otherwise free quote',()=>{
  const p=flat('0',0,{request:'0.000',image:0,input_cache_read:'0e-8'});
  assert.equal(fmtPrice(p),'FREE');
  assert.equal(isFree(p),true);
});
test('higher band extra fees matter even when every input/output rate is zero',()=>{
  const p=scheduled(tier(0,0,0),tier(1000,0,0,{request:1}));
  assert.equal(isFree(p),false);
  assert.match(fmtPrice(p),/fees/);
});
test('a declaration with incompatible explicit currency or denomination is not a USD/token quote',()=>{
  for(const extra of [{currency:'CNY'},{unit:'million_tokens'},{unit: 'call'},{price_unit:'request'}]){
    const p=flat(0,0,extra);
    assert.deepEqual(pricingOf(p),expectedPair(null,null));
    assert.equal(isFree(p),false);
    assert.equal(fmtPrice(p),'unknown');
  }
});
test('explicit compatible pricing metadata does not count as an additional charge',()=>{
  const p=flat('0',0,{currency:'USD',unit:'per_token'});
  assert.equal(isFree(p),true);
  assert.equal(fmtPrice(p),'FREE');
});
test('nonzero subcent amounts do not render as zero',()=>{
  const p=flat('0.000000001',0);
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'$0.001/$0.00');
  assert.equal(fmtPrice(flat('1e-12','1e-13')),'$0.000001/$1e-7');
});
test('decimal cent rounding follows the supplied decimal rather than a binary tie',()=>{
  assert.equal(fmtPrice(flat('0.000001005','0.000002675')),'$1.01/$2.68');
});
test('finite extreme per-token rates have a finite display in per-million units',()=>{
  const p=flat('1e308','1.2345e20');
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'$1e+314/$1.2345e+26');
});
test('underflow, negative values and non-decimal spellings are not zero evidence',()=>{
  for(const value of ['1e-999','-1e-999','0x0','',true,[],{},NaN,Infinity,-.01]){
    assert.equal(isFree(flat(value,0)),false,String(value));
    assert.equal(fmtPrice(flat(value,0)),'unknown');
  }
});
test('duplicate models do not lose prices simply because equivalent aliases are spelled differently',()=>{
  const a=model(flat('1e-6','2e-6')),b=model({pricing:{input:.000001,output:'0.000002'}});
  for(const rows of [[a,b],[b,a]]){
    const result=normalizeModels(rows)[0];
    assert.equal(fmtPrice(result),'$1.00/$2.00');
  }
});
test('duplicate schedules ignore order and numerically equivalent zero encodings',()=>{
  const a=model(scheduled(tier(0,'0',0),tier(1000,'0.000',0)));
  const b=model(scheduled(tier('1e3',0,'0.0'),tier('0',0,'0')));
  for(const rows of [[a,b],[b,a]])assert.equal(isFree(normalizeModels(rows)[0]),true);
});
test('duplicate price evidence conflicts remain sticky across pages',()=>{
  const collector=createModelCollector();
  collector.add([model(flat(0,0))]);
  collector.add([model(flat(.000001,0))]);
  collector.add([model(flat(0,0))]);
  const result=collector.models()[0];
  assert.deepEqual(result.pricing,{});
  assert.equal(fmtPrice(result),'unknown');
});
test('missing pricing rows do not obscure a known equivalent rate',()=>{
  const result=normalizeModels(['fixture-model',model(flat(.000001,.000002)),model({pricing:{}})])[0];
  assert.equal(fmtPrice(result),'$1.00/$2.00');
});
test('an additional metered fee difference is not an equivalent duplicate',()=>{
  const a=model(flat(0,0,{image:0})),b=model(flat(0,0,{image:.000001}));
  const result=normalizeModels([a,b])[0];
  assert.equal(isFree(result),false);
  assert.deepEqual(result.pricing,{});
});
test('same ancillary amounts use the same decimal evidence across duplicates',()=>{
  const a=model(flat(0,0,{image:'0',request:'0.00'}));
  const b=model(flat('0','0',{request:0,image:'0e-5'}));
  assert.equal(isFree(normalizeModels([a,b])[0]),true);
});
test('flat and equivalent single zero-threshold schedule agree on the prices',()=>{
  const a=model(flat(.000001,.000004)),b=model(scheduled(tier(0,'1e-6','4e-6')));
  assert.equal(fmtPrice(normalizeModels([a,b])[0]),'$1.00/$4.00');
});
test('incomplete distinct tier schedules must not become free after merging',()=>{
  const a=model(scheduled(tier(0,0,0),tier(1000,0,undefined)));
  const b=model(scheduled(tier(0,0,0),tier(1000,undefined,0)));
  const result=normalizeModels([a,b])[0];
  assert.equal(fmtPrice(result),'unknown');
  assert.equal(isFree(result),false);
});
test('normalized and JSON roundtripped model rows retain the same one pricing decision',()=>{
  for(const p of [flat(0,0),flat(0,0,{request:1}),scheduled(tier(0,0,0),tier(100,1,1)),
    flat('1e-10','2e-10'),scheduled(tier(0,0,0),tier(100,0,null))]){
    assert.deepEqual(outcomes(once(p)),outcomes(p));
    assert.deepEqual(outcomes(roundtrip(p)),outcomes(p));
  }
});
test('synthetic user catalog free filter agrees with what the picker visibly labels FREE',()=>{
  const catalog=normalizeModels([
    model(flat(0,0)),model(scheduled(tier(0,0,0),tier(10,0,1)),{id:'tiered-paid'}),
    model(flat(0,0,{request:1}),{id:'other-fee'}),model(flat('1e-12',0),{id:'tiny-charge'}),
    model(scheduled(tier(0,0,0),tier(20,0,0)),{id:'all-zero'}),model({pricing:{}},{id:'unknown'}),
  ]);
  assert.deepEqual(catalog.filter(isFree).map(m=>m.id),['fixture-model','all-zero']);
  assert.deepEqual(catalog.filter(m=>/\bFREE\b/.test(formatRow(m,false,80))).map(m=>m.id),['fixture-model','all-zero']);
});

test('known positive extra fees stay visible when a second fee is unknown',()=>{
  const p=flat(0,0,{request:'0.0001',image:null});
  assert.equal(isFree(p),false);
  assert.equal(fmtPrice(p),'fees + $0.00/$0.00 (other fees unknown)');
});
test('long tier or fee qualifiers survive as compact truthful picker labels',()=>{
  const p=model(scheduled(tier(0,0,0),tier(10,0,1),tier(20,0,null)));
  assert.match(formatRow(p,false,28),/\btiered\b/);
  assert.doesNotMatch(formatRow(p,false,28),/\bFREE\b/);
  const q=model(flat('1e308','2e307',{request:null}));
  assert.match(formatRow(q,false,23),/\bfees\?/);
});
test('narrow columns keep the price class and the stale catalog label together when possible',()=>{
  const p=model(scheduled(tier(0,0,0),tier(100,0,1)),{verification:'stale-catalog',detail:'optional source detail'});
  const display=formatRow(p,true,36);
  assert.match(display,/\btiered\b/);
  assert.match(display,/过期缓存/);
  assert.doesNotMatch(display,/optional source detail/);
});

test('integer milli-dollar per-million rates round at exact independent cent boundaries',()=>{
  for(let n=1;n<=500;n++){
    const price=flat(n+'e-9',0);
    const dollars=n<10?'0.00'+n:(Math.floor((n+5)/10)/100).toFixed(2);
    assert.equal(fmtPrice(price),'$'+dollars+'/$0.00',String(n));
    assert.equal(isFree(price),false);
  }
});
test('all display widths retain the column budget and never invent free',()=>{
  const p=model(scheduled(tier(0,0,0),tier(100,.01,.02)),{
    id:'中文👩‍💻fixture-model',verification:'stale-catalog',detail:'源：fixture source',context_length:32768});
  for(let width=1;width<=100;width++){
    const line=formatRow(p,true,width,{favorite:{has:()=>true}});
    assert.ok(cellWidth(line)<=width,line);
    assert.doesNotMatch(line,/\bFREE\b/);
  }
});
test('equivalent quotes do not alter source rows or erase duplicate capability and limit rules',()=>{
  const a=model(flat('1.0e-6','2e-6'),{context_length:16000,max_output_tokens:8000,supported_parameters:['tools','temperature']});
  const b=model({pricing:{input:.000001,output:.000002}},{
    context_length:8192,max_output_tokens:4096,supported_parameters:['tools']});
  const before=JSON.stringify([a,b]);
  const result=normalizeModels([a,b])[0];
  assert.equal(JSON.stringify([a,b]),before);
  assert.equal(result.context_length,8192);
  assert.equal(result.max_output_tokens,4096);
  assert.deepEqual(result.supported_parameters,['tools']);
  assert.equal(fmtPrice(result),'$1.00/$2.00');
});

test('an unrecognized numeric pricing field is neither a verified free component nor a known charge',()=>{
  for(const marker of [0,1000]){
    const p=flat(0,0,{future_marker:marker});
    assert.equal(isFree(p),false);
    assert.equal(fmtPrice(p),'fees unknown $0.00/$0.00');
  }
});
