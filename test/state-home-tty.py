"""PTY regression against only the temporary crouter fixture."""
import os
from pathlib import Path
import pty
import select
import signal
import subprocess
import sys
import time

entry, shell, state_arg, action = sys.argv[1:5]
state = Path(state_arg)
args = [shell, entry, 'demo', '--browse'] if action == 'browse' else [shell, entry]
pid, master = pty.fork()
if pid == 0:
    os.execvp(shell, args)
output = b''
reaped = False
stage = 0
try:
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.15)[0]:
            try:
                output += os.read(master, 65536)
            except OSError:
                pass
        if action == 'browse':
            if stage == 0 and b'Model Picker' in output:
                result = subprocess.run([shell, entry, 'demo', '--model', 'standard', '--apply-only'], env=os.environ, capture_output=True, timeout=8)
                assert result.returncode == 0, 'concurrent explicit model save failed'
                os.write(master, b'other')
                stage = 1
            if stage == 1 and b'Filter: other' in output:
                os.write(master, b'\r')
                stage = 2
        else:
            prompt = '请选择：'.encode()
            if stage == 0 and prompt in output:
                if action == 'stale-paid':
                    # Emulate the real persistence of a second open home.
                    pending = state / 'ui.fixture.new'
                    pending.write_text('{"schema_version":1,"paidFallback":false}')
                    os.replace(pending, state / 'ui.json')
                output = b''
                os.write(master, b'\r')
                stage = 1
            elif stage == 1 and prompt in output:
                os.write(master, b'q\r')
                stage = 2
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            reaped = True
            assert status == 0 and stage == 2, 'fixture interactive command failed'
            break
    assert reaped, 'fixture home or picker did not exit'
finally:
    if not reaped:
        try:
            os.killpg(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
    os.close(master)
