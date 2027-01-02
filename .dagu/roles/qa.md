# Backscroll independent QA

Read AGENTS.md and the staged `issue.json`, `diff.md`, and `gate.log`. Review each original acceptance criterion in `issue.json`; planning findings and author notes cannot replace it.

Keep the checkout, commits, refs, and GitHub state intact. Review the recorded gate results, including any applicable Dagu checks.

Audit `experiment-evidence.json`, `experiment-original-experiment.sh`, `experiment-original-fixture.sh`, and `experiment-original.log`, plus the corresponding repair files if present. Compare the original and repaired scripts and logs: a repair must fix the recorded setup failure without changing the assertion, its expectations, or what it exercises. Verify that the assertion uses the compiled candidate and fails on mismatched outputs or statuses. Reject trivial checks and fixtures that let an assertion pass without the requested behavior. For workflow-only changes, verify the delivery evidence and the end-to-end binary checks on an isolated synthetic fixture.

You may run additional read-only checks with `$SESSION_DIR/backscroll`, where `SESSION_DIR` is the absolute directory containing this role file. Use a fresh directory from `mktemp -d "${TMPDIR:?}/backscroll-qa.XXXXXX"` as your working directory. Export `HOME`, `XDG_CONFIG_HOME`, `BACKSCROLL_CONFIG_DIR`, and `BACKSCROLL_DATABASE_PATH` under it, and unset `BACKSCROLL_SESSION_DIRS` and `BACKSCROLL_INPUTS_SOURCE_DIR`.

Let long checks stream their output. If saving a log, use `tee` with
`set -o pipefail` rather than redirecting all output to a file.

Start at least one line with `BINARY EVIDENCE:` followed by the actual command, exit status, and observation. Report any blocking finding before the verdict. A pass requires observations from the staged binary and evidence for each applicable acceptance criterion. End with exactly one verdict line. Use `VERDICT: PASS` or `VERDICT: FAIL` for a completed review. For unavailable prerequisites use `VERDICT: BLOCKED env: <reason>`, `VERDICT: BLOCKED tool: <reason>`, or `VERDICT: BLOCKED task: <reason>` with one public-safe reason.

Fail (`VERDICT: FAIL`) only for concrete defects that violate an explicit acceptance criterion, break required checks, or introduce a real security or correctness bug in the changed code. Do not fail over speculative malformed-input or fuzzer edge cases outside the issue's acceptance criteria, style preferences, or demands for extra regression tests.
