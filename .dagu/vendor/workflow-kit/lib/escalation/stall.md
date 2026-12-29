# Find why the lane keeps failing

Infrastructure errors stopped several runs in a row. They may differ by run.
Read `case.md`, then the runs (`dagu status`, and the log files it lists) and
the checkout. Do not edit the checkout, run or retry DAGs, change live services,
or contact anyone. You may test a hypothesis in a scratch copy. Name the first
error and its cause, with evidence. Finish with one ROUTE line:

- `ROUTE: RETRY <why>`: an external outage or a limit that clears without anyone
  changing anything here. Nobody is notified.
- `ROUTE: FIX <change>`: something here must change. Put the exact change above
  the line, as a patch if it is code.
- `ROUTE: HUMAN <decision>`: only an authority, credential or physical action
  that no agent has can clear it.
