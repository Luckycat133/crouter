#!/usr/bin/env python3
"""Real entrypoint, installer and configuration fixtures only; no services."""
import json
import os
import pathlib
import pty
import select
import time
import shutil
import signal
import shlex
import subprocess
import tempfile
import unittest

ROOT=pathlib.Path(__file__).resolve().parents[1]
SHELL=os.environ.get('TEST_SHELL','sh')
REAL_LN=shutil.which('ln')
REAL_MV=shutil.which('mv')
REAL_CP=shutil.which('cp')
REAL_STAT=shutil.which('stat')
NODE=shutil.which('node')


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='crouter-entry-fixture-')
        self.addCleanup(self.temp.cleanup)
        self.base=pathlib.Path(self.temp.name)
        self.repo=self.make_repo('checkout with space')
        self.home=self.base/'home'; self.home.mkdir()
        self.install_dir=self.base/'commands with space';self.install_dir.mkdir()
        self.tools=self.base/'tools';self.tools.mkdir()
        self.marker=self.base/'configuration-executed'
        self.prestart=self.base/'provider-started'
        self.capture=self.base/'native-capture'
        self.native=self.tools/'native-claude'
        self.native.write_text('''#!/bin/sh
printf '%s\\n' "${ANTHROPIC_BASE_URL:-}" "${ANTHROPIC_API_KEY:-}" "${ANTHROPIC_AUTH_TOKEN:-}" "${CLAUDE_CODE_OAUTH_TOKEN:-}" "$@" > CAPTURE_PATH
'''.replace('CAPTURE_PATH',shlex.quote(str(self.capture))))
        self.native.chmod(0o700)
        for cmd in ('security','curl'):
            p=self.tools/cmd;p.write_text('#!/bin/sh\nexit 95\n');p.chmod(0o700)
        self.env={'PATH':str(self.tools)+':'+os.path.dirname(NODE)+':/usr/bin:/bin',
                  'HOME':str(self.home),'XDG_STATE_HOME':str(self.home/'state'),
                  'XDG_CONFIG_HOME':str(self.home/'config'),'XDG_CACHE_HOME':str(self.home/'cache'),
                  'TMPDIR':str(self.base),'USER':'fixture','LANG':'C.UTF-8','NODE_BIN':NODE,
                  'CLAUDE_BIN':str(self.native),'INSTALL_DIR':str(self.install_dir),
                  'CROUTER_PROVIDER_ASSETS':'0','CROUTER_ALLOW_UNSAFE_HOOKS':'1','CONFIG_MARKER':str(self.marker),
                  'PRESTART_MARKER':str(self.prestart),'CAPTURE':str(self.capture)}
        self.link=self.install_dir/'crouter'

    def make_repo(self,name):
        path=self.base/name;path.mkdir()
        for n in ('bin','lib'):
            shutil.copytree(ROOT/n,path/n)
        for n in ('VERSION','install.sh','config.example.sh'):
            shutil.copy2(ROOT/n,path/n)
        (path/'providers').mkdir()
        (path/'providers'/'demo.sh').write_text(
            'PROVIDER_NAME=demo\nBASE_URL=http://127.0.0.1:9\nMODEL=fixture\nAUTH_MODE=none\n'
            """PRE_START='printf started > "$PRESTART_MARKER"'\n""")
        return path

    def run_cmd(self,args,*,env=None,timeout=10,ok=None):
        cmd=subprocess.Popen(args,env=self.env if env is None else env,cwd=self.base,
            stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
        try:
            out,err=cmd.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(cmd.pid,signal.SIGKILL);out,err=cmd.communicate()
            raise AssertionError(f'fixture command exceeded {timeout}s: {out[-500:]!r} {err[-500:]!r}')
        result=subprocess.CompletedProcess(args,cmd.returncode,out.decode('utf8','replace'),err.decode('utf8','replace'))
        if ok is True:self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        if ok is False:self.assertNotEqual(result.returncode,0,result.stdout+result.stderr)
        return result

    def install(self,repo=None,*,extra=None,ok=None,via=None):
        repo=repo or self.repo
        result=self.run_cmd([SHELL,str(via or repo/'install.sh')],env={**self.env,**(extra or {})},ok=ok)
        if ok is False:self.assertNotIn('Installed:',result.stdout)
        return result

    def cli(self,*args,extra=None,ok=None,via=None,env=None):
        return self.run_cmd([SHELL,str(via or self.repo/'bin'/'crouter'),*args],
                            env={**(self.env if env is None else env),**(extra or {})},ok=ok)

    def shim(self,name,body):
        p=self.tools/name;p.write_text('#!/bin/sh\n'+body+'\n');p.chmod(0o700)

    def config_code(self):
        return 'printf sourced > "$CONFIG_MARKER"\n'

    def config(self,content=None,mode=0o600):
        p=self.repo/'config.sh';p.write_text(content or self.config_code());p.chmod(mode);return p

    def assert_no_install(self):
        self.assertFalse(self.link.exists() or self.link.is_symlink())
        self.assertFalse((self.repo/'config.sh').exists())

    def test_install_directory_creation_failure_not_success(self):
        bad=self.base/'not-dir';bad.write_text('foreign\n')
        self.install(extra={'INSTALL_DIR':str(bad/'bin')},ok=False)
        self.assertEqual(bad.read_text(),'foreign\n');self.assert_no_install()

    def test_install_link_failure_not_success_or_config_creation(self):
        self.shim('ln','exit 55')
        self.install(ok=False);self.assert_no_install()

    def test_config_copy_failure_prevents_install(self):
        self.shim('cp','exit 55')
        self.install(ok=False);self.assert_no_install()

    def test_existing_config_directory_is_not_chmod_or_populated(self):
        cfg=self.repo/'config.sh';cfg.mkdir(mode=0o750)
        (cfg/'foreign').write_text('keep')
        self.install(ok=False)
        self.assertEqual(cfg.stat().st_mode&0o777,0o750)
        self.assertEqual([p.name for p in cfg.iterdir()],['foreign'])
        self.assertFalse(self.link.is_symlink())

    def test_linked_config_is_neither_followed_nor_installed(self):
        target=self.base/'outside-config';target.write_text(self.config_code());target.chmod(0o600)
        (self.repo/'config.sh').symlink_to(target)
        self.install(ok=False)
        self.assertEqual(target.read_text(),self.config_code())
        self.assertFalse(self.marker.exists());self.assertFalse(self.link.is_symlink())

    def test_dangling_config_never_creates_link_or_target(self):
        target=self.base/'absent-target'
        (self.repo/'config.sh').symlink_to(target)
        self.install(ok=False)
        self.assertTrue((self.repo/'config.sh').is_symlink())
        self.assertFalse(target.exists());self.assertFalse(self.link.is_symlink())

    def test_install_refuses_world_writable_config(self):
        cfg=self.config(mode=0o666)
        self.install(ok=False)
        self.assertEqual(cfg.stat().st_mode&0o777,0o666)
        self.assertFalse(self.marker.exists());self.assertFalse(self.link.is_symlink())

    def test_install_readback_detects_successful_noop(self):
        self.shim('ln','exit 0')
        self.install(ok=False);self.assert_no_install()

    def test_install_valid_unchanged_link_is_idempotent(self):
        cfg=self.config('USER_PREF=fixture\n',mode=0o640)
        self.install(ok=True)
        before=self.link.lstat().st_ino, cfg.stat().st_ino
        self.install(ok=True)
        self.assertEqual((self.link.lstat().st_ino,cfg.stat().st_ino),before)
        self.assertEqual(cfg.stat().st_mode&0o777,0o640)
        self.assertEqual(cfg.read_text(),'USER_PREF=fixture\n')

    def test_install_refuses_unrecognized_dangling_shortcut(self):
        missing=self.base/'unrelated'/'bin'/'crouter'
        self.link.symlink_to(missing)
        self.install(ok=False)
        self.assertEqual(os.readlink(self.link),str(missing))
        self.assertFalse((self.repo/'config.sh').exists())

    def test_install_replaces_live_crouter_checkout_without_other_changes(self):
        old=self.make_repo('other-checkout')
        self.link.symlink_to(old/'bin'/'crouter')
        foreign=self.install_dir/'other-command';foreign.write_text('keep')
        self.install(ok=True)
        self.assertEqual(os.readlink(self.link),str(self.repo/'bin'/'crouter'))
        self.assertEqual(foreign.read_text(),'keep')

    def test_reinstall_after_moving_checkout_uses_verified_owned_link(self):
        self.install(ok=True)
        moved=self.base/'moved checkout';self.repo.rename(moved)
        self.assertTrue(self.link.is_symlink());self.assertFalse(self.link.exists())
        self.install(moved,ok=True)
        self.assertEqual(os.readlink(self.link),str(moved/'bin'/'crouter'))

    def test_install_respects_other_writer_lock(self):
        lock=self.install_dir/'.crouter-install.lock';lock.mkdir()
        (lock/'foreign').write_text('keep')
        self.install(ok=False)
        self.assertEqual((lock/'foreign').read_text(),'keep')
        self.assertTrue(lock.is_dir());self.assert_no_install()

    def test_reported_publication_failure_restores_previous_link(self):
        old=self.make_repo('previous-checkout')
        previous=old/'bin'/'crouter';self.link.symlink_to(previous)
        previous_inode=self.link.lstat().st_ino
        # Real command completes, then its wrapper reports failure. Hook
        # both valid publication mechanisms without touching an external path.
        for name,real in [('ln',REAL_LN),('mv',REAL_MV)]:
            self.shim(name,f'''last=;for arg in "$@";do last=$arg;done
if [ "$last" = "$FAULT_DEST" ] && [ ! -e "$FAULT_MARK" ]; then
 "{real}" "$@" || exit $?
 : > "$FAULT_MARK"
 exit 55
fi
exec "{real}" "$@"''')
        fault=self.base/'publication-fault'
        self.install(extra={'FAULT_DEST':str(self.link),'FAULT_MARK':str(fault)},ok=False)
        self.assertTrue(fault.exists(),'publication fault was not reached')
        self.assertEqual(os.readlink(self.link),str(previous))
        self.assertEqual(self.link.lstat().st_ino,previous_inode)
        self.assertFalse((self.repo/'config.sh').exists())

    def test_signal_after_link_publication_rolls_back_exact_previous_link(self):
        old=self.make_repo('previous checkout signal')
        self.link.symlink_to(old/'bin'/'crouter');inode=self.link.lstat().st_ino
        fault=self.base/'signal-fault'
        for name,real in [('ln',REAL_LN),('mv',REAL_MV)]:
            self.shim(name,f'''last=;for arg in "$@";do last=$arg;done
if [ "$last" = "$FAULT_DEST" ] && [ ! -e "$FAULT_MARK" ]; then
 "{real}" "$@" || exit $?
 : > "$FAULT_MARK"
 kill -TERM "$PPID"
 exit 0
fi
exec "{real}" "$@"''')
        self.install(extra={'FAULT_DEST':str(self.link),'FAULT_MARK':str(fault)},ok=False)
        self.assertTrue(fault.exists())
        self.assertEqual(self.link.lstat().st_ino,inode)
        self.assertEqual(os.readlink(self.link),str(old/'bin'/'crouter'))
        self.assertFalse((self.repo/'config.sh').exists())
        self.assertFalse((self.install_dir/'.crouter-install.lock').exists())

    def test_config_publication_after_error_is_rolled_back(self):
        fault=self.base/'config-moved'
        self.shim('mv',f'''last=;for arg in "$@";do last=$arg;done
if [ "$last" = "$FAULT_DEST" ] && [ ! -e "$FAULT_MARK" ]; then
 "{REAL_MV}" "$@" || exit $?
 : > "$FAULT_MARK"
 exit 55
fi
exec "{REAL_MV}" "$@"''')
        self.install(extra={'FAULT_DEST':str(self.repo/'config.sh'),'FAULT_MARK':str(fault)},ok=False)
        self.assertTrue(fault.exists())
        self.assert_no_install()

    def test_foreign_record_collision_is_not_overwritten(self):
        record=self.install_dir/'.crouter-install-owner'
        record.write_text('unrelated data')
        self.install(ok=False)
        self.assertEqual(record.read_text(),'unrelated data')
        self.assert_no_install()

    def test_stale_record_does_not_authorize_a_replaced_dangling_link(self):
        self.install(ok=True)
        old_inode=self.link.lstat().st_ino
        target=os.readlink(self.link)
        new=self.install_dir/'separately-created'
        new.symlink_to(target);new.rename(self.link)
        self.assertNotEqual(self.link.lstat().st_ino,old_inode)
        moved=self.base/'new-checkout';self.repo.rename(moved)
        self.install(moved,ok=False)
        self.assertEqual(os.readlink(self.link),target)

    def test_foreign_collision_during_publication_keeps_its_bytes_and_backup(self):
        old=self.make_repo('old checkout')
        target=old/'bin'/'crouter'
        self.link.symlink_to(target)
        old_inode=self.link.lstat().st_ino
        fault=self.base/'foreign-created'
        for name,real in [('ln',REAL_LN),('mv',REAL_MV)]:
            self.shim(name,f'''last=;for arg in "$@";do last=$arg;done
if [ "$last" = "$FAULT_DEST" ] && [ ! -e "$FAULT_MARK" ]; then
 rm -f "$FAULT_DEST"
 printf foreign > "$FAULT_DEST"
 : > "$FAULT_MARK"
fi
exec "{real}" "$@"''')
        self.install(extra={'FAULT_DEST':str(self.link),'FAULT_MARK':str(fault)},ok=False)
        self.assertTrue(fault.exists())
        self.assertEqual(self.link.read_text(),'foreign')
        backup=self.install_dir/'.crouter-install.lock'/'old-command'
        self.assertTrue(backup.is_symlink())
        self.assertEqual(backup.lstat().st_ino,old_inode)
        self.assertEqual(os.readlink(backup),str(target))
        self.assertFalse((self.repo/'config.sh').exists())

    def test_collision_preflight_does_not_chmod_checkout_binary(self):
        binary=self.repo/'bin'/'crouter';binary.chmod(0o640)
        self.link.write_text('foreign')
        self.install(ok=False)
        self.assertEqual(binary.stat().st_mode&0o777,0o640)
        self.assertEqual(self.link.read_text(),'foreign')

    def test_failed_link_publication_restores_original_executable_permissions(self):
        binary=self.repo/'bin'/'crouter';binary.chmod(0o640)
        self.shim('ln','exit 55')
        self.install(ok=False)
        self.assertEqual(binary.stat().st_mode&0o777,0o640)
        self.assert_no_install()

    def test_successful_install_needs_no_node_or_auth_service(self):
        forbidden=self.base/'node-invoked'
        self.shim('node','printf called > "$NO_NODE_MARK"; exit 99')
        self.install(extra={'NODE_BIN':str(self.tools/'node'),'NO_NODE_MARK':str(forbidden)},ok=True)
        self.assertFalse(forbidden.exists())
        self.assertFalse(self.marker.exists())
        self.assertEqual((self.repo/'config.sh').stat().st_mode&0o777,0o600)

    def test_uninstall_relative_owned_shortcut(self):
        self.link.symlink_to(os.path.relpath(self.repo/'bin'/'crouter',self.install_dir))
        self.cli('uninstall','-y',via=self.link,ok=True)
        self.assertFalse(self.link.is_symlink())

    def test_uninstall_uses_invoked_custom_install_location(self):
        self.install(ok=True)
        env=dict(self.env);env.pop('INSTALL_DIR')
        self.cli('uninstall','-y',via=self.link,env=env,ok=True)
        self.assertFalse(self.link.is_symlink())

    def test_uninstall_removes_own_record_but_preserves_config(self):
        config=self.config('PERSONAL_SETTING=fixture\n')
        before=config.read_bytes()
        self.install(ok=True)
        record=self.install_dir/'.crouter-install-owner'
        self.assertTrue(record.is_file())
        self.cli('uninstall','-y',via=self.link,ok=True)
        self.assertFalse(record.exists());self.assertFalse(self.link.is_symlink())
        self.assertEqual(config.read_bytes(),before)
        self.assertFalse((self.install_dir/'.crouter-install.lock').exists())

    def test_uninstall_term_after_retirement_restores_link_and_record(self):
        self.install(ok=True)
        inode=self.link.lstat().st_ino
        record=self.install_dir/'.crouter-install-owner'
        record_bytes=record.read_bytes()
        fault=self.base/'retirement-signal'
        self.shim('mv',f'''last=;for arg in "$@";do last=$arg;done
case "$last" in */old-command)
 if [ ! -e "$FAULT_MARK" ]; then
  "{REAL_MV}" "$@" || exit $?
  : > "$FAULT_MARK"
  kill -TERM "$PPID"
  exit 0
 fi ;;
esac
exec "{REAL_MV}" "$@"''')
        self.cli('uninstall','-y',via=self.link,extra={'FAULT_MARK':str(fault)},ok=False)
        self.assertTrue(fault.exists())
        self.assertEqual(self.link.lstat().st_ino,inode)
        self.assertEqual(record.read_bytes(),record_bytes)
        self.assertFalse((self.install_dir/'.crouter-install.lock').exists())

    def test_uninstall_retirement_failure_restores_exact_link(self):
        self.install(ok=True)
        inode=self.link.lstat().st_ino
        fault=self.base/'retirement-fault'
        self.shim('mv',f'''last=;for arg in "$@";do last=$arg;done
case "$last" in */old-command)
 if [ ! -e "$FAULT_MARK" ]; then
  "{REAL_MV}" "$@" || exit $?
  : > "$FAULT_MARK"
  exit 55
 fi ;;
esac
exec "{REAL_MV}" "$@"''')
        self.cli('uninstall','-y',via=self.link,extra={'FAULT_MARK':str(fault)},ok=False)
        self.assertTrue(fault.exists())
        self.assertEqual(self.link.lstat().st_ino,inode)
        self.assertFalse((self.install_dir/'.crouter-install.lock').exists())

    def test_direct_uninstall_preserves_checked_configured_location(self):
        self.install(ok=True)
        config=self.config('INSTALL_DIR='+shlex.quote(str(self.install_dir))+'\n')
        before=config.read_bytes()
        env=dict(self.env);env.pop('INSTALL_DIR')
        self.cli('uninstall','-y',env=env,ok=True)
        self.assertFalse(self.link.is_symlink())
        self.assertEqual(config.read_bytes(),before)

    def test_confirmation_cannot_remove_a_replaced_same_target_shortcut(self):
        self.install(ok=True)
        target=os.readlink(self.link)
        # The command owns this private controlling PTY, not the real user
        # terminal. Replace the inspected shortcut while its confirmation waits.
        pid,master=pty.fork()
        if pid==0:
            os.execve(shutil.which(SHELL),[SHELL,str(self.repo/'bin'/'crouter'),'uninstall'],self.env)
        output=bytearray();reaped=False
        try:
            deadline=time.monotonic()+8
            while b'[y/N]' not in output and time.monotonic()<deadline:
                if select.select([master],[],[],.1)[0]:
                    try:output.extend(os.read(master,65536))
                    except OSError:break
            self.assertIn(b'[y/N]',output,output.decode('utf8','replace'))
            previous=self.link.lstat().st_ino
            new=self.install_dir/'outside-writer'
            new.symlink_to(target);new.rename(self.link)
            replaced=self.link.lstat().st_ino
            self.assertNotEqual(replaced,previous)
            os.write(master,b'y\n')
            deadline=time.monotonic()+8
            status=None
            while time.monotonic()<deadline:
                child,value=os.waitpid(pid,os.WNOHANG)
                if child:
                    status=os.waitstatus_to_exitcode(value);reaped=True;break
                if select.select([master],[],[],.1)[0]:
                    try:output.extend(os.read(master,65536))
                    except OSError:pass
            self.assertIsNotNone(status,output.decode('utf8','replace'))
            self.assertNotEqual(status,0,output.decode('utf8','replace'))
            self.assertEqual(self.link.lstat().st_ino,replaced)
            self.assertEqual(os.readlink(self.link),target)
        finally:
            if not reaped:
                try:os.killpg(pid,signal.SIGKILL)
                except ProcessLookupError:pass
                os.waitpid(pid,0)
            os.close(master)

    def test_uninstall_never_removes_other_checkout_link(self):
        other=self.make_repo('other-checkout')
        self.link.symlink_to(other/'bin'/'crouter')
        self.cli('uninstall','-y',ok=True)
        self.assertEqual(os.readlink(self.link),str(other/'bin'/'crouter'))

    def test_uninstall_via_own_link_does_not_execute_corrupt_config(self):
        self.link.symlink_to(self.repo/'bin'/'crouter')
        outside=self.base/'outside-config';outside.write_text(self.config_code())
        (self.repo/'config.sh').symlink_to(outside)
        self.cli('uninstall','-y',via=self.link,ok=True)
        self.assertFalse(self.link.is_symlink())
        self.assertFalse(self.marker.exists())
        self.assertTrue((self.repo/'config.sh').is_symlink())

    def test_symlink_config_rejected_before_source(self):
        outside=self.base/'outside-config';outside.write_text(self.config_code())
        (self.repo/'config.sh').symlink_to(outside)
        self.cli('--version',ok=False)
        self.assertFalse(self.marker.exists())

    def test_world_writable_config_rejected_before_source(self):
        self.config(mode=0o666)
        self.cli('--version',ok=False)
        self.assertFalse(self.marker.exists())

    def test_nonregular_config_not_treated_as_empty_defaults(self):
        (self.repo/'config.sh').mkdir()
        self.cli('--version',ok=False)
        self.assertFalse(self.marker.exists())

    def test_dangling_config_is_not_treated_as_absent(self):
        (self.repo/'config.sh').symlink_to(self.base/'absent')
        self.cli('--version',ok=False)

    def test_bad_config_status_is_not_ignored(self):
        self.config('return 17\n')
        result=self.cli('--version',ok=False)
        self.assertNotIn('crouter fixture',result.stdout)

    def test_checked_config_descriptor_never_sources_replacement(self):
        config=self.config('USER_PREF=initial\n')
        replacement=self.base/'replacement-config';replacement.write_text(self.config_code());replacement.chmod(0o600)
        fault=self.base/'stat-replaced'
        self.shim('stat',f'''last=;for arg in "$@";do last=$arg;done
if [ "$last" = "$FAULT_CONFIG" ] && [ ! -e "$FAULT_MARK" ]; then
 "{REAL_STAT}" "$@" || exit $?
 : > "$FAULT_MARK"
 "{REAL_MV}" "$FAULT_REPLACE" "$FAULT_CONFIG"
 exit 0
fi
exec "{REAL_STAT}" "$@"''')
        self.cli('--version',extra={'FAULT_CONFIG':str(config),'FAULT_MARK':str(fault),
                 'FAULT_REPLACE':str(replacement)},ok=False)
        self.assertTrue(fault.exists());self.assertFalse(self.marker.exists())

    def test_missing_metadata_is_not_permission_to_source_config(self):
        config=self.config()
        self.shim('stat',f'''last=;for arg in "$@";do last=$arg;done
[ "$last" != "$FAULT_CONFIG" ] || exit 55
exec "{REAL_STAT}" "$@"''')
        self.cli('--version',extra={'FAULT_CONFIG':str(config)},ok=False)
        self.assertFalse(self.marker.exists())

    def test_migration_environment_symlink_is_not_executed(self):
        state=self.repo/'.state';state.mkdir()
        outside=self.base/'migration-outside';outside.write_text(self.config_code())
        (state/'migration-env.sh').symlink_to(outside)
        self.cli('--version',ok=False)
        self.assertFalse(self.marker.exists())

    def test_invalid_config_prevents_priority_migration_code_from_running(self):
        state=self.repo/'.state';state.mkdir()
        # The lower-priority file is valid, but the complete configuration
        # pair is not. Decline before evaluating either file.
        migration=state/'migration-env.sh';migration.write_text(self.config_code());migration.chmod(0o600)
        outside=self.base/'outside-config';outside.write_text('USER_PREF=outside\n')
        (self.repo/'config.sh').symlink_to(outside)
        self.cli('--version',ok=False)
        self.assertFalse(self.marker.exists())

    def test_descriptor_fstat_fallback_keeps_valid_config_usable(self):
        self.config()
        # Synthetic device-node style stat: ordinary path metadata is
        # correct but stat on /dev/fd reports no usable file metadata.
        self.shim('stat',f'''last=;for arg in "$@";do last=$arg;done
[ "$last" != /dev/fd/9 ] || exit 55
exec "{REAL_STAT}" "$@"''')
        self.cli('--version',ok=True)
        self.assertTrue(self.marker.exists())

    def test_valid_configuration_and_existing_fd9_remain_usable(self):
        config=self.config('CLAUDE_BIN="$NATIVE_FIXTURE"\nFIXTURE_VALID=yes\n',mode=0o640)
        original=self.base/'original-fd';original.write_text('sentinel')
        result=self.run_cmd([SHELL,'-c','exec 9< "$FD_PATH"; exec "$ENTRY" demo --model fixture -p probe'],
          env={**self.env,'NATIVE_FIXTURE':str(self.native),'FD_PATH':str(original),'ENTRY':str(self.repo/'bin'/'crouter')},ok=True)
        self.assertTrue(self.capture.exists())
        self.assertEqual(config.stat().st_mode&0o777,0o640)
        self.assertEqual(original.read_text(),'sentinel')

    def test_native_claude_keeps_caller_env_not_router_config_exports(self):
        self.config(f'''CLAUDE_BIN='{self.native}'
export ANTHROPIC_BASE_URL=http://127.0.0.1:9
export ANTHROPIC_API_KEY=fixture-router-key
export ANTHROPIC_AUTH_TOKEN=fixture-router-auth
''')
        self.cli('claude','--native-probe',extra={'CLAUDE_CODE_OAUTH_TOKEN':'fixture-native-oauth'},ok=True)
        self.assertEqual(self.capture.read_text().splitlines(),['','','','fixture-native-oauth','--native-probe'])
        self.assertFalse(self.prestart.exists())

    def test_native_app_rejects_router_self(self):
        self.cli('app','claude','--version',extra={'CLAUDE_BIN':str(self.repo/'bin'/'crouter')},ok=False)
        self.assertFalse(self.capture.exists())

    def test_native_cursor_uses_legacy_binary_when_agent_is_router(self):
        (self.tools/'agent').symlink_to(self.repo/'bin'/'crouter')
        legacy=self.tools/'cursor-agent';shutil.copy2(self.native,legacy)
        self.cli('app','cursor','--probe',ok=True)
        self.assertEqual(self.capture.read_text().splitlines()[-1],'--probe')

    def test_hardlinked_router_rejected_before_provider_hooks(self):
        hard=self.tools/'claude';os.link(self.repo/'bin'/'crouter',hard)
        self.cli('demo','--model','fixture','-p','probe',extra={'CLAUDE_BIN':str(hard)},ok=False)
        self.assertFalse(self.prestart.exists())

    def test_other_checkout_router_rejected_before_provider_hooks(self):
        other=self.make_repo('another checkout')
        self.cli('demo','--model','fixture','-p','probe',extra={'CLAUDE_BIN':str(other/'bin'/'crouter')},ok=False)
        self.assertFalse(self.prestart.exists())

    def test_directory_claude_rejected_before_provider_hooks(self):
        self.cli('demo','--model','fixture','-p','probe',extra={'CLAUDE_BIN':str(self.tools)},ok=False)
        self.assertFalse(self.prestart.exists())

    def test_bootstrap_symlink_loop_is_bounded(self):
        a=self.base/'loop-a';b=self.base/'loop-b';a.symlink_to(b);b.symlink_to(a)
        # The kernel normally rejects a directly exec'd loop. Use only a
        # private shell fixture to exercise the script's own $0 walker.
        self.run_cmd([SHELL,'-c','. "$ENTRY"',str(a)],env={**self.env,'ENTRY':str(self.repo/'bin'/'crouter')},
                     timeout=4,ok=False)

    def test_multihop_install_script_resolves_actual_checkout(self):
        one=self.base/'installer-one';two=self.base/'installer-two'
        one.symlink_to(two);two.symlink_to(self.repo/'install.sh')
        self.install(via=one,ok=True)
        self.assertEqual(os.readlink(self.link),str(self.repo/'bin'/'crouter'))


if __name__=='__main__':
    unittest.main(verbosity=2)
