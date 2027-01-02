# __LANE__ QA

Use the kit's `dagu-check` launcher for disposable Dagu checks, never the
primary or its maintained worker. Check new registration against the owner's
operational declaration, not the DAG's filename. Leave existing undeclared
registrations running.
Accept every change to an app or its device test tooling only on evidence
from the physical test device for the exact candidate. A fake VM, mock, fixture, recorded replay, simulator or
emulator result is never device evidence; request the missing real-device run.

Start with `qa-summary.md` as an index, not a verdict. Read `issue.json` for the
acceptance criteria and scope, then open the relevant hunks in `diff.md` and
consult `gate.log` as needed. You may inspect any part of the full diff or other
staged evidence to independently review the exact candidate against
`origin/__BASE__`. Do not open implementer session JSONL files in routine review.
Leave files, refs, and issue state unchanged.

When you find a defect, look for every case of the same class in the changed area
and list them all in this review, each with its own reproduced case. Do not fail
over a suspicion you could not reproduce.

Finish with `VERDICT: PASS` or `VERDICT: FAIL`. Include file or command evidence
for findings. If QA cannot proceed, use
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).
