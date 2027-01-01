#!/usr/bin/env python3
"""Real CLI/PTY and synthetic local directory regressions; never a provider API."""
import http.server
import json
import os
import pathlib
import pty
import re
import select
import shutil
import signal
import subprocess
import tempfile
import termios
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SHELL = os.environ.get('TEST_SHELL', 'sh')
NODE = shutil.which('node')
PROMPT = '请选择：'
PICK = 'Enter 确认'
ROWS = [
    {'id': 'alpha', 'name': 'Alpha'},
    {'id': 'beta', 'name': 'Beta 中文'},
    {'id': 'qwen', 'name': 'Qwen'},
    {'id': 'qwen/qwen3.8-27b:free', 'name': 'Retired'},
    {'id': 'embedding', 'type': 'embedding'},
    {'id': 'price', 'pricing': {'prompt': '0', 'completion': '0'}},
    {'id': 'price', 'pricing': {'prompt': '0', 'completion': '0.1'}},
]


class Terminal:
    def __init__(self, args, env):
        self.master, self.slave = pty.openpty()
        self.before = termios.tcgetattr(self.slave)
        self.proc = subprocess.Popen(args, env=env, stdin=self.slave, stdout=self.slave,
                                     stderr=self.slave, start_new_session=True)
        self.output = bytearray()
        self.offset = 0

    def read(self, timeout=.1):
        if select.select([self.master], [], [], timeout)[0]:
            try:
                self.output.extend(os.read(self.master, 65536))
            except OSError:
                pass

    def expect(self, text, timeout=10):
        target = text.encode()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            position = self.output.find(target, self.offset)
            if position >= 0:
                self.offset = position + len(target)
                return
            self.read()
            if self.proc.poll() is not None and self.output.find(target, self.offset) < 0:
                break
        raise AssertionError(f'prompt not observed: {text!r}: {self.text[-3000:]}')

    @property
    def text(self):
        return self.output.decode('utf-8', 'replace')

    def send(self, text):
        os.write(self.master, text.encode())

    def finish(self, timeout=10):
        deadline = time.monotonic() + timeout
        while self.proc.poll() is None and time.monotonic() < deadline:
            self.read()
        self.read()
        if self.proc.poll() is None:
            raise AssertionError(f'terminal child did not exit: {self.text[-2000:]}')
        return self.proc.returncode

    def close(self):
        # The fixture process group was allocated solely for this test.
        # A broken original dispatcher can exit without reaping its picker.
        # The entire specifically allocated fixture group remains ours.
        try:
            os.killpg(self.proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        if self.proc.poll() is None:
            self.proc.wait()
        os.close(self.master)
        os.close(self.slave)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.private = tempfile.TemporaryDirectory(prefix='crouter-interaction-')
        self.addCleanup(self.private.cleanup)
        self.base = pathlib.Path(self.private.name)
        self.repo = self.base/'repo'
        self.repo.mkdir()
        for name in ('bin', 'lib'):
            shutil.copytree(ROOT/name, self.repo/name)
        (self.repo/'providers').mkdir()
        (self.repo/'VERSION').write_text('fixture\n')
        self.home = self.base/'home'
        self.home.mkdir()
        self.state = self.home/'state'/'crouter'
        self.state.mkdir(parents=True)
        self.spy = self.base/'started'
        self.native = self.base/'native'
        self.native.write_text('#!/bin/sh\nif [ "${NATIVE_SIGNAL:-}" = 1 ]; then kill -TERM "$$"; fi\nprintf "child:%s\\n" "${ANTHROPIC_MODEL:-native}"\nexit 0\n')
        self.native.chmod(0o700)
        stub = self.base/'bin'
        stub.mkdir()
        for name in ('security','curl'):
            p=stub/name
            p.write_text('#!/bin/sh\nexit 44\n')
            p.chmod(0o700)
        self.requests = []
        requests = self.requests
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                requests.append({'path':self.path,'auth':self.headers.get('Authorization')})
                body=json.dumps({'data':ROWS},ensure_ascii=False).encode()
                self.send_response(200)
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self,*args):
                pass
        self.server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler)
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url='http://127.0.0.1:'+str(self.server.server_port)
        self.official=self.base/'legacy-request.jsonl'
        # Even the retired original HTTPS implementation is fully synthetic.
        # Every other non-loopback HTTP(S) request fails before accessing a socket.
        preload=self.base/'offline.cjs'
        preload.write_text("""
const fs=require('fs'),http=require('http'),https=require('https'),{EventEmitter}=require('events'),{Readable}=require('stream');
const original=http.request;
http.request=function(target,...args){
 const host=typeof target==='object'?(target.hostname||target.host):new URL(target).hostname;
 if(host!=='127.0.0.1')throw Error('unexpected non-fixture HTTP');
 return original.call(this,target,...args);
};
https.request=function(target,...args){
 const cb=args.at(-1),options=(args.length>1?args[0]:target)||{};
 const host=target.hostname||target.host;
 if(host!=='openrouter.ai')throw Error('unexpected non-fixture HTTPS');
 fs.appendFileSync(process.env.OFFICIAL_LOG,JSON.stringify({host,path:target.path||target.pathname,auth:options.headers?.Authorization||null})+'\\n');
 const request=new EventEmitter();request.destroy=()=>{};
 request.end=()=>queueMicrotask(()=>{
  const data=Buffer.from(process.env.ROWS);
  const response=Readable.from([data]);response.statusCode=200;response.complete=true;response.headers={'content-length':String(data.length)};
  cb(response);
 });return request;
};
""")
        self.env={'PATH':str(stub)+os.pathsep+os.path.dirname(NODE)+os.pathsep+'/usr/bin:/bin',
            'HOME':str(self.home),'XDG_STATE_HOME':str(self.state.parent),'XDG_CONFIG_HOME':str(self.home/'config'),
            'XDG_CACHE_HOME':str(self.home/'cache'),'TMPDIR':str(self.base),'USER':'fixture','LANG':'C.UTF-8',
            'NODE_BIN':NODE,'CLAUDE_BIN':str(self.native),'CROUTER_PROVIDER_ASSETS':'0',
            'CROUTER_ALLOW_UNSAFE_HOOKS':'1','SPY':str(self.spy),'NODE_OPTIONS':'--require='+str(preload),
            'OFFICIAL_LOG':str(self.official),'ROWS':json.dumps({'data':ROWS}),
            'OPENROUTER_API_KEY':'fixture-public-key'}
        self.entry=str(self.repo/'bin'/'crouter')
        for provider in ('demo','second','openrouter'):
            plan=f"""PROVIDER_NAME={provider}
PROVIDER_DESC='Fixture {provider}'
BASE_URL={self.url}
MODEL=alpha
MODEL_ALIASES='beta qwen gamma'
MODEL_CONTEXT_OVERRIDES='alpha=4096 beta=8192 gamma=2048'
AUTH_MODE=none
MODELS_DISCOVERY={'remote' if provider == 'openrouter' else 'static'}
MODELS_API_URL={self.url}/v1/models
MODELS_API_AUTH=none
MODELS_API_SURFACE=public
MODEL_BLOCKED_IDS='qwen/qwen3.8-27b:free'
PRE_START='printf "%s" "$_main_model" > "$SPY"'
"""
            (self.repo/'providers'/f'{provider}.sh').write_text(plan)

    def cli(self,*args,ok=True,extra=None):
        r=subprocess.run([SHELL,self.entry,*args],env={**self.env,**(extra or {})},
                         stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=12)
        if ok:
            self.assertEqual(r.returncode,0,r.stderr)
        return r

    def legacy(self,*args,ok=True,extra=None):
        r=subprocess.run([NODE,str(self.repo/'bin'/'openrouter-models'),*args],
            env={**self.env,**(extra or {})},stdin=subprocess.DEVNULL,capture_output=True,text=True,timeout=14)
        if ok:
            self.assertEqual(r.returncode,0,r.stderr)
        return r

    def terminal(self,*args,legacy=False,extra=None):
        command=[NODE,str(self.repo/'bin'/'openrouter-models')] if legacy else [SHELL,self.entry]
        t=Terminal(command+list(args),{**self.env,**(extra or {})})
        self.addCleanup(t.close)
        return t

    def seed(self,provider='demo',model='alpha'):
        self.cli(provider,'--model',model,'--set-default')

    def saved(self,provider='demo'):
        return json.loads((self.state/f'selection-{provider}.json').read_text())['model']

    def test_paste_does_not_confirm_or_save_browse(self):
        self.seed()
        t=self.terminal('demo','--browse')
        t.expect(PICK)
        t.send('\x1b[200~beta\r\x13\t\x06\x12\x1b[201~\x1b')
        self.assertEqual(t.finish(),0)
        self.assertFalse(self.spy.exists(),t.text)
        self.assertEqual(self.saved(),'alpha')
        self.assertEqual(termios.tcgetattr(t.slave),t.before)

    def test_direct_dispatcher_signal_reaps_raw_picker(self):
        self.seed()
        t=self.terminal('demo','--browse')
        t.expect(PICK)
        t.proc.send_signal(signal.SIGTERM)
        self.assertNotEqual(t.finish(),0,t.text)
        self.assertEqual(termios.tcgetattr(t.slave),t.before,
                         'raw picker survived the dispatcher signal')
        self.assertFalse(self.spy.exists())
        self.assertEqual(self.saved(),'alpha')

    def test_home_menu_pasted_line_is_not_confirmation(self):
        self.seed()
        t=self.terminal()
        t.expect(PROMPT)
        t.send('\x1b[200~7\r\x1b[201~\x1b')
        self.assertEqual(t.finish(),0,t.text)
        self.assertNotIn('child:native',t.text)
        self.assertFalse(self.spy.exists())

    def test_home_paste_does_not_launch_or_save(self):
        self.seed()
        t=self.terminal()
        t.expect(PROMPT)
        t.send('1\r')
        t.expect('Ctrl-S 保存为默认')
        t.send('\x1b[200~demo/beta\x13\r\x1b[201~\x1b')
        t.expect(PROMPT)
        t.send('q\r')
        self.assertEqual(t.finish(),0)
        self.assertFalse(self.spy.exists(), t.text)
        self.assertEqual(self.saved(),'alpha')

    def test_home_continue_refuses_changed_displayed_model(self):
        self.seed()
        t=self.terminal()
        t.expect(PROMPT)
        self.seed(model='beta')
        t.send('\r')
        t.expect(PROMPT)
        t.send('q\r')
        self.assertEqual(t.finish(),0)
        self.assertFalse(self.spy.exists(),t.text)
        self.assertEqual(self.saved(),'beta')

    def test_home_continue_refuses_changed_displayed_provider(self):
        self.seed()
        t=self.terminal()
        t.expect(PROMPT)
        self.seed(provider='second')
        t.send('\r')
        t.expect(PROMPT)
        t.send('q\r')
        self.assertEqual(t.finish(),0)
        self.assertFalse(self.spy.exists(),t.text)
        self.assertEqual((self.state/'selection').read_text().strip(),'second')

    def test_browse_save_cannot_overwrite_newer_selection(self):
        self.seed()
        t=self.terminal('demo','--browse','--apply-only')
        t.expect(PICK)
        self.seed(model='gamma')
        t.send('beta\r')
        self.assertNotEqual(t.finish(),0,t.text)
        self.assertEqual(self.saved(),'gamma')
        self.assertFalse(self.spy.exists())

    def test_catalog_save_cannot_overwrite_newer_selection(self):
        self.seed()
        t=self.terminal('models','demo')
        t.expect(PICK)
        self.seed(model='gamma')
        t.send('beta\r')
        self.assertNotEqual(t.finish(),0,t.text)
        self.assertEqual(self.saved(),'gamma')
        self.assertFalse(self.spy.exists())

    def test_home_save_cannot_overwrite_newer_selection(self):
        self.seed()
        t=self.terminal()
        t.expect(PROMPT)
        t.send('1\r')
        t.expect('Ctrl-S 保存为默认')
        self.seed(model='gamma')
        t.send('demo/beta\x13')
        t.expect(PROMPT)
        t.send('q\r')
        self.assertEqual(t.finish(),0,t.text)
        self.assertEqual(self.saved(),'gamma')
        self.assertFalse(self.spy.exists())

    def test_legacy_public_directory_uses_shared_binding_and_filter(self):
        r=self.legacy('--list')
        rows=json.loads(r.stdout)
        self.assertEqual([row['id'] for row in rows],['alpha','beta','qwen','price'])
        self.assertEqual(rows[-1]['pricing'],{})
        self.assertFalse(self.official.exists(), 'old independent directory was contacted')
        self.assertEqual(self.requests,[{'path':'/v1/models','auth':None}])
        self.assertTrue((self.state/'models-openrouter.json').is_file())

    def test_legacy_hint_is_not_a_cache_for_changed_binding(self):
        (self.state/'openrouter-models-cache.json').write_text('[{"id":"stale-unscoped"}]')
        r=self.legacy('--list')
        self.assertEqual([x['id'] for x in json.loads(r.stdout)],['alpha','beta','qwen','price'])
        self.assertEqual(self.requests,[{'path':'/v1/models','auth':None}])

    def test_legacy_official_hint_is_bounded_and_never_promoted(self):
        provider=self.repo/'providers'/'openrouter.sh'
        provider.write_text(provider.read_text().replace(self.url,'https://openrouter.ai/api').replace('/api/v1/models','/api/v1/models'))
        old=self.state/'openrouter-models-cache.json'
        original=json.dumps(ROWS)
        old.write_text(original)
        result=self.legacy('--list')
        self.assertEqual([x['id'] for x in json.loads(result.stdout)],['alpha','beta','qwen','price'])
        self.assertIn('stale',result.stderr)
        self.assertFalse((self.state/'models-openrouter.json').exists())
        self.assertFalse(self.official.exists())
        self.assertEqual(old.read_text(),original)

    def test_explicit_save_reports_conflict_after_planning(self):
        self.seed()
        hook=self.base/'race.cjs'
        hook.write_text("""
const cp=require('node:child_process'),fs=require('node:fs');
if(process.argv[1]?.endsWith('/model-state.js')&&['write','write-checked'].includes(process.argv[2])&&!fs.existsSync(process.env.RACE_MARK)){
 fs.writeFileSync(process.env.RACE_MARK,'');
 const env={...process.env,NODE_OPTIONS:process.env.OFFLINE_PRELOAD};
 const result=cp.spawnSync(process.execPath,[process.argv[1],'write-default','demo','gamma','2048','512'],{env,stdio:'pipe'});
 if(result.status!==0)throw Error('fixture concurrent state update failed');
}
""")
        result=self.cli('demo','--model','beta','--apply-only',ok=False,extra={
            'NODE_OPTIONS':self.env['NODE_OPTIONS']+' --require='+str(hook),
            'OFFLINE_PRELOAD':self.env['NODE_OPTIONS'],'RACE_MARK':str(self.base/'race-marker')})
        self.assertTrue((self.base/'race-marker').exists())
        self.assertNotEqual(result.returncode,0,result.stdout)
        self.assertEqual(self.saved(),'gamma')
        self.assertFalse(self.spy.exists())

    def test_legacy_picker_searches_pasted_model(self):
        self.seed('openrouter')
        t=self.terminal(legacy=True)
        # Both the old and canonical pickers use this filter label.
        t.expect('Filter:')
        t.send('beta')
        # Raw input is already enabled before either usable listing.
        t.send('\r')
        self.assertEqual(t.finish(),0,t.text)
        self.assertEqual(self.saved('openrouter'),'beta')
        self.assertFalse(self.spy.exists())
        self.assertEqual(termios.tcgetattr(t.slave),t.before)

    def test_legacy_picker_q_is_search_and_escape_returns(self):
        self.seed('openrouter')
        t=self.terminal(legacy=True)
        t.expect('Filter:')
        t.send('qwen\r')
        self.assertEqual(t.finish(),0,t.text)
        self.assertEqual(self.saved('openrouter'),'qwen')
        self.assertFalse(self.spy.exists())

    def test_legacy_extra_argument_rejected_without_state_change(self):
        self.seed('openrouter')
        r=self.legacy('--set','beta','unexpected',ok=False)
        self.assertNotEqual(r.returncode,0)
        self.assertEqual(self.saved('openrouter'),'alpha')
        self.assertFalse(self.spy.exists())

    def test_home_reports_signalled_native_child(self):
        self.seed()
        t=self.terminal(extra={'NATIVE_SIGNAL':'1'})
        t.expect(PROMPT)
        t.send('7\r')
        t.expect(PROMPT)
        t.send('q\r')
        self.assertEqual(t.finish(),0,t.text)
        self.assertRegex(t.text,r'SIGTERM|退出码 143')
        self.assertFalse(self.spy.exists())

    def test_home_retains_usability_after_bad_inventory(self):
        # Call the actual home with only a deterministic dispatcher substitute.
        # The first inventory is malformed; retry supplies an empty valid set.
        fake=self.base/'menu-fixture'
        (fake/'bin').mkdir(parents=True)
        count=self.base/'inventory-count'
        script=fake/'bin'/'crouter'
        script.write_text(f'#!/bin/sh\nif [ ! -e "{count}" ]; then : > "{count}"; printf "not-json\\n"; fi\n')
        script.chmod(0o700)
        t=Terminal([NODE,str(self.repo/'lib'/'home.js'),str(fake)],self.env)
        self.addCleanup(t.close)
        t.expect('重试')
        t.send('\r')
        t.expect(PROMPT)
        t.send('q\r')
        self.assertEqual(t.finish(),0,t.text)

    def test_home_stops_oversized_inventory_that_ignores_term(self):
        fake=self.base/'menu-fixture'
        (fake/'bin').mkdir(parents=True)
        script=fake/'bin'/'crouter'
        script.write_text('#!/usr/bin/env node\nprocess.on("SIGTERM",()=>{});process.stdout.write(Buffer.alloc(8*1024*1024+1,120));setTimeout(()=>process.exit(),6500);\n')
        script.chmod(0o700)
        t=Terminal([NODE,str(self.repo/'lib'/'home.js'),str(fake)],self.env)
        self.addCleanup(t.close)
        t.expect('重试：',timeout=5)
        t.send('q\r')
        self.assertEqual(t.finish(),0,t.text)

    def test_home_hangup_during_inventory_stops_its_owned_child(self):
        fake=self.base/'menu-fixture'
        (fake/'bin').mkdir(parents=True)
        ready=self.base/'capture-ready'
        stopped=self.base/'capture-stopped'
        script=fake/'bin'/'crouter'
        script.write_text('#!/usr/bin/env node\nconst fs=require("fs");process.on("SIGTERM",()=>{fs.writeFileSync('+json.dumps(str(stopped))+',"");process.exit()});fs.writeFileSync('+json.dumps(str(ready))+',"");setTimeout(()=>process.exit(),6000);\n')
        script.chmod(0o700)
        t=Terminal([NODE,str(self.repo/'lib'/'home.js'),str(fake)],self.env)
        self.addCleanup(t.close)
        deadline=time.monotonic()+5
        while not ready.exists() and time.monotonic()<deadline:
            time.sleep(.03)
        self.assertTrue(ready.exists(),'fixture inventory did not start')
        t.proc.send_signal(signal.SIGHUP)
        self.assertIn(t.finish(),(129,-signal.SIGHUP))
        self.assertTrue(stopped.exists(),'home returned before its inventory child was stopped')
        self.assertNotIn(PROMPT,t.text)

    def test_home_bad_inventory_does_not_display_duplicate_provider(self):
        fake=self.base/'menu-fixture'
        (fake/'bin').mkdir(parents=True)
        duplicate={'schema_version':1,'name':'demo','description':'fixture','status':'local',
                   'model':'alpha','hasPlan':False,'hasApi':False,'authMode':'none','keys':[],
                   'models':[{'id':'alpha','name':'Alpha'}]}
        script=fake/'bin'/'crouter'
        script.write_text('#!/bin/sh\nprintf "%s\\n" '+repr(json.dumps(duplicate))+' '+repr(json.dumps(duplicate))+'\n')
        script.chmod(0o700)
        t=Terminal([NODE,str(self.repo/'lib'/'home.js'),str(fake)],self.env)
        self.addCleanup(t.close)
        t.expect('重试',timeout=4)
        t.send('q\r')
        self.assertEqual(t.finish(),0,t.text)
        self.assertNotIn(PROMPT,t.text)


if __name__ == '__main__':
    unittest.main(verbosity=2)
