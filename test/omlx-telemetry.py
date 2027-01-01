#!/usr/bin/env python3
"""Synthetic oMLX logs, power points and owned temp processes; no Apple APIs."""
import argparse
import importlib.util
import json
import math
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path

ROOT=Path(__file__).resolve().parent.parent
SCRIPT=ROOT/'lib'/'omlx-telemetry.py'
sys.path.insert(0,str(ROOT/'lib'))
spec=importlib.util.spec_from_file_location('fixture_omlx_telemetry',SCRIPT)
tel=importlib.util.module_from_spec(spec)
sys.modules[spec.name]=tel
spec.loader.exec_module(tel)

def line(seconds,message):
    return '2026-12-20 14:32:%02d,000 - fixture - INFO - %s\n'%(seconds,message)
def done(sec,model='fixture-model',output=10,duration=10,rate=2,prompt=None):
    return line(sec,f'Anthropic message: model={model}, {output} tokens in {duration}s ({rate} tok/s)'+(f', prompt: {prompt}' if prompt is not None else ''))
def cache(sec,req,cached,suffix):
    return line(sec,f'Prefix cache restore for {req}: source=paged cached={cached} suffix={suffix} blocks=2 lookup=1.5ms reconstruct=2.0ms')
def moe(sec,req,prompt,output,rate=80):
    return line(sec,f'MoE offload: request={req} hit_rate={rate}% hits=8 misses=2 fetched=100.0 MB prompt={prompt} output={output}')
def mtp_start(sec,uid,primed):
    return line(sec,f'MTP path activated for uid={uid} (model has mtp_forward, batch=1, primed={primed})')
def mtp_end(sec,uid,tokens,accepted=8,drafted=10,percent=80):
    return line(sec,f'MTP[{uid}] finish=stop tokens={tokens} cycles=5 tok/cycle=2.0 accept={accepted}/{drafted} ({percent}%) timing[backbone=1000.0ms mtp=20.0ms sample=1.0ms cache=2.0ms]')
def records(lines,source='fixture-log'):
    p=tel.OmlxLogParser(source_log=source)
    return [row for row in (p.feed_line(x) for x in lines) if row is not None]

def read_rows(path):
    if not path.exists():return []
    rows=[]
    for raw in path.read_text().splitlines():
        try:
            x=json.loads(raw)
            if isinstance(x,dict):rows.append(x)
        except json.JSONDecodeError:pass
    return rows

def cli(*args,check=True):
    r=subprocess.run([sys.executable,str(SCRIPT),*map(str,args)],text=True,capture_output=True,timeout=10)
    if check and r.returncode:raise AssertionError(r.stderr or r.stdout)
    return r

class ParserTests(unittest.TestCase):
    def test_interleaved_requests_bind_exact_ids_and_uid_outputs(self):
        rows=records([
            cache(1,'req-a',70,30),cache(2,'req-b',5,195),
            mtp_start(3,1,99),mtp_start(4,2,199),
            mtp_end(9,1,11),mtp_end(10,2,21),
            moe(10,'req-a',100,10,91),moe(10,'req-b',200,20,52),
            done(11,'model-a',10,10,2,100),done(12,'model-b',20,10,3,200),
        ])
        self.assertEqual([(x['request_id'],x['cached_tokens'],x['moe_hit_rate_pct']) for x in rows],
                         [('req-a',70,91.0),('req-b',5,52.0)])
        self.assertEqual([x['decode_seconds'] for x in rows],[6.0,6.0])
    def test_ambiguous_equal_completions_do_not_steal_pending_metrics(self):
        rows=records([cache(1,'a',30,70),cache(2,'b',50,50),moe(10,'a',100,10),moe(10,'b',100,10),
                      done(11,prompt=100),done(12,prompt=100)])
        self.assertEqual(len(rows),2)
        for row in rows:
            self.assertIsNone(row['cache_hit_pct'])
            self.assertIsNone(row['moe_hit_rate_pct'])
            self.assertNotIn(row['request_id'],('a','b'))
    def test_missing_metadata_is_not_measured_zero(self):
        row=records([done(20,prompt=100)])[0]
        self.assertIsNone(row['cached_tokens'])
        self.assertIsNone(row['cache_hit_pct'])
        self.assertIsNone(row['uncached_prompt_tokens'])
    def test_bad_log_timestamp_and_malformed_decimal_do_not_kill_recorder(self):
        rows=records(['2026-99-20 14:32:10,000 - fixture - INFO - broken\n',
                      line(10,'Anthropic message: model=bad, 10 tokens in 2..5s (5.0 tok/s)'),done(20)])
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]['model'],'fixture-model')
    def test_impossible_cache_and_mtp_values_are_not_reported(self):
        row=records([cache(1,'req-a',150,10),mtp_start(3,1,99),mtp_end(9,1,11,accepted=12,drafted=10,percent=120),
                     moe(10,'req-a',100,10),done(11,prompt=100)])[0]
        self.assertIsNone(row['cached_tokens'])
        self.assertIsNone(row['uncached_prompt_tokens'])
        self.assertIsNone(row['mtp_accept_pct'])
    def test_mtp_end_with_another_output_count_does_not_bind(self):
        row=records([mtp_start(3,1,499),mtp_end(9,1,900),done(11,output=10,prompt=100)])[0]
        self.assertIsNone(row['mtp_cycles'])
        self.assertIsNone(row['mtp_accept_pct'])
    def test_same_timestamp_different_models_have_distinct_fallback_identity(self):
        rows=records([done(20,'model-a'),done(20,'model-b')])
        self.assertNotEqual(rows[0]['request_id'],rows[1]['request_id'])
    def test_historical_timezone_uses_that_dates_offset(self):
        if not hasattr(time,'tzset'):self.skipTest('tzset unavailable')
        old=os.environ.get('TZ')
        try:
            os.environ['TZ']='America/New_York';time.tzset()
            expected=datetime(2026,7,1,12).timestamp()
            winter=datetime(2026,1,1,12).timestamp()
            self.assertEqual(tel.parse_log_ts('2026-07-01 12:00:00','000'),expected)
            self.assertEqual(tel.parse_log_ts('2026-01-01 12:00:00','000'),winter)
        finally:
            if old is None:os.environ.pop('TZ',None)
            else:os.environ['TZ']=old
            time.tzset()
    def test_original_unambiguous_format_is_preserved(self):
        r=records([cache(1,'req-c',70,30),mtp_start(3,1,99),mtp_end(9,1,11),moe(10,'req-c',100,10),done(11,prompt=100)])[0]
        self.assertEqual(r['request_id'],'req-c')
        self.assertEqual(r['cached_tokens'],70)
        self.assertEqual(r['uncached_prompt_tokens'],30)
        self.assertEqual(r['decode_seconds'],6)
        self.assertEqual(r['mtp_accept_pct'],80)

class PowerTests(unittest.TestCase):
    def sample(self,t,w):return {'ts':float(t),'system_watts':w,'gpu_watts':w/2 if isinstance(w,(int,float)) else None}
    def test_sparse_gap_cannot_extrapolate_whole_request_energy(self):
        result=tel.align_power([self.sample(0,100),self.sample(100,100)],0,None,100,100,None,10)
        self.assertIsNone(result.get('request_energy_joules'))
        self.assertIsNone(result.get('joules_per_output_token'))
    def test_irregular_spacing_is_time_weighted(self):
        result=tel.align_power([self.sample(0,0),self.sample(0.5,100),self.sample(2,100)],0,1,2,2,1,10)
        self.assertAlmostEqual(result['avg_system_watts'],87.5,places=2)
        self.assertAlmostEqual(result['request_energy_joules'],175,places=2)
    def test_unknown_decode_phase_never_borrows_whole_window_average(self):
        result=tel.align_power([self.sample(x,100) for x in range(3)],0,None,2,2,None,10)
        self.assertIsNone(result.get('decode_avg_system_watts'))
        self.assertIsNone(result.get('decode_energy_joules'))
    def test_nonfinite_and_negative_power_never_become_measurements(self):
        result=tel.align_power([self.sample(0,math.nan),self.sample(1,-100),self.sample(2,math.inf)],0,1,2,2,1,10)
        self.assertIsNone(result.get('avg_system_watts'))
        self.assertIsNone(result.get('request_energy_joules'))
    def test_partial_recent_cache_is_supplemented_by_disk(self):
        with tempfile.TemporaryDirectory() as tmp:
            out=Path(tmp);start=tel.parse_log_ts('2026-12-20 14:32:00','000')
            row=records([done(10,duration=10,output=10,prompt=100)])[0]
            for i in range(11):
                tel.atomic_append_jsonl(out/'samples-2026-12-20.jsonl',self.sample(start+i,100))
            self.assertTrue(tel.commit_request(out,row,[self.sample(start+10,100)]))
            r=read_rows(out/'requests.jsonl')[0]
            self.assertGreaterEqual(r['power_samples'],10)
            self.assertAlmostEqual(r['request_energy_joules'],1000,places=2)

class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name);self.out=self.root/'metrics';self.log=self.root/'server.log'
    def tearDown(self):self.temp.cleanup()
    def ingest(self,log=None):return cli('ingest','--log',log or self.log,'--out-dir',self.out)
    def test_committed_ledger_deduplicates_even_if_legacy_sidecar_is_lost(self):
        self.log.write_text(cache(1,'req-a',5,95)+moe(10,'req-a',100,10)+done(11,prompt=100))
        self.ingest()
        (self.out/'seen_requests.json').unlink(missing_ok=True)
        self.assertIn('ingested 0 new',self.ingest().stdout)
        self.assertEqual(len(read_rows(self.out/'requests.jsonl')),1)
    def test_corrupt_seen_sidecar_is_not_authoritative(self):
        self.log.write_text(done(20));self.ingest()
        (self.out/'seen_requests.json').write_text('{bad')
        self.assertIn('ingested 0 new',self.ingest().stdout)
        self.assertEqual(len(read_rows(self.out/'requests.jsonl')),1)
    def test_reused_engine_request_id_in_new_generation_is_not_dropped(self):
        self.log.write_text(moe(4,'reused',100,10)+done(5,'model-a',duration=5,prompt=100)+
                            moe(19,'reused',200,10)+done(20,'model-b',duration=5,prompt=200))
        self.ingest();rows=read_rows(self.out/'requests.jsonl')
        self.assertEqual([r['model'] for r in rows],['model-a','model-b'])
    def test_partial_ledger_tail_cannot_swallow_next_committed_record(self):
        self.log.write_text(done(20,'one'));self.ingest()
        with (self.out/'requests.jsonl').open('ab') as f:f.write(b'{"incomplete-fixture":')
        second=self.root/'second.log';second.write_text(done(21,'two'))
        self.ingest(second)
        self.assertEqual([r['model'] for r in read_rows(self.out/'requests.jsonl')],['one','two'])
        self.assertTrue(any(b'incomplete-fixture' in p.read_bytes() for p in self.out.iterdir() if p.is_file() and p.name!='requests.jsonl'))
    def test_concurrent_ingest_commits_one_copy(self):
        self.log.write_text(done(20));args=[sys.executable,str(SCRIPT),'ingest','--log',str(self.log),'--out-dir',str(self.out)]
        children=[subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.PIPE) for _ in range(3)]
        for p in children:
            p.communicate(timeout=10);self.assertEqual(p.returncode,0)
        self.assertEqual(len(read_rows(self.out/'requests.jsonl')),1)
    def test_summary_skips_scalars_and_reports_unknowns_without_crashing(self):
        self.log.write_text(done(20));self.ingest()
        with (self.out/'requests.jsonl').open('a') as f:f.write('null\n[]\n{"model":"bad","prompt_tokens":"not-a-number"}\n')
        r=cli('summary','--out-dir',self.out,'--recent',1)
        self.assertIn('Requests: 1',r.stdout)
        self.assertNotIn('not-a-number',r.stdout)
    def test_live_tail_waits_for_complete_line(self):
        self.log.write_text('');p=self.start_recorder()
        try:
            wait_until(lambda:self.out.exists(),3)
            raw=done(20);cut=len(raw)//2
            self.log.write_text(raw[:cut]);time.sleep(0.65)
            with self.log.open('a') as f:f.write(raw[cut:])
            wait_until(lambda:len(read_rows(self.out/'requests.jsonl'))==1,3)
        finally:self.stop(p)
    def test_rotation_drains_old_inode_before_switching(self):
        self.log.write_text(done(19,'first'));p=self.start_recorder()
        try:
            wait_until(lambda:len(read_rows(self.out/'requests.jsonl'))==1,3)
            p.send_signal(signal.SIGSTOP)
            rotated=self.root/'server.old';self.log.rename(rotated)
            with rotated.open('a') as f:f.write(done(20,'old-final'))
            self.log.write_text(done(21,'new-first'))
            p.send_signal(signal.SIGCONT)
            wait_until(lambda:len(read_rows(self.out/'requests.jsonl'))>=3,3)
            self.assertEqual({r['model'] for r in read_rows(self.out/'requests.jsonl')},{'first','old-final','new-first'})
        finally:
            try:p.send_signal(signal.SIGCONT)
            except ProcessLookupError:pass
            self.stop(p)
    def test_copytruncate_during_record_commit_resume_revalidates_observed_anchor(self):
        # The yield deliberately stands in for a recorder blocked committing
        # the previous complete event. No timing/sleep dependency.
        from omlx_log_tail import LogTail
        self.log.write_text(done(19,'before-commit')+done(20,'old-unread-buffer'))
        tail=LogTail(self.log)
        try:
            pending=tail.drain()
            self.assertEqual(next(pending)['model'],'before-commit')
            self.log.write_text(done(21,'new-generation-with-longer-content')+done(22,'new-generation-second-record'))
            # Bound a failed loop as well as checking all expected records.
            from itertools import islice
            after=list(islice(pending,8))+list(islice(tail.drain(),8))
            self.assertEqual([row['model'] for row in after],
                             ['new-generation-with-longer-content','new-generation-second-record'])
        finally:tail.close()
    def test_copytruncate_regrowth_is_not_mistaken_for_old_offset(self):
        self.log.write_text(done(19,'old'));p=self.start_recorder()
        try:
            wait_until(lambda:len(read_rows(self.out/'requests.jsonl'))==1,3)
            p.send_signal(signal.SIGSTOP)
            self.log.write_text(done(21,'new-generation-with-a-longer-model-name-than-before'))
            p.send_signal(signal.SIGCONT)
            wait_until(lambda:len(read_rows(self.out/'requests.jsonl'))==2,3)
            self.assertEqual(read_rows(self.out/'requests.jsonl')[-1]['model'],'new-generation-with-a-longer-model-name-than-before')
        finally:
            try:p.send_signal(signal.SIGCONT)
            except ProcessLookupError:pass
            self.stop(p)
    def test_renamed_same_physical_log_still_deduplicates(self):
        self.log.write_text(done(20));self.ingest()
        rotated=self.root/'rotated.log';self.log.rename(rotated)
        self.assertIn('ingested 0 new',self.ingest(rotated).stdout)
    def test_recent_summary_is_chronological_not_backfill_order(self):
        self.log.write_text(done(21,'newer'));self.ingest()
        old=self.root/'old.log';old.write_text(done(10,'older'));self.ingest(old)
        r=cli('summary','--out-dir',self.out,'--recent',1)
        self.assertIn('14:32:21',r.stdout.split('Last 1 Requests:')[-1])
        self.assertNotIn('14:32:10',r.stdout.split('Last 1 Requests:')[-1])
    def test_linked_metrics_destination_is_not_modified(self):
        self.out.mkdir();victim=self.root/'unrelated-fixture';victim.write_bytes(b'fixture-preimage\n')
        (self.out/'requests.jsonl').symlink_to(victim)
        self.log.write_text(done(20))
        r=cli('ingest','--log',self.log,'--out-dir',self.out,check=False)
        self.assertNotEqual(r.returncode,0);self.assertEqual(victim.read_bytes(),b'fixture-preimage\n')
    def test_health_metadata_does_not_follow_redirects(self):
        import http.server
        import threading
        hits=[]
        class Peer(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                if self.path=='/health':
                    self.send_response(302);self.send_header('Location','/unexpected');self.end_headers()
                else:
                    raw=b'{"pid":123,"status":"healthy","engine_pool":{}}'
                    self.send_response(200);self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
            def log_message(self,*args):pass
        server=http.server.HTTPServer(('127.0.0.1',0),Peer)
        worker=threading.Thread(target=server.serve_forever,daemon=True);worker.start()
        try:
            probe=object.__new__(tel.AppleHardwareProbe)
            probe._sample_ioreport=lambda:{'gpu_watts':None,'gpu_active_pct':None}
            probe._sample_memory=lambda:{'swap_used_mb':None,'memory_wired_gb':None,'memory_active_gb':None}
            probe._read_smc_float=lambda key:None
            result=probe.sample('http://127.0.0.1:%s/health'%server.server_port)
            self.assertEqual(hits,['/health']);self.assertIsNone(result['omlx_pid'])
        finally:server.shutdown();server.server_close();worker.join()
    def test_hardware_sampler_lease_is_reacquired_after_peer_exit_and_probe_failure(self):
        import fcntl
        self.out.mkdir();lock=(self.out/'hardware.lock').open('a+')
        fcntl.flock(lock.fileno(),fcntl.LOCK_EX)
        self.log.write_text("")
        script = """
import importlib.util,sys,time,argparse
from pathlib import Path
file=Path(sys.argv[1]);sys.path.insert(0,str(file.parent))
spec=importlib.util.spec_from_file_location('fake_omlx_recorder',file)
module=importlib.util.module_from_spec(spec);sys.modules[spec.name]=module;spec.loader.exec_module(module)
attempts=0
class FakeProbe:
    def sample(self,health_url=None):
        global attempts
        attempts+=1
        if attempts==1:raise RuntimeError('synthetic sample failure')
        return {'schema':1,'ts':time.time(),'system_watts':100.0,'gpu_watts':40.0}
    def close(self):pass
module.AppleHardwareProbe=FakeProbe
sys.exit(module.cmd_record(argparse.Namespace(out_dir=sys.argv[2],log=sys.argv[3],no_hardware=False,
    follow_all=False,watch_pid=0,interval=0.25,url='http://127.0.0.1:1',session_id='fixture')))
"""
        p=subprocess.Popen([sys.executable,'-c',script,str(SCRIPT),str(self.out),str(self.log)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        try:
            time.sleep(0.6)
            fcntl.flock(lock.fileno(),fcntl.LOCK_UN)
            wait_until(lambda:any(read_rows(x) for x in self.out.glob('samples-*.jsonl')),4)
        finally:
            lock.close();self.stop(p)
    def test_csv_export_never_truncates_preexisting_temporary_alias(self):
        self.log.write_text(done(20));self.ingest()
        victim=self.root/'unrelated-csv-fixture';victim.write_bytes(b'known-preimage')
        csv_file=self.out/'export.csv';(self.out/'export.csv.tmp').symlink_to(victim)
        cli('summary','--out-dir',self.out,'--csv',csv_file)
        self.assertEqual(victim.read_bytes(),b'known-preimage')
        self.assertFalse(csv_file.is_symlink())
        self.assertIn('request_id',csv_file.read_text())
    def start_recorder(self):
        return subprocess.Popen([sys.executable,str(SCRIPT),'record','--no-hardware','--interval','0.25',
            '--log',str(self.log),'--out-dir',str(self.out)],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    def stop(self,p):
        if p.poll() is None:p.terminate()
        try:_,err=p.communicate(timeout=5)
        except subprocess.TimeoutExpired:p.kill();_,err=p.communicate()
        self.assertEqual(p.returncode,0,err.decode('utf-8','replace'))

def wait_until(fn,seconds):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        if fn():return
        time.sleep(0.05)
    raise AssertionError('telemetry fixture did not publish expected complete records')

if __name__=='__main__':unittest.main(verbosity=2)
