'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const {spawn,spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-model-endpoints-'));
const servers=[];let gateway;
const serve=model=>new Promise(resolve=>{const s=http.createServer((req,res)=>{let body='';req.on('data',c=>body+=c);req.on('end',()=>{try{if(req.headers['transfer-encoding']||!req.headers['content-length']){res.statusCode=400;return res.end(JSON.stringify({error:'transfer encoding is not supported'}));}assert.equal(req.headers['content-length'],String(Buffer.byteLength(body,'utf8')));const data=JSON.parse(body);assert.equal(data.model,model);assert.equal(req.headers.authorization,'Bearer crouter');assert.notEqual(req.headers['x-api-key'],'fixture-token');assert.equal(data.output_config.effort,'max');res.setHeader('content-type','application/json');res.end(JSON.stringify({model,seen:data}));}catch(e){res.statusCode=500;res.end(JSON.stringify({error:e.message}));}});});s.listen(0,'127.0.0.1',()=>{servers.push(s);resolve(s.address().port);});});
const post=(port,model)=>new Promise((resolve,reject)=>{const p=http.request({host:'127.0.0.1',port,path:'/v1/messages',method:'POST',headers:{'authorization':'Bearer fixture-token','content-type':'application/json'}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve(JSON.parse(body)));});p.on('error',reject);p.end(JSON.stringify({model,messages:[{role:'user',content:'测试 Unicode 🌟'}],output_config:{effort:'max'},tools:[{name:'test',input_schema:{type:'object'}}]}));});
(async()=>{
 const a=await serve('inkling-2-mini'),b=await serve('hauhau/qwen3.6-35b-a3b'),c=await serve('splash/qwen3.8-27b'),d=await serve('splash-huihui/qwen3.8-27b'),e=await serve('inkling-2-mini-unbound-v3');
 const env={PATH:process.env.PATH,HOME:tmp,XDG_STATE_HOME:tmp,CR_PREFIX:'splash',CR_AUTH_MODE:'none',CR_API_URL:`http://127.0.0.1:${a}`,CR_MODELS:'inkling-2-mini hauhau/qwen3.6-35b-a3b splash/qwen3.8-27b splash-huihui/qwen3.8-27b inkling-2-mini-unbound-v3',CR_MODEL_ENDPOINT_OVERRIDES:`inkling-2-mini=http://127.0.0.1:${a} hauhau/qwen3.6-35b-a3b=http://127.0.0.1:${b} splash/qwen3.8-27b=http://127.0.0.1:${c} splash-huihui/qwen3.8-27b=http://127.0.0.1:${d} inkling-2-mini-unbound-v3=http://127.0.0.1:${e}`};
 const build=overrides=>spawnSync(process.execPath,[path.join(root,'lib/route-build.js'),'candidates'],{env:{...env,...overrides},encoding:'utf8'});
 const good=build({});assert.equal(good.status,0,good.stderr);const route=JSON.parse(good.stdout);assert.equal(route.modelEndpoints['hauhau/qwen3.6-35b-a3b'],`http://127.0.0.1:${b}`);assert.equal(route.modelEndpoints['splash/qwen3.8-27b'],`http://127.0.0.1:${c}`);assert.equal(route.modelEndpoints['splash-huihui/qwen3.8-27b'],`http://127.0.0.1:${d}`);assert.equal(route.modelEndpoints['inkling-2-mini-unbound-v3'],`http://127.0.0.1:${e}`);
 for(const bad of [{CR_MODEL_ENDPOINT_OVERRIDES:'other=http://127.0.0.1:1'},{CR_MODEL_ENDPOINT_OVERRIDES:'hauhau/qwen3.6-35b-a3b=https://remote.example'},{CR_MODEL_ENDPOINT_OVERRIDES:'hauhau/qwen3.6-35b-a3b=http://user:secret@127.0.0.1:1'},{CR_AUTH_MODE:'static',CR_API_KEY:'fake-key'}])assert.notEqual(build(bad).status,0);
 console.log('ok model endpoints exact unauthenticated loopback declaration');
 let busyCalls = 0;
 const busy = http.createServer((req, res) => {
   req.resume();
   busyCalls++;
   res.writeHead(429, {'content-type': 'application/json', 'retry-after': '600'});
   res.end('{"error":{"type":"rate_limit_error"}}');
 });
 servers.push(busy);
 await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
 route.models.push('busy', 'busy-alias');
 route.modelEndpoints.busy = 'http://127.0.0.1:' + busy.address().port;
 route.modelEndpoints['busy-alias'] = route.modelEndpoints.busy + '/';
 const file=path.join(tmp,'routes.json');fs.writeFileSync(file,JSON.stringify([route]));gateway=spawn(process.execPath,[path.join(root,'bin/gateway')],{env:{PATH:process.env.PATH,CROUTER_ROUTES_FILE:file,CROUTER_GATEWAY_PORT:'0',CROUTER_GATEWAY_TOKEN:'fixture-token'},stdio:['ignore','pipe','pipe']});let output='';const port=await new Promise((resolve,reject)=>{gateway.stdout.on('data',c=>{output+=c;const m=output.match(/CROUTER_GATEWAY_LISTENING_PORT=(\d+)/);if(m)resolve(Number(m[1]));});gateway.on('exit',code=>reject(new Error('gateway exited '+code)));});
 for(const id of ['inkling-2-mini','hauhau/qwen3.6-35b-a3b','splash/qwen3.8-27b','splash-huihui/qwen3.8-27b','inkling-2-mini-unbound-v3']){const result=await post(port,'splash/'+id);assert.equal(result.model,id);assert.equal(result.seen.tools[0].name,'test');assert.equal(result.seen.messages[0].content,'测试 Unicode 🌟');}
 console.log('ok model endpoints gateway forwards native Unicode body with exact UTF-8 Content-Length to the selected listener');
 assert.equal((await post(port, 'splash/busy')).error.type, 'rate_limit_error');
 assert.equal((await post(port, 'splash/busy-alias')).error.type, 'overloaded_error');
 assert.equal((await post(port, 'splash/inkling-2-mini')).model, 'inkling-2-mini',
   'a rejected listener must not cool a different local endpoint');
 assert.equal((await post(port, 'splash/busy')).error.type, 'overloaded_error');
 assert.equal(busyCalls, 1, 'aliases sharing a listener must respect its cooldown');
 console.log('ok model endpoints isolate cooldowns but share them across equivalent listener URLs');
 const badFile=path.join(tmp,'bad-routes.json');route.modelEndpoints['hauhau/qwen3.6-35b-a3b']='https://remote.example';fs.writeFileSync(badFile,JSON.stringify([route]));const rejected=spawnSync(process.execPath,[path.join(root,'bin/gateway')],{env:{PATH:process.env.PATH,CROUTER_ROUTES_FILE:badFile,CROUTER_GATEWAY_PORT:'0'},encoding:'utf8'});assert.notEqual(rejected.status,0);console.log('ok model endpoints gateway independently rejects unsafe snapshots');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{if(gateway)gateway.kill('SIGTERM');for(const s of servers)s.close();fs.rmSync(tmp,{recursive:true,force:true});});
