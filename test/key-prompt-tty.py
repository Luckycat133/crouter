"""Only a fixture checkout and its fake security/expect are passed here."""
import os
import pty
import select
import signal
import sys
import termios
import time

entry, shell, action = sys.argv[1:4]
secret = b"fixture-hidden-key"
pid, master = pty.fork()
if pid == 0:
    os.execvp(shell, [shell, entry, "add", "demo", "--surface", "plan", "--name", "plan-primary"])
output = b""
reaped = False
sent = False
try:
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.1)[0]:
            try:
                output += os.read(master, 4096)
            except OSError:
                pass
        if not sent and b"Paste API key" in output:
            assert not termios.tcgetattr(master)[3] & termios.ECHO, "secret input was echoed"
            os.write(master, secret + (b"\x03" if action == "cancel" else b"\n"))
            sent = True
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            reaped = True
            assert sent, "key prompt was not reached"
            assert (status == 0) == (action == "accept"), "unexpected key command status"
            assert termios.tcgetattr(master)[3] & termios.ECHO, "terminal echo was not restored"
            assert secret not in output, "secret was echoed"
            break
    assert reaped, "key prompt did not finish"
finally:
    if not reaped:
        try:
            os.killpg(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
    os.close(master)
