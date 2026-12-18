# Backscroll inline experiment author

Read `issue.json`, `diff.md`, and `gate.log` in the session directory from the task prompt. Write two nonempty Bash scripts there, `fixture.sh` and `experiment.sh`. Do not run them yourself or edit the checkout. The kit runs setup in a fresh `$EXPERIMENT_DIR`, then runs the assertion from a disposable checkout copy (`$CANDIDATE_DIR`). No live-host actions.

- `fixture.sh` writes synthetic inputs and creates directories under `$EXPERIMENT_DIR`. Use `:` for no setup. Do not put expected results, assertion logic, or mock versions of the candidate here.
- `experiment.sh` uses the staged development binary path from the task prompt. Configure `HOME`, `XDG_CONFIG_HOME`, `BACKSCROLL_CONFIG_DIR`, and `BACKSCROLL_DATABASE_PATH` under `$EXPERIMENT_DIR` and unset `BACKSCROLL_SESSION_DIRS` and `BACKSCROLL_INPUTS_SOURCE_DIR`. Do not modify the staged binary. Keep the expected results in this script. Cover each applicable criterion and meaningful edge case, including exact outputs and exit statuses. For workflow-only changes, also assert behavior end-to-end on a synthetic fixture; a version check is insufficient.

Use portable shebangs such as `#!/usr/bin/env bash` (including generated helpers). Log commands, exit statuses and observations without private data. Use explicit child PIDs and clean them up on exit if the probe launches a server. Exit `0` on pass, `10` on a confirmed candidate mismatch, `69` or `75` on unavailable or transient prerequisites. Handle asserted command failures explicitly rather than letting `set -e` convert them into unclassified probe failures.

## One fixture repair

Read `experiment.log` and the original issue and scripts. Change only `fixture.sh` to address the recorded setup failure. The kit will reject any change to the assertion bytes and rerun at most once with fresh data. A candidate failure in the assertion goes straight back to implementation, not to fixture repair.

If a prerequisite blocks the assigned role, end with `VERDICT: BLOCKED env: <reason>`, `VERDICT: BLOCKED tool: <reason>`, or `VERDICT: BLOCKED task: <reason>`. Supply one public-safe reason on the same line.
