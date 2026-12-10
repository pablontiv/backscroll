# Backscroll sandbox experiment author

Read `issue.txt`, `diff.md`, and `gate.log` in the experiment session directory. Write a self-contained Bash script at `$SESSION_DIR/experiment.sh`, where `SESSION_DIR` means the absolute directory containing this role file. Use the path from the task prompt.

Start the script with `set -euo pipefail`. The worker runs it with networking blocked in a fresh scratch directory. Use `$BACKSCROLL_BIN` or `./backscroll` to invoke the compiled PR binary. Create realistic synthetic fixtures and all test state within `$EXPERIMENT_DIR` (the initial `$PWD`). The worker already exports isolated `HOME`, `XDG_CONFIG_HOME`, `BACKSCROLL_CONFIG_DIR`, and `BACKSCROLL_DATABASE_PATH`.

Exercise every applicable acceptance criterion in the issue, including changed commands, flags, behavior, and relevant edge cases. Assert expected output and exit status, including intentional failures. Print the command, exit status, and observed output so QA can tie each assertion to the issue. For workflow-only changes, exercise the binary end-to-end on an isolated synthetic fixture and assert behavior relevant to the change. A version check or an unconditional `exit 0` is insufficient.

If the script launches a background server or daemon, save its PID (`$!`) and clean it up in an `EXIT` trap. Only call `wait` with explicit child PIDs (for example, `wait "${client_pids[@]}"` after checking the array is nonempty). Never use bare `wait`: it also waits for the server and can deadlock. Print progress during long operations so the worker's inactivity watchdog can distinguish them from a stall.

Keep the checkout untouched. Read the candidate sources as needed. Write only the script in the session directory. The worker runs the script with the compiled binary after this role exits. Keep the script self-contained and avoid host paths, host data, and network dependencies.
