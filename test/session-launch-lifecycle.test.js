'use strict';
// Actual router/launcher with synthetic credentials, private fixture paths and
// fake Claude. No provider service, native account or package runner is used.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {execFile,spawn}=require('node:child_process');
const {promisify}=require('node:util');
const {once}=require('node:events');
const ROOT=path.resolve(__dirname,'..');
const exec=promisify(execFile);
const shell=process.env.TEST_SHELL||'sh';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function temp(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'crouter-launch-life-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
async function until(predicate,description,ms=8000){const deadline=Date.now()+ms;while(!predicate()){assert.ok(Date.now()<deadline,description);await pause(15);}}
function fixture(t,provider,opts={}){
  const dir=temp(t);
  for(const folder of ['bin','lib'])fs.cpSync(path.join(ROOT,folder),path.join(dir,folder),{recursive:true});
  for(const folder of ['providers','home','state','tmp','stubs'])fs.mkdirSync(path.join(dir,folder));
  fs.writeFileSync(path.join(dir,'VERSION'),'fixture\n');
  fs.writeFileSync(path.join(dir,'providers','demo.sh'),`PROVIDER_NAME=demo\n${provider}\n`);
  const capture=path.join(dir,'capture.json'),claude=path.join(dir,'stubs','claude');
  const source=`#!${process.execPath}\nconst fs=require('node:fs'),path=require('node:path');\nconst args=process.argv.slice(2);\nlet configPath;const i=args.indexOf('--mcp-config');if(i>=0)configPath=args[i+1];\nlet config,mode,dirMode;if(configPath&&fs.existsSync(configPath)){config=JSON.parse(fs.readFileSync(configPath));mode=fs.statSync(configPath).mode&0o777;dirMode=fs.statSync(path.dirname(configPath)).mode&0o777;}\nlet row={args,env:process.env,pid:process.pid,ppid:process.ppid,configPath,config,mode,dirMode};\n${opts.claudeCode||''}\nfs.writeFileSync(${JSON.stringify(capture+'.tmp')},JSON.stringify(row));fs.renameSync(${JSON.stringify(capture+'.tmp')},${JSON.stringify(capture)});\n${opts.hold?'setInterval(()=>{},1000);':''}\n`;
  fs.writeFileSync(claude,source,{mode:0o700});
  const security=path.join(dir,'stubs','security');fs.writeFileSync(security,'#!/bin/sh\nexit 44\n',{mode:0o700});
  const env={HOME:path.join(dir,'home'),XDG_STATE_HOME:path.join(dir,'state'),XDG_CONFIG_HOME:path.join(dir,'home/.config'),TMPDIR:path.join(dir,'tmp'),USER:'fixture',LANG:'C.UTF-8',TERM:'xterm-256color',
    PATH:path.join(dir,'stubs')+':'+process.env.PATH,NODE_BIN:process.execPath,CLAUDE_BIN:claude,CROUTER_GATEWAY_PORT:'0',CROUTER_ALLOW_UNSAFE_HOOKS:'1'};
  const command=path.join(dir,'bin','crouter');
  const run=(args,over={})=>exec(shell,[command,...args],{cwd:dir,env:{...env,...over},timeout:15000});
  const read=()=>JSON.parse(fs.readFileSync(capture,'utf8'));
  return {dir,env,run,read,capture,claude,command,tmp:env.TMPDIR};
}
const local='BASE_URL=http://127.0.0.1:9\nMODEL=demo-model\nAUTH_MODE=none\nMODELS_DISCOVERY=static';
const bearer='BASE_URL=http://127.0.0.1:9\nMODEL=demo-model\nAUTH_MODE=env\nAUTH_REFERENCE=FIXTURE_KEY\n_AUTH_SCHEME=bearer\nMODELS_DISCOVERY=static';
function renderer(t){
  const dir=temp(t);const render=(profile,file,env={})=>exec(process.execPath,[path.join(ROOT,'lib/provider-assets.js'),'render',profile,file],{env:{...env,PATH:process.env.PATH},timeout:3000});
  return {dir,render};
}

test('sealed direct endpoint, credential, model, tiers and limits win over conflicting extra environment',async t=>{
  const f=fixture(t,`${bearer}\nCONTEXT_TOKENS=65536\nMAX_OUTPUT_TOKENS=2048\nAUTO_COMPACT_TOKENS=32000\nEXTRA_ENV='ANTHROPIC_BASE_URL=http://127.0.0.1:8\nANTHROPIC_AUTH_TOKEN=foreign-token\nANTHROPIC_API_KEY=\nANTHROPIC_MODEL=foreign-model\nANTHROPIC_DEFAULT_OPUS_MODEL=foreign-tier\nCLAUDE_CODE_SUBAGENT_MODEL=foreign-sub\nCLAUDE_CODE_MAX_CONTEXT_TOKENS=999999\nCLAUDE_CODE_MAX_OUTPUT_TOKENS=999999\nCLAUDE_CODE_AUTO_COMPACT_WINDOW=999999'`);
  await f.run(['demo','--once'],{FIXTURE_KEY:'fixture-bound-token'});const e=f.read().env;
  assert.equal(e.ANTHROPIC_BASE_URL,'http://127.0.0.1:9');assert.equal(e.ANTHROPIC_AUTH_TOKEN,'fixture-bound-token');assert.equal(e.ANTHROPIC_API_KEY,'');
  assert.equal(e.ANTHROPIC_MODEL,'demo-model');assert.equal(e.ANTHROPIC_DEFAULT_OPUS_MODEL,'demo-model');assert.equal(e.CLAUDE_CODE_SUBAGENT_MODEL,'demo-model');
  assert.equal(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS,'65536');assert.equal(e.CLAUDE_CODE_MAX_OUTPUT_TOKENS,'2048');assert.equal(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW,'32000');
});
test('unknown planned limits and ordinary provider auth cannot be replaced via passthrough declarations',async t=>{
  const f=fixture(t,`${bearer}\nPASSTHROUGH_ENV='ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_MODEL CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_MAX_CONTEXT_TOKENS NODE_OPTIONS NODE_PATH'\nEXTRA_ENV='CLAUDE_CODE_MAX_OUTPUT_TOKENS=99999\nCLAUDE_CODE_AUTO_COMPACT_WINDOW=99999'`);
  await f.run(['demo'],{FIXTURE_KEY:'fixture-bound-token',ANTHROPIC_BASE_URL:'http://127.0.0.1:8',ANTHROPIC_API_KEY:'foreign-key',ANTHROPIC_MODEL:'foreign',CLAUDE_CODE_OAUTH_TOKEN:'fixture-native-session',CLAUDE_CODE_MAX_CONTEXT_TOKENS:'99999',NODE_OPTIONS:'--no-warnings',NODE_PATH:f.dir});const e=f.read().env;
  assert.equal(e.ANTHROPIC_BASE_URL,'http://127.0.0.1:9');assert.equal(e.ANTHROPIC_MODEL,'demo-model');
  for(const key of ['ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_MAX_CONTEXT_TOKENS','CLAUDE_CODE_MAX_OUTPUT_TOKENS','CLAUDE_CODE_AUTO_COMPACT_WINDOW','NODE_OPTIONS','NODE_PATH'])assert.equal(e[key],undefined,key);
});
test('literal glob bytes remain literal and malformed environment diagnostics never disclose raw values',async t=>{
  const f=fixture(t,`${local}\nEXTRA_ENV='FIXTURE_PATTERN=*\nnot-an-assignment-secret-fixture'`);
  fs.writeFileSync(path.join(f.dir,'FIXTURE_PATTERN=unexpected'),'');
  const result=await f.run(['demo']);assert.equal(f.read().env.FIXTURE_PATTERN,'*');
  assert.doesNotMatch(result.stdout+result.stderr,/not-an-assignment-secret-fixture/);
});
test('native passthrough retains exact multiline/trailing-newline values without admitting prohibited loader options',async t=>{
  const f=fixture(t,`${local}\nNATIVE_BACKEND=bedrock\nEXTRA_ENV='CLAUDE_CODE_USE_BEDROCK=1'\nPASSTHROUGH_ENV='AWS_SHARED_CREDENTIALS_FILE ANTHROPIC_DEFAULT_OPUS_MODEL NODE_OPTIONS ANTHROPIC_API_KEY ANTHROPIC_BASE_URL'`);
  const value='fixture path\nnext\n\n';await f.run(['demo','--version'],{AWS_SHARED_CREDENTIALS_FILE:value,ANTHROPIC_DEFAULT_OPUS_MODEL:'native-deployment',NODE_OPTIONS:'--no-warnings',ANTHROPIC_API_KEY:'foreign-key',ANTHROPIC_BASE_URL:'http://127.0.0.1:8'});const e=f.read().env;
  assert.equal(e.AWS_SHARED_CREDENTIALS_FILE,value);assert.equal(e.ANTHROPIC_DEFAULT_OPUS_MODEL,'native-deployment');assert.equal(e.CLAUDE_CODE_USE_BEDROCK,'1');
  for(const key of ['NODE_OPTIONS','ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL'])assert.equal(e[key],undefined,key);
});
test('ambient keypool URL/token cannot replace a direct session or terminate an unrelated fixture process',async t=>{
  const f=fixture(t,bearer);const unrelated=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);let exited=false;unrelated.once('exit',()=>{exited=true;});t.after(()=>{if(!exited)unrelated.kill('SIGTERM');});
  await f.run(['demo'],{FIXTURE_KEY:'fixture-bound-token',KEYPOOL_URL:'http://127.0.0.1:8',KEYPOOL_AUTH_TOKEN:'ambient-token',KEYPOOL_PID:String(unrelated.pid)});const e=f.read().env;
  assert.equal(e.ANTHROPIC_BASE_URL,'http://127.0.0.1:9');assert.equal(e.ANTHROPIC_AUTH_TOKEN,'fixture-bound-token');assert.equal(exited,false);
});
test('all --check does not unlink an inherited, unrelated MCP configuration path',async t=>{
  const f=fixture(t,local);const other=path.join(f.dir,'unrelated.json');fs.writeFileSync(other,'keep me');
  await f.run(['all','--check'],{PROVIDER_MCP_CONFIG:other});assert.equal(fs.readFileSync(other,'utf8'),'keep me');
});
test('all uses its own gateway, empty MCP policy and no inherited provider skill environment',async t=>{
  const f=fixture(t,local);const plugin=path.join(f.dir,'foreign-plugin');fs.mkdirSync(plugin);
  const env={ASSET_PLUGIN_DIRS:plugin,ASSET_PLAN_PLUGIN_DIRS:plugin,_PLAN_FIRST_TOKEN:'foreign-plan',PROVIDER_ASSET_ENV:'FOREIGN_VENDOR_TOKEN=foreign-token',NATIVE_BACKEND:'bedrock',MAX_OUTPUT_TOKENS:'8888',AUTO_COMPACT_TOKENS:'7777'};
  for(const enabled of ['1','0']){
    await f.run(['all'],{...env,CROUTER_PROVIDER_ASSETS:enabled});const row=f.read();
    assert.match(row.env.ANTHROPIC_BASE_URL,/^http:\/\/127\.0\.0\.1:\d+$/);assert.match(row.env.ANTHROPIC_AUTH_TOKEN,/^[a-f0-9]{64}$/);
    assert.equal(row.env.FOREIGN_VENDOR_TOKEN,undefined);assert.equal(row.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,undefined);assert.equal(row.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,undefined);
    assert.equal(row.args.includes('--plugin-dir'),false);if(enabled==='1')assert.deepEqual(row.config,{mcpServers:{}});else assert.equal(row.configPath,undefined);
  }
});
test('literal argv after -- cannot suppress managed MCP, effort or permission-option defaults',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty\nEFFORT=high`);
  const tail=['--','--mcp-config','--effort','--permission-mode'];await f.run(['demo','--', ...tail],{BYPASS_PERMISSIONS:'1'});const args=f.read().args;
  const marker=args.indexOf('--');assert.deepEqual(args.slice(marker),tail);const before=args.slice(0,marker);
  assert.ok(before.includes('--strict-mcp-config'));assert.ok(before.includes('--mcp-config'));assert.ok(before.includes('--dangerously-skip-permissions'));assert.equal(before[before.indexOf('--effort')+1],'high');
});
test('crouter -- separator before Claude flags is consumed and --permission-mode avoids duplicate bypass',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty`);
  await f.run(['demo','--once','--','-p','hello','--output-format','stream-json','--permission-mode','bypassPermissions'],{BYPASS_PERMISSIONS:'1'});
  const args=f.read().args;
  assert.equal(args.includes('--'),false);
  assert.deepEqual(args.slice(-6),['-p','hello','--output-format','stream-json','--permission-mode','bypassPermissions']);
  assert.equal(args.filter(a=>a==='--dangerously-skip-permissions').length,0);
});
test('explicit supplied MCP config remains an override; explicit strict alone retains the managed config',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty`);const user=path.join(f.dir,'user.json');fs.writeFileSync(user,'{"mcpServers":{}}');
  await f.run(['demo','--mcp-config',user]);assert.deepEqual(f.read().args,['--mcp-config',user]);
  await f.run(['demo','--strict-mcp-config']);const row=f.read();
  assert.equal(row.args.filter(arg=>arg==='--strict-mcp-config').length,1);assert.ok(row.args.includes('--mcp-config'));assert.deepEqual(row.config,{mcpServers:{}});
});
test('external env command receives no provider credential argv',async t=>{
  const f=fixture(t,bearer);const capture=path.join(f.dir,'env-argv');
  // A deliberately instrumented local executable exposes what would be a
  // fleeting process-argv leak. The actual token stays synthetic.
  fs.writeFileSync(path.join(f.dir,'stubs','env'),`#!/bin/sh\nprintf '%s\\n' "$@" > '${capture}'\nexec /usr/bin/env "$@"\n`,{mode:0o700});
  const token='fixture-private-launch-token';await f.run(['demo'],{FIXTURE_KEY:token});assert.equal(f.read().env.ANTHROPIC_AUTH_TOKEN,token);
  if(fs.existsSync(capture))assert.doesNotMatch(fs.readFileSync(capture,'utf8'),new RegExp(token));
});
test('managed plugin paths with literal brackets/spaces are not glob-expanded or duplicated',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty\nASSET_PLUGIN_DIRS="$FIXTURE_PLUGIN\n$FIXTURE_PLUGIN"`);
  const plugin=path.join(f.dir,'plugin [one]');fs.mkdirSync(plugin);fs.mkdirSync(path.join(f.dir,'plugin o'));
  await f.run(['demo'],{FIXTURE_PLUGIN:plugin});const args=f.read().args;
  const actual=[];for(let i=0;i<args.length;i++)if(args[i]==='--plugin-dir')actual.push(args[i+1]);assert.deepEqual(actual,[plugin]);
});
test('renderer refuses a linked or existing output target without modifying its preimage',async t=>{
  const {dir,render}=renderer(t);const victim=path.join(dir,'victim'),link=path.join(dir,'link.json'),hard=path.join(dir,'hard.json');fs.writeFileSync(victim,'untouched',{mode:0o644});
  fs.symlinkSync(victim,link);fs.linkSync(victim,hard);
  for(const target of [link,hard,victim]){
    await assert.rejects(render('empty',target),/output|profile|file/);assert.equal(fs.readFileSync(victim,'utf8'),'untouched');
  }
});
test('renderer rejects malformed token header values without writing a profile or logging the credential',async t=>{
  const {dir,render}=renderer(t);const output=path.join(dir,'out.json');
  await assert.rejects(render('dashscope',output,{CR_API_TOKEN:'fixture-hidden-token\nheader-injection'}),error=>{
    assert.doesNotMatch(error.stderr+error.stdout,/fixture-hidden-token|header-injection/);return true;});assert.equal(fs.existsSync(output),false);
});
test('AIHubMix profile is API-only even if a separate plan token is present',async t=>{
  const {dir,render}=renderer(t);const output=path.join(dir,'out.json');await render('aihubmix',output,{CR_PLAN_TOKEN:'foreign-plan',CR_API_TOKEN:'fixture-api'});
  assert.equal(JSON.parse(fs.readFileSync(output)).mcpServers['crouter-aihubmix-api'].headers.Authorization,'Bearer fixture-api');
  const noApi=path.join(dir,'empty.json');await render('aihubmix',noApi,{CR_PLAN_TOKEN:'foreign-plan'});assert.deepEqual(JSON.parse(fs.readFileSync(noApi)),{mcpServers:{}});
});
test('Qiniu managed MCP service id cannot smuggle an encoded separator or control character',async t=>{
  const {dir,render}=renderer(t);for(const [i,id] of ['nested%2Fservice','nested%5cservice','id%0aescape'].entries()){
    const file=path.join(dir,`out-${i}`);await assert.rejects(render('qiniu',file,{CR_API_TOKEN:'fixture-api',CR_QINIU_MCP_URLS:'https://api.qnaigc.com/v1/mcp/http-streamable/'+id}),/QINIU_MCP_URLS/);assert.equal(fs.existsSync(file),false);
  }
});
test('secret MCP file is mode 0600 inside a private session-owned directory, deleted on normal return',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty`);fs.chmodSync(f.tmp,0o755);
  await f.run(['demo']);const row=f.read();assert.equal(row.mode,0o600);assert.equal(row.dirMode,0o700);
  assert.notEqual(path.dirname(row.configPath),f.tmp);assert.equal(fs.existsSync(row.configPath),false);assert.equal(fs.existsSync(path.dirname(row.configPath)),false);
});
test('cleanup refuses an MCP file replaced by the fake Claude after launch',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty`,{claudeCode:`if(configPath){fs.renameSync(configPath,configPath+'.old');fs.writeFileSync(configPath,'foreign replacement');}`});
  await f.run(['demo']);const row=f.read();assert.equal(fs.readFileSync(row.configPath,'utf8'),'foreign replacement');assert.equal(fs.existsSync(row.configPath+'.old'),true);
});
test('plan skill credential overrides a conflicting generic provider extra environment entry',async t=>{
  const f=fixture(t,`${local}\nAUTH_MODE=surfaces\nPLAN_URL=http://127.0.0.1:9\nPLAN_KEY_ENV=FIXTURE_PLAN\nPLAN_MODEL=demo-model\nASSET_PROFILE=minimax\nEXTRA_ENV='MINIMAX_API_KEY=foreign-token\nMINIMAX_REGION=foreign'`);
  await f.run(['demo'],{FIXTURE_PLAN:'fixture-plan-token'});const row=f.read();assert.equal(row.env.MINIMAX_API_KEY,'fixture-plan-token');assert.equal(row.env.MINIMAX_REGION,'cn');
  assert.equal(row.config.mcpServers['crouter-minimax-token-plan'].env.MINIMAX_API_KEY,'fixture-plan-token');
});
test('SIGHUP reaps the actual fake Claude and its private MCP asset',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty`,{hold:true});
  const child=spawn(shell,[f.command,'demo'],{cwd:f.dir,env:f.env,stdio:['ignore','ignore','ignore']});
  let row;const closed=once(child,'close');t.after(()=>{if(!child.killed)child.kill('SIGTERM');if(row)try{const cmd=require('node:child_process').execFileSync('ps',['-p',String(row.pid),'-o','command='],{encoding:'utf8'});if(cmd.includes(f.claude))process.kill(row.pid,'SIGTERM');}catch(_){} });
  await until(()=>fs.existsSync(f.capture),'fake Claude not ready');row=f.read();child.kill('SIGHUP');
  const [code,signal]=await closed;assert.equal(signal,null);assert.equal(code,129);
  await until(()=>{try{process.kill(row.pid,0);return false;}catch(e){return e.code==='ESRCH';}},'fake Claude survived HUP');assert.equal(fs.existsSync(row.configPath),false);
});

test('an undeclared billing surface cannot provide a credential to the session skill or MCP',async t=>{
  const f=fixture(t,`${local}\nAUTH_MODE=surfaces\nPLAN_KEY_ENV=FIXTURE_PLAN\nAPI_URL=http://127.0.0.1:9\nAPI_KEY_ENV=FIXTURE_API\nAPI_MODEL=demo-model\nASSET_PROFILE=minimax`);
  await f.run(['demo'],{FIXTURE_PLAN:'unbound-plan-token',FIXTURE_API:'fixture-api-token'});const row=f.read();
  assert.deepEqual(row.config,{mcpServers:{}});assert.equal(row.env.MINIMAX_API_KEY,undefined);assert.equal(row.env.MINIMAX_REGION,undefined);
});
test('ambient first-token runtime state cannot activate a plan asset on a no-auth direct session',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=minimax`);
  await f.run(['demo'],{_PLAN_FIRST_TOKEN:'ambient-plan-token'});const row=f.read();assert.deepEqual(row.config,{mcpServers:{}});assert.equal(row.env.MINIMAX_API_KEY,undefined);
});
test('the renderer cannot publish a secret into a private session directory replaced after allocation',async t=>{
  const f=fixture(t,`${local}\nAUTH_MODE=surfaces\nPLAN_URL=http://127.0.0.1:9\nPLAN_KEY_ENV=FIXTURE_PLAN\nPLAN_MODEL=demo-model\nASSET_PROFILE=minimax`);
  const victim=path.join(f.dir,'unrelated.json');fs.writeFileSync(victim,'unrelated');
  const wrapper=path.join(f.dir,'stubs','node-wrapper');fs.writeFileSync(wrapper,`#!/bin/sh\ncase "$1:$2" in\n  */provider-assets.js:render)\n    out=$4; parent=\${out%/*}\n    case \${parent##*/} in crouter-mcp.*) mv "$parent" "$parent.moved"; mkdir -m 700 "$parent" ;; *) rm -f "$out"; ln -s "$VICTIM" "$out" ;; esac ;;\nesac\nexec "$REAL_NODE" "$@"\n`,{mode:0o700});
  await assert.rejects(f.run(['demo'],{FIXTURE_PLAN:'fixture-private-token',NODE_BIN:wrapper,REAL_NODE:process.execPath,VICTIM:victim}),/MCP profile/);
  assert.equal(fs.readFileSync(victim,'utf8'),'unrelated');assert.equal(fs.existsSync(f.capture),false);
  for(const name of fs.readdirSync(f.tmp).filter(name=>name.startsWith('crouter-mcp.'))){const dir=path.join(f.tmp,name);if(fs.lstatSync(dir).isDirectory())assert.deepEqual(fs.readdirSync(dir),[]);}
});
test('typed launch environment treats newline-prefixed framing and shell metacharacters as data',async t=>{
  const f=fixture(t,`${local}\nNATIVE_BACKEND=bedrock\nEXTRA_ENV='CLAUDE_CODE_USE_BEDROCK=1'\nPASSTHROUGH_ENV=AWS_SESSION_TOKEN`);
  const marker=path.join(f.dir,'unexpected'),value=`first\nX\nNANTHROPIC_MODEL\nEforeign\n$(touch '${marker}')`;
  await f.run(['demo','--version'],{AWS_SESSION_TOKEN:value});const row=f.read();assert.equal(row.env.AWS_SESSION_TOKEN,value);assert.equal(row.env.ANTHROPIC_MODEL,'demo-model');assert.equal(fs.existsSync(marker),false);
});

test('a second terminal signal cannot interrupt an already-owned cleanup transaction',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty\nPOST_STOP='printf started > "$FIXTURE_STOP_MARK"; sleep 0.5'`,{hold:true});
  const mark=path.join(f.dir,'stop-started'),child=spawn(shell,[f.command,'demo'],{cwd:f.dir,env:{...f.env,FIXTURE_STOP_MARK:mark},stdio:['ignore','ignore','ignore']});
  let row;const closed=once(child,'close');t.after(()=>{if(!child.killed)child.kill('SIGTERM');if(row)try{const cmd=require('node:child_process').execFileSync('ps',['-p',String(row.pid),'-o','command='],{encoding:'utf8'});if(cmd.includes(f.claude))process.kill(row.pid,'SIGTERM');}catch(_){} });
  await until(()=>fs.existsSync(f.capture),'fake Claude not ready');row=f.read();child.kill('SIGTERM');
  await until(()=>fs.existsSync(mark),'owned cleanup did not begin');child.kill('SIGTERM');
  const [code,signal]=await closed;assert.equal(signal,null);assert.equal(code,143);
  await until(()=>{try{process.kill(row.pid,0);return false;}catch(e){return e.code==='ESRCH';}},'second signal left fake Claude alive',1500);
  assert.equal(fs.existsSync(row.configPath),false);
});

test('a refused unsafe POST_STOP cannot abort the remaining owned asset cleanup',async t=>{
  const f=fixture(t,`${local}\nASSET_PROFILE=empty\nPOST_STOP='printf forbidden > "$FIXTURE_STOP_MARK"'`);
  const mark=path.join(f.dir,'forbidden');const result=await f.run(['demo'],{CROUTER_ALLOW_UNSAFE_HOOKS:'0',FIXTURE_STOP_MARK:mark}).catch(error=>error);
  assert.match(result.stderr,/refusing unsafe POST_STOP hook/);assert.equal(fs.existsSync(mark),false);
  const row=f.read();assert.equal(fs.existsSync(row.configPath),false);assert.equal(fs.existsSync(path.dirname(row.configPath)),false);assert.equal(result.code??0,0);
});
