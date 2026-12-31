'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const home=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-songe-test-'));
const raw='hauhau/qwen3.6-35b-a3b',alias='songe/qwen3.6-35b-a3b';
const otherRaw='publisher/other-dense-model',otherAlias='songe/other-dense-model';
const calls=[];
let server,holdCatalog=false,catalogResponseAt=0;
const heldCatalogs=[];
const clientEntered=path.join(home,'client-entered');
async function until(predicate,message){const limit=Date.now()+10000;while(!predicate()){assert.ok(Date.now()<limit,message);await new Promise(resolve=>setTimeout(resolve,10));}}
function run(args,extra={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.env.TEST_SHELL||'sh',[path.join(root,'bin/crouter'),'songe',...args],{
      env:{PATH:process.env.PATH,HOME:home,XDG_STATE_HOME:path.join(home,'state'),NODE_BIN:process.execPath,
        CLAUDE_BIN:path.join(home,'claude'),SONGE_URL:`http://127.0.0.1:${server.address().port}`,SONGE_UPSTREAM_MODEL:alias,...extra}
    });
    let stdout='',stderr='';child.stdout.on('data',x=>stdout+=x);child.stderr.on('data',x=>stderr+=x);
    const timeout=setTimeout(()=>{child.kill('SIGTERM');reject(Error('Songe launch timed out'));},15000);
    child.on('error',reject);child.on('close',code=>{clearTimeout(timeout);resolve({code,stdout,stderr});});
  });
}
(async()=>{
  fs.writeFileSync(path.join(home,'claude'),`#!${process.execPath}\n`+String.raw`
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const clientStartedAt=Date.now();
fs.writeFileSync(path.join(__dirname,'client-entered'),String(clientStartedAt));
const body={model:process.env.ANTHROPIC_MODEL||'hauhau/qwen3.6-35b-a3b',max_tokens:37,stream:false,
 system:'System rules',messages:[{role:'user',content:'Tool test'}],
 tools:[{name:'inspect_state',description:'Read state',input_schema:{type:'object',properties:{key:{type:'string'}},required:['key']}}]};
const req=http.request(new URL('/v1/messages',process.env.ANTHROPIC_BASE_URL),{method:'POST',headers:{'Content-Type':'application/json'}},res=>{
 let s='';res.on('data',x=>s+=x);res.on('end',()=>{console.log(JSON.stringify({status:res.statusCode,response:JSON.parse(s),base:process.env.ANTHROPIC_BASE_URL,token:process.env.ANTHROPIC_AUTH_TOKEN,clientStartedAt,context:process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS}));});
});req.on('error',e=>{console.error(e.message);process.exitCode=1;});req.end(JSON.stringify(body));
`,{mode:0o700});
  server=http.createServer((req,res)=>{
    let text='';req.on('data',x=>text+=x);req.on('end',()=>{
      calls.push({path:req.url,method:req.method,authorization:req.headers.authorization,body:text?JSON.parse(text):null});
      res.setHeader('Content-Type','application/json');
      if(req.url==='/api/state?service=1')res.end(JSON.stringify({schema:1,service_running:true,service_version:'0.1.0a15',installation_id:'test-installation'}));
      else if(req.url==='/v1/models'){const respond=()=>{catalogResponseAt=Date.now();res.end(JSON.stringify({data:[{id:alias,root:raw},{id:otherAlias,root:otherRaw,context_length:262144}]}));};if(holdCatalog)heldCatalogs.push(respond);else respond();}
      else if(req.url==='/v1/chat/completions')res.end(JSON.stringify({id:'chat-test',object:'chat.completion',model:calls.at(-1).body.model,
        choices:[{index:0,message:{role:'assistant',content:null,tool_calls:[{id:'call-1',type:'function',function:{name:'inspect_state',arguments:'{"key":"progress"}'}}]},finish_reason:'tool_calls'}],
        usage:{prompt_tokens:10,completion_tokens:8,total_tokens:18}}));
      else {res.statusCode=404;res.end('{}');}
    });
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const plan=await run(['--model',raw,'--plan']);assert.equal(plan.code,0,plan.stderr);
  const p=JSON.parse(plan.stdout);assert.equal(p.model,raw);assert.equal(calls.length,0,'preview must not contact Songe');
  const aliasPlan=await run(['--model',alias,'--plan']);assert.equal(aliasPlan.code,0,aliasPlan.stderr);assert.equal(JSON.parse(aliasPlan.stdout).model,raw);
  assert.ok(!plan.stdout.includes('"effort":"max"'));
  const launched=await run(['--once','-p','test'],{SONGE_URL:`http://127.0.0.1:${server.address().port}/`});assert.equal(launched.code,0,launched.stderr);
  const out=JSON.parse(launched.stdout);assert.equal(out.status,200);assert.equal(out.response.model,raw,'client identity stays unchanged');
  assert.equal(out.response.content[0].type,'tool_use');assert.equal(out.response.content[0].name,'inspect_state');
  assert.equal(out.token,'songe');
  assert.notEqual(new URL(out.base).port,'7614','adapter uses a private ephemeral port');
  const completion=calls.find(x=>x.path==='/v1/chat/completions');assert.equal(completion.body.model,alias);
  assert.equal(completion.body.max_tokens,37);assert.equal(completion.body.tools[0].function.name,'inspect_state');
  for(const field of ['temperature','top_p','repetition_penalty','presence_penalty','frequency_penalty'])assert.equal(completion.body[field],undefined,field+' must inherit native default');
  assert.equal(completion.authorization,undefined,'native credentials never reach Songe');
  await new Promise(resolve=>{http.get(out.base+'/health',()=>assert.fail('session adapter survived exit')).on('error',resolve);});
  // Hold the actual Songe catalog response until the client entry marker.
  // Startup speed and cloud scheduling no longer decide this ordering test.
  holdCatalog=true;fs.rmSync(clientEntered,{force:true});catalogResponseAt=0;
  const pendingInteractive=run(['--once']);pendingInteractive.catch(()=>{});
  try {await until(()=>fs.existsSync(clientEntered)&&heldCatalogs.length>0,'interactive Claude did not enter while catalog was withheld');assert.equal(catalogResponseAt,0);}
  finally {holdCatalog=false;for(const respond of heldCatalogs.splice(0))respond();}
  const interactive=await pendingInteractive;assert.equal(interactive.code,0,interactive.stderr);
  const early=JSON.parse(interactive.stdout.trim().split('\n').at(-1));assert.equal(early.status,200,JSON.stringify(early)+'\n'+interactive.stderr);
  assert.match(interactive.stdout,/opening Claude/);
  assert.ok(early.clientStartedAt<=catalogResponseAt,'interactive Claude enters before model checks finish');
  const count=calls.length;
  const wrong=await run(['--once','--model','other-model','-p','test']);assert.notEqual(wrong.code,0);
  assert.match(wrong.stderr,/not exposed/);assert.equal(calls.filter(x=>x.path==='/v1/chat/completions').length,2,'unknown model never remapped to configured alias');
  const remote=await run(['--plan'],{SONGE_URL:'https://example.invalid'});assert.notEqual(remote.code,0);assert.equal(calls.length,count+2);
  const failedNode=path.join(home,'failed-node');
  // Keep the actual child relationship for every other Node operation.
  // The fixture fails only the dedicated adapter serve entry point.
  const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
  fs.writeFileSync(failedNode,`#!/bin/sh\ncase "$1" in */songe-adapter.mjs) if [ "${'$'}{2:-}" = serve ]; then printf '%s\n' owned-adapter-failure-fixture >&2; exit 9; fi ;; esac\nexec ${quote(process.execPath)} "$@"\n`,{mode:0o700});
  const failed=await run(['--once','-p','test'],{NODE_BIN:failedNode});assert.notEqual(failed.code,0);
  const diagnostic=failed.stderr.match(/inspect ([^\n]+\/adapter\.log)/)?.[1];assert.ok(diagnostic,failed.stderr);
  assert.match(fs.readFileSync(diagnostic,'utf8'),/owned-adapter-failure-fixture/,'failed startup keeps its actionable diagnostic');
  assert.ok(path.basename(path.dirname(diagnostic)).startsWith('crouter-songe-session.'));
  fs.rmSync(path.dirname(diagnostic),{recursive:true,force:true});
  const generic=await run(['--once','--model',otherRaw,'-p','test']);assert.equal(generic.code,0,generic.stderr);
  assert.equal(JSON.parse(generic.stdout).response.model,otherRaw);
  assert.equal(JSON.parse(generic.stdout).context,'262144','new model context comes from its own metadata');
  assert.equal(calls.filter(x=>x.path==='/v1/chat/completions').at(-1).body.model,otherAlias,'non-default models bind by root metadata');
  console.log('songe: no-load planning, private adapter, unchanged identity, native defaults, tools, alias scope and owned cleanup passed');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{if(server)server.close();fs.rmSync(home,{recursive:true,force:true});});
