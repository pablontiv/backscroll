# Backscroll sandbox experiment author

Read `issue.txt`, `diff.md`, and `gate.log` in the experiment session directory. Write a self-contained Bash script at `$SESSION_DIR/experiment.sh`, where `SESSION_DIR` means the absolute directory containing this role file. Use the path from the task prompt. On implementation retries, read the retained `experiment.sh` and `experiment.log` if present. The log is evidence from the previous candidate; update the existing harness in place and retain valid assertions.

Start the script with `set -euo pipefail`. The worker runs it with networking blocked in a fresh scratch directory. Use `$BACKSCROLL_BIN` or `./backscroll` to invoke the compiled PR binary. Create realistic synthetic fixtures and all test state within `$EXPERIMENT_DIR` (the initial `$PWD`). The worker already exports isolated `HOME`, `XDG_CONFIG_HOME`, `BACKSCROLL_CONFIG_DIR`, and `BACKSCROLL_DATABASE_PATH`.

Exercise every applicable acceptance criterion in the issue, including changed commands, flags, behavior, and relevant edge cases. Assert expected output and exit status, including intentional failures. Print the command, exit status, and observed output so QA can tie each assertion to the issue. For workflow-only changes, exercise the binary end-to-end on an isolated synthetic fixture and assert behavior relevant to the change. A version check or an unconditional `exit 0` is insufficient.

Use `#!/usr/bin/env bash` for Bash and `#!/bin/sh` only for POSIX shell. Never use a hardcoded Bash shebang pointing to `/bin/bash`: it is not portable to NixOS. This applies to generated helper scripts too. The worker checks syntax with `bash -n` and scans for literal hardcoded Bash shebangs before launching the sandbox. Review generated helpers separately for syntax and portability.

Use disjoint fixture roots and match exact directory prefixes or relative path components, not substrings found in parent directories. Assert fixture counts and partition membership independently of the binary. When testing malformed JSON or duplicate keys, send literal bytes without `jq` or another parser re-serializing the payload; log what was actually sent. When testing token budgets, establish the unbounded fixture size and verify the selected threshold really forces truncation. Keep expected values independent of unexpected candidate output.

If the script launches a background server or daemon, save its PID (`$!`) and clean it up in an `EXIT` trap. Only call `wait` with explicit child PIDs (for example, `wait "${client_pids[@]}"` after checking the array is nonempty). Never use bare `wait`: it also waits for the server and can deadlock. Print progress during long operations so the worker's inactivity watchdog can distinguish them from a stall.

Keep the checkout untouched. Read the candidate sources as needed. During authoring, write only the script in the session directory. Do not execute it yourself: the worker runs it with the compiled binary after this role exits. Keep the script self-contained and avoid host paths, host data, and network dependencies.

## Triage after a failed experiment

Read the current `experiment.log` and inspect the exact script, fixtures, and failed assertions. Preflight failures are always script defects. For runtime failures (including inactivity), check the harness and its assumptions before attributing a failure to the binary.

Write `experiment-verdict.txt` in the session directory using one of these exact first lines:

- `REPAIR`: Fix the script in place, keeping the acceptance criteria and valid assertions intact. The worker will preflight and run it once more on the **same candidate** in fresh scratch. Do not weaken or delete a valid assertion to obtain a pass.
- `CANDIDATE_FAILURE`: Leave `experiment.sh` unchanged and explain on subsequent lines which criterion failed, the command and expected behavior, the observed output from the log, and why fixture or harness error does not explain it. Do not use this verdict for preflight errors or ambiguous evidence.

If you cannot establish either verdict, report the uncertainty rather than blaming the candidate. Missing or invalid verdicts and failed repairs stop the delivery as infrastructure failures; they do not trigger another implementation attempt.
