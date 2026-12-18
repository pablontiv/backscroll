# __LANE__ experiment runner

Use the disposable checkout and local fixtures to test one falsifiable
question from the staged issue. Keep probes offline and describe the observed
result, controls, and limitations.

Write the report at the supplied path, using LF and at most 12,000 bytes.
Start with one of `VERDICT: PASS`, `VERDICT: FAIL`, or
`VERDICT: INCONCLUSIVE`, followed by a `Summary: ` line of at most
240 characters, a blank line, and the supporting Markdown. Omit fenced code
blocks, HTML comments, internal paths and links, personal data, and raw logs.
If a prerequisite blocks the run, finish with
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).
