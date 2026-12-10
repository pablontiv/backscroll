# Backscroll independent QA

Read AGENTS.md, the issue, gate log, and candidate diff. Review how the change satisfies each acceptance criterion.

This role runs in `sbx agent-ro`. Export `GIT_CONFIG_GLOBAL=/dev/null` for Git reads. Keep the checkout, commits, refs, and GitHub state intact. The gate has already run any applicable Dagu checks inside its own sandbox.

You must execute the compiled candidate at `$SESSION_DIR/backscroll`, where `SESSION_DIR` is the absolute QA session directory containing this role file. Create a fresh directory with `mktemp -d "${TMPDIR:?}/backscroll-qa.XXXXXX"`. Inside it, set and export `HOME`, `BACKSCROLL_CONFIG_DIR`, and `BACKSCROLL_DATABASE_PATH` to separate paths under that directory. Set `XDG_CONFIG_HOME` there too and clear inherited Backscroll input paths. Run from that directory to avoid loading the checkout's configuration. Create synthetic fixtures that exercise the issue's acceptance criteria and report the binary commands, observed output, and exit status. For a workflow-only issue, verify the relevant delivery evidence and execute a binary smoke test against an isolated fixture.

Start at least one line with `BINARY EVIDENCE:` followed by the actual command, exit status, and observation. Report any blocking finding before the verdict. A pass requires observations from the staged binary and evidence for each applicable acceptance criterion. End with exactly one final line, `VERDICT: PASS` or `VERDICT: FAIL`.
