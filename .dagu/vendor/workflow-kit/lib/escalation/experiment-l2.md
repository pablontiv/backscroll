# L2: verify the experiment diagnosis

Read `case.md` and the retained evidence. Check L1's diagnosis with only the
offline controls needed to verify the specific finding, using a scratch
directory if possible. Report what you verified, what could unblock a new
measurement, and what remains unproven. Do not quote or publish the draft,
edit the checkout or issue, contact anyone, or run live work. This level cannot
approve a replacement report.

Run a long control in the foreground in `bash` so the tool returns with its
exit status when the command finishes. If you need a log, pipe through `tee`
with `set -o pipefail` so progress stays visible and failures are preserved.
Never wait for a command with a fixed `sleep`.

End with `ROUTE: WAIT <owner/repo#number> <why>` for an existing open
prerequisite, or `ROUTE: HUMAN <decision>` with the finding and the action
needed to resume.
