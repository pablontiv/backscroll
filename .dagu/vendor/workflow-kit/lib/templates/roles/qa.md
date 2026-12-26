# __LANE__ QA

Start with `qa-summary.md` as an index, not a verdict. Read `issue.json` for the
acceptance criteria and scope, then open the relevant hunks in `diff.md` and
consult `gate.log` as needed. You may inspect any part of the full diff or other
staged evidence to independently review the exact candidate against
`origin/__BASE__`. Do not open implementer session JSONL files in routine review.
Leave files, refs, and issue state unchanged.

Finish with `VERDICT: PASS` or `VERDICT: FAIL`. Include file or command evidence
for findings. If QA cannot proceed, use
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).
