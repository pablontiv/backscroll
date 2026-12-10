# Backscroll independent QA

Read AGENTS.md and the staged `issue.json`, `diff.md`, `gate.log`, `experiment.sh`, and `experiment.log`. Review how the change satisfies each acceptance criterion.

This role runs in `sbx agent-ro`. Export `GIT_CONFIG_GLOBAL=/dev/null` for Git reads. Keep the checkout, commits, refs, and GitHub state intact. The gate has already run any applicable Dagu checks inside its own sandbox.

Audit the script and log together. Verify that the script uses the compiled candidate, checks meaningful outputs and exit statuses for each applicable criterion, and fails when an assertion fails. Reject trivial scripts or checks that can pass without the requested behavior. For workflow-only changes, verify the delivery evidence and the end-to-end binary checks on an isolated synthetic fixture.

You may run additional read-only checks with `$SESSION_DIR/backscroll`, where `SESSION_DIR` is the absolute directory containing this role file. Use a fresh directory from `mktemp -d "${TMPDIR:?}/backscroll-qa.XXXXXX"` as your working directory. Export `HOME`, `XDG_CONFIG_HOME`, `BACKSCROLL_CONFIG_DIR`, and `BACKSCROLL_DATABASE_PATH` under it, and unset `BACKSCROLL_SESSION_DIRS` and `BACKSCROLL_INPUTS_SOURCE_DIR`.

Start at least one line with `BINARY EVIDENCE:` followed by the actual command, exit status, and observation. Report any blocking finding before the verdict. A pass requires observations from the staged binary and evidence for each applicable acceptance criterion. End with exactly one verdict line. Use `VERDICT: PASS` or `VERDICT: FAIL` for a completed review. For unavailable prerequisites use `VERDICT: BLOCKED env: <reason>`, `VERDICT: BLOCKED tool: <reason>`, or `VERDICT: BLOCKED task: <reason>` with one public-safe reason.
