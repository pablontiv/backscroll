"""Own the children of one dagu-check command, including orphaned descendants."""

import ctypes
import os
import signal
import subprocess
import sys
from pathlib import Path


CHILDREN = Path('/proc/thread-self/children')
PR_SET_CHILD_SUBREAPER = 36


def become_subreaper():
    # Unlike a process group, adoption also covers a child that called setsid
    # or entered a nested PID namespace. Other checks have their own parent.
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    zero = ctypes.c_ulong(0)
    if prctl(PR_SET_CHILD_SUBREAPER, ctypes.c_ulong(1), zero, zero, zero) != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno))
    CHILDREN.read_text()  # Verify procfs support before starting the command.


def stop_children():
    stopped = []
    while True:
        try:
            reaped, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            break  # No children remain, live or dead.
        if reaped:
            continue
        victims = []
        for entry in CHILDREN.read_text().split():
            pid = int(entry)
            if os.waitpid(pid, os.WNOHANG)[0]:
                continue  # Already exited on its own.
            name = Path(f'/proc/{pid}/comm').read_text(errors='replace').removesuffix('\n')
            # The PID cannot be reused until we reap it. Kill without a grace
            # timer; a leftover may ignore TERM or fork again in its handler.
            os.kill(pid, signal.SIGKILL)
            victims.append(pid)
            stopped.append((pid, name))
        for pid in victims:
            os.waitpid(pid, 0)
        # Exiting parents may have handed us another generation. An empty
        # procfs read alone isn't proof that there are no children to reap.
    for pid, name in stopped:
        print(f'workflow-kit dagu-check: stopped pid={pid} program={name!r}', file=sys.stderr)


def main(command):
    try:
        become_subreaper()
        child = subprocess.Popen(command)
    except OSError as error:
        print(f'workflow-kit dagu-check: {error}', file=sys.stderr)
        return 69
    try:
        code = child.wait()
    finally:
        stop_children()
    return code if code >= 0 else 128 - code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
