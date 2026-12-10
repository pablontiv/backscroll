"""Run inside agent-exp; stdout is the live combined experiment log."""

import os
import select
import signal
import subprocess
import sys
import time


def relay(child, idle_seconds):
    deadline = time.monotonic() + idle_seconds
    while True:
        ready, _, _ = select.select(
            [child.stdout], [], [], max(0, deadline - time.monotonic())
        )
        if not ready:
            raise subprocess.TimeoutExpired(child.args, idle_seconds)
        chunk = os.read(child.stdout.fileno(), 65536)
        if not chunk:
            # Closing stdout/stderr does not necessarily mean the script exited.
            return child.wait(timeout=max(0, deadline - time.monotonic()))
        deadline = time.monotonic() + idle_seconds
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()


def run(idle_seconds):
    with subprocess.Popen(
        ["bash", "./experiment.sh"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    ) as child:
        try:
            status = relay(child, idle_seconds)
        except subprocess.TimeoutExpired:
            print(f"\nExperiment inactivity: no output for {idle_seconds}s; terminated.")
            return 10
        finally:
            if child.returncode is None:
                # Kill the script and its background jobs, not the sandbox
                # wrapper (which still has to clean up and report the result).
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()

    if status != 0:
        print(f"\nExperiment script exited {status if status > 0 else 128 - status}.")
        return 10
    return 0


if __name__ == "__main__":
    sys.exit(run(int(sys.argv[1])))
