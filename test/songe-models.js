'use strict';
const assert=require('node:assert/strict');
const {modelId,catalogRows,resolveModel,contextLimit}=require('../lib/songe-models.js');
const d={data:[{id:'songe/a',root:'publisher/a'},{id:'songe/b',root:'publisher/b'}]};
assert.equal(resolveModel(d,'publisher/b'),'songe/b');
assert.equal(resolveModel(d,'publisher/a','songe/a'),'songe/a');
assert.equal(resolveModel({data:[{id:'songe/legacy'}]},'publisher/a','songe/legacy'),'songe/legacy');
assert.throws(()=>resolveModel(d,'publisher/b','songe/a'),/does not match/);
assert.throws(()=>resolveModel({data:[...d.data,{id:'songe/duplicate',root:'publisher/a'}]},'publisher/a'),/ambiguous/);
assert.throws(()=>resolveModel({data:[{id:'songe/a',root:'publisher/a'},{id:'songe/a',root:'publisher/b'}]},'publisher/a'),/ambiguous/);
assert.throws(()=>resolveModel(d,'unknown'),/not exposed/);
assert.equal(modelId({id:'songe/a',root:{secret:'fixture'}}),null);
assert.equal(modelId({id:'songe/a',root:'bad\nvalue'}),null);
assert.equal(modelId({id:'songe/legacy'}),'songe/legacy');
console.log('songe metadata: independent root bindings, legacy aliases, ambiguity and invalid identity checks passed');

assert.equal(contextLimit({data:[{id:'songe/a',root:'publisher/a',context_length:262144}]},'publisher/a','songe/a'),262144);
assert.equal(contextLimit({data:[{id:'songe/a',root:'publisher/a',context_length:262144}]},'publisher/a','songe/a','65536'),65536);
assert.equal(contextLimit({data:[{id:'songe/a',root:'publisher/a',context_length:{secret:'fixture'}}]},'publisher/a','songe/a'),undefined);

assert.throws(()=>resolveModel({data:[{id:'publisher/a',root:'publisher/b'}]},'publisher/a'),/not exposed/);
assert.throws(()=>resolveModel({data:[{id:'songe/a',root:'publisher/a'},{id:'songe/a',root:'invalid root'}]},'publisher/a'),/ambiguous/);
const partial=catalogRows({data:[{id:'songe/a',root:'publisher/a'},{id:'songe/a',root:'publisher/b'},{id:'songe/b',root:'publisher/b'}]});
assert.equal(partial.incomplete,true);
assert.deepEqual(partial.rows,[{id:'songe/b',root:'publisher/b'}]);
assert.deepEqual(catalogRows({data:[]}),{rows:[],incomplete:false});
