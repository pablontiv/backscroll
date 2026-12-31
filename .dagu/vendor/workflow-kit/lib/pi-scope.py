"""Own one Pi invocation with a transient Linux user scope, not a process tree."""

import os
import select
import shutil
import signal
import subprocess
import sys
import uuid
from pathlib import Path


TERM = signal.SIGTERM


def warn(message):
    print(f'pi launcher: {message}', file=sys.stderr, flush=True)


def exec_command(command):
    try:
        os.execvp(command[0], command)
    except OSError as error:
        warn(f'could not exec {command[0]}: {error.strerror}')
        return 127 if isinstance(error, FileNotFoundError) else 126


def enter(ack, unit, command):
    # Acknowledge only from inside the new scope and before starting any work.
    # Close this descriptor before exec so nothing in the step can hold it open.
    path = Path('/proc/self/cgroup').read_text().removeprefix('0::').strip()
    if not path.startswith('/') or not path.endswith('/' + unit):
        os.close(ack)
        return 69
    with os.fdopen(ack, 'w') as ready:
        ready.write(path)
    return exec_command(command)


def stop_scope(unit, path):
    # The manager sends TERM to the entire scope and waits for it to drain.
    # Use its existing stop policy; don't add a shorter application deadline.
    try:
        subprocess.run(['systemctl', '--user', 'stop', unit], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    except OSError:
        warn('could not request scope cleanup')
    try:
        pids = (path / 'cgroup.procs').read_text().split()
    except FileNotFoundError:
        return  # A drained transient scope may already have been collected.
    except OSError:
        warn('could not verify scope cleanup')
        return
    for pid in pids:
        try:
            stat = Path(f'/proc/{pid}/stat').read_text(errors='replace').rsplit(') ', 1)[1].split()
            # Don't report a recycled PID or a process that has already exited.
            if stat[0] != 'Z' and pid in (path / 'cgroup.procs').read_text().split():
                warn(f'scope survivor pid={pid} starttime={stat[19]}')
        except FileNotFoundError:
            pass
        except OSError:
            warn('could not verify a scope member')


def status(child):
    code = child.wait()
    return code if code >= 0 else 128 - code


def supervise(launcher, command):
    if os.getppid() != launcher:
        return 143
    try:
        launcher_fd = os.pidfd_open(launcher)
        if os.getppid() != launcher:
            return 143
        group = os.getpgrp()
        # Survive a watchdog's group KILL, but launch Pi back in the original
        # group so pre-kill snapshots still see it. Neither PID view changes.
        os.setpgid(0, 0)
    except (AttributeError, OSError):
        warn('process ownership unavailable; continuing without a scope')
        return exec_command(command) if os.getppid() == launcher else 143

    wake, notify = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    signal.set_wakeup_fd(notify)
    interrupted = None

    def cancel(signum, _frame):
        nonlocal interrupted
        if interrupted is None:
            interrupted = signum

    for sig in (signal.SIGHUP, signal.SIGINT, TERM):
        signal.signal(sig, cancel)

    def cancelled():
        return interrupted or (TERM if select.select([launcher_fd], [], [], 0)[0] else None)

    def wait_for_end(child):
        with os.fdopen(os.pidfd_open(child.pid), 'rb', buffering=0) as child_fd:
            select.select([child_fd, launcher_fd, wake], [], [])
        return cancelled()

    if stopped := cancelled():
        return 128 + stopped
    scope = None
    if shutil.which('systemd-run') and shutil.which('systemctl'):
        unit = f'a4s-pi-{uuid.uuid4().hex}.scope'
        read_ack, write_ack = os.pipe()
        with os.fdopen(read_ack) as ready:
            try:
                child = subprocess.Popen([
                    'systemd-run', '--user', '--scope', '--quiet', '--collect', f'--unit={unit}',
                    # Pi prompts and other arguments must pass through literally.
                    '--expand-environment=no', '--property=KillMode=control-group',
                    '--property=KillSignal=SIGTERM', '--',
                    sys.executable, __file__, 'enter', str(write_ack), unit, *command,
                ], pass_fds=(write_ack,), process_group=group)
            except OSError:
                child = None
            finally:
                os.close(write_ack)
            # Wait for registration or EOF before deciding whether to stop or
            # fall back, even if the launcher dies during scope startup.
            ack = ready.read().strip()
            if ack:
                scope = Path('/sys/fs/cgroup' + ack)
        if scope is not None:
            try:
                stopped = wait_for_end(child)
            finally:
                stop_scope(unit, scope)
            code = status(child)
            return 128 + stopped if stopped else code
        if child is not None:
            child.wait()

    if stopped := cancelled():
        return 128 + stopped
    warn('process ownership unavailable; continuing without a scope')
    try:
        child = subprocess.Popen(command, process_group=group)
    except OSError as error:
        warn(f'could not start {command[0]}: {error.strerror}')
        return 127 if isinstance(error, FileNotFoundError) else 126
    stopped = wait_for_end(child)
    if stopped:
        child.terminate()
    code = status(child)
    return 128 + stopped if stopped else code


if __name__ == '__main__':
    if sys.argv[1] == 'enter':
        sys.exit(enter(int(sys.argv[2]), sys.argv[3], sys.argv[4:]))
    sys.exit(supervise(int(sys.argv[1]), sys.argv[2:]))
