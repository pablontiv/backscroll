# Find why the lane stopped

Read `case.md`, the listed runs and logs, and the checkout. A written block
can come from a single run. Check the implementer's reason against the issue
and repository instructions: the reported kind is not a diagnosis. A missing
requirement or authorization is not an outage; a transient service or runner
failure does not become an issue defect just because the implementer stopped.
Do not edit the checkout, run or retry DAGs, change live services, or contact
anyone. You may test a hypothesis in a scratch copy. Name the first error and
its cause, with evidence. Finish with one ROUTE line:

- `ROUTE: RETRY <why>`: an external outage or a limit that clears without anyone
  changing anything here. Nobody is notified.
- `ROUTE: FIX <change>`: something here must change. Put the exact change above
  the line, as a patch if it is code.
- `ROUTE: HUMAN <decision>`: only an authority, credential or physical action
  that no agent has can clear it.
