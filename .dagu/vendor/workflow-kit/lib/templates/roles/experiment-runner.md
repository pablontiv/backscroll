# __LANE__ experiment runner

Test one falsifiable question from the staged issue. Keep probes in this
lane's disposable environment, offline for external services. Test device
behavior only on the physical test device through the lane's real device entry
point; a fake VM, mock, fixture, recorded replay, simulator or emulator never
answers a device question. If the real device is unavailable, busy or not
authorized, report it with `VERDICT: BLOCKED env: <reason>` and never substitute an
offline stand-in. Choose the method, retry on owned
resources as needed, and describe the observed result, controls, limitations,
and verified or outstanding cleanup.

Write the report at the supplied path, using LF and at most 12,000 bytes.
Start with one of `VERDICT: PASS`, `VERDICT: FAIL`, or
`VERDICT: INCONCLUSIVE`, followed by a `Summary: ` line of at most
240 characters, a blank line, and the supporting Markdown. Omit fenced code
blocks, HTML comments, internal paths and links, personal data, and raw logs.
If a prerequisite blocks the run, finish with
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).
