"""Exercise the default hidden UTF-8 passphrase flow in an isolated real PTY."""
import os
from pathlib import Path
import pty
import select
import signal
import shutil
import subprocess
import tempfile
import time


with tempfile.TemporaryDirectory(prefix="crouter-migration-tty-") as directory:
    temporary = Path(directory).resolve()
    project = Path(os.environ["ROOT_DIR"])
    shell = shutil.which(os.environ.get("TEST_SHELL", "sh")) or "/bin/sh"

    def fixture(name: str) -> tuple[Path, dict[str, str]]:
        repo, home = temporary / name / "repo", temporary / name / "home"
        repo.mkdir(parents=True)
        home.mkdir()
        for part in ("bin", "lib"):
            shutil.copytree(project / part, repo / part)
        (repo / "providers").mkdir()
        (repo / "providers/demo.sh").write_text(
            "BASE_URL='https://offline.invalid'\nMODEL='demo'\nAUTH_MODE='none'\n"
        )
        environment = dict(os.environ, HOME=str(home), XDG_STATE_HOME=str(home / "state"))
        environment.pop("STATE_DIR", None)
        return repo, environment

    source, source_env = fixture("source")
    target, target_env = fixture("target")
    archive = temporary / "unicode.crm"
    password = "中文迁移🔑口令验证abcdefghijklmnopqrstuvwxyz"
    pid, master = pty.fork()
    if pid == 0:
        os.execve(shell, [shell, str(source / "bin/crouter"), "migrate", "export", str(archive)], source_env)
    output, sent = b"", 0
    reaped = False
    try:
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            if select.select([master], [], [], 0.2)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                output += chunk
                if sent == 0 and b"Migration passphrase:" in output:
                    os.write(master, password.encode() + b"\n")
                    sent = 1
                if sent == 1 and b"Repeat passphrase:" in output:
                    os.write(master, password.encode() + b"\n")
                    sent = 2
            child, status = os.waitpid(pid, os.WNOHANG)
            if child:
                reaped = True
                assert status == 0, "interactive export failed"
                break
        assert archive.exists() and sent == 2, "interactive passphrase flow stalled"
        assert password.encode() not in output, "terminal echoed the passphrase"
        result = subprocess.run(
            [shell, str(target / "bin/crouter"), "migrate", "import", str(archive), "--yes", "--password-stdin"],
            env=target_env, input=password + "\n", capture_output=True, text=True, timeout=20,
        )
        assert result.returncode == 0, "interactive UTF-8 password differed from stdin password"
        print("ok    hidden PTY Chinese/emoji passphrase exports twice and imports through stdin")
    finally:
        if not reaped:
            child, _ = os.waitpid(pid, os.WNOHANG)
            if not child:
                os.kill(pid, 15)
                os.waitpid(pid, 0)
        os.close(master)

    # A real confirmation happens after snapshotting conflicting files. An
    # independent edit during that prompt must not be overwritten, and a
    # cancellation (including HUP delivered only to the Node parent) must
    # release the checkout lock without publishing a backup or new data.
    def confirmation(action: str) -> None:
        provider = target / "providers/demo.sh"
        provider.write_text("# prior provider for confirmation\n")
        state = target / ".state"
        backups = state / "migration-backups"
        before_backups = set(backups.iterdir())
        child_pid, tty = pty.fork()
        if child_pid == 0:
            os.execve(shell, [shell, str(target / "bin/crouter"), "migrate", "import", str(archive), "--portable"], target_env)
        seen, phase, done = b"", 0, False
        exit_status = None
        try:
            deadline = time.monotonic() + 25
            while time.monotonic() < deadline:
                if select.select([tty], [], [], 0.2)[0]:
                    try:
                        seen += os.read(tty, 65536)
                    except OSError:
                        pass
                if phase == 0 and b"Migration passphrase:" in seen:
                    os.write(tty, password.encode() + b"\n")
                    phase = 1
                if phase == 1 and b"conflicting files/keys" in seen:
                    phase = 2
                    if action == "edit":
                        provider.write_text("# independently edited during confirmation\n")
                        os.write(tty, b"y\n")
                    elif action == "hup":
                        os.kill(child_pid, signal.SIGHUP)
                        # A second signal can arrive while the prompt process
                        # exits, but before the writer lock is retired.
                        os.kill(child_pid, signal.SIGHUP)
                    elif action == "interrupt":
                        os.write(tty, b"\x03")
                        os.kill(child_pid, signal.SIGINT)
                    else:
                        os.write(tty, b"n\n")
                child_id, status = os.waitpid(child_pid, os.WNOHANG)
                if child_id:
                    done, exit_status = True, os.waitstatus_to_exitcode(status)
                    break
            assert done and phase == 2, "migration confirmation stalled"
            assert exit_status != 0, "cancelled or stale migration succeeded"
            expected = "# independently edited during confirmation\n" if action == "edit" else "# prior provider for confirmation\n"
            assert provider.read_text() == expected, "migration changed the prior provider after cancellation or stale confirmation"
            assert set(backups.iterdir()) == before_backups, "cancelled or stale migration published a backup"
            assert not (state / ".credential-write.lock").exists(), "migration retained a lock before any authorized mutation"
            assert password.encode() not in seen, "terminal echoed confirmation passphrase"
            print("ok    migration PTY confirmation " + action + " leaves files and locks unchanged")
        finally:
            if not done:
                child_id, _ = os.waitpid(child_pid, os.WNOHANG)
                if not child_id:
                    os.kill(child_pid, signal.SIGTERM)
                    os.waitpid(child_pid, 0)
            os.close(tty)

    for confirmation_action in ("decline", "edit", "interrupt", "hup"):
        if os.environ.get("MIGRATION_CONFIRMATION_CASE", confirmation_action) == confirmation_action:
            confirmation(confirmation_action)
