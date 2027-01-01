'use strict';
// A menu consumes one complete schema-1 inventory, not arbitrary JSON
// scalars, duplicated identities, or partially parsed rows. No credentials
// are collected here; the only key fields are registered reference names.
const {safeId}=require('./catalog-models.js');
const {PROVIDER}=require('./state-schema.js');
const {SERVICE}=require('./credential-registry.js');
const object=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value));
const string=(value,max)=>typeof value==='string'&&value.length<=max;
function parseInventory(text){
  const rows=[],providers=new Set();
  const invalid=()=>{throw new Error('invalid provider inventory');};
  for(const line of text.split('\n')){
    if(!line.trim())continue;
    let row;
    try{row=JSON.parse(line);}catch(_){invalid();}
    if(!object(row)||row.schema_version!==1||!string(row.name,128)||!PROVIDER.test(row.name)||providers.has(row.name)||
       !string(row.description,4096)||!string(row.status,128)||!string(row.model,512)||
       !string(row.authMode,128)||typeof row.hasPlan!=='boolean'||typeof row.hasApi!=='boolean'||
       !Array.isArray(row.models)||!Array.isArray(row.keys)||rows.length>=256||
       (row.localProfileRevision!==undefined&&(!string(row.localProfileRevision,64)||!/^([a-f0-9]{64})$/.test(row.localProfileRevision))))invalid();
    const modelIds=new Set(),keys=new Map();
    for(const model of row.models){
      if(!object(model)||!safeId(model.id)||modelIds.has(model.id)||
         (model.name!==undefined&&!string(model.name,4096)))invalid();
      modelIds.add(model.id);
    }
    for(const key of row.keys){
      if(!object(key)||!['main','plan','api'].includes(key.surface)||!string(key.ref,256)||!SERVICE.test(key.ref))invalid();
      // Historic provider declarations can repeat the same registration;
      // display one exact reference per billing surface.
      keys.set(key.surface+'\0'+key.ref,{surface:key.surface,ref:key.ref});
    }
    providers.add(row.name);
    rows.push({...row,keys:[...keys.values()]});
  }
  return rows;
}
module.exports={parseInventory};
