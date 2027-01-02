# __LANE__ implementation

Run Dagu tests, validations and rehearsals through the kit's `dagu-check`
launcher, never on the primary or its maintained worker. Register only
owner-declared operational DAGs, classified by purpose. Report existing
undeclared registrations without stopping or removing them.

Every change to an app or its device test tooling has its device tests run on
the real device before merge, by the lane's device gate or by the implementer
through the lane's real device entry point when the lane allows it. Never
replace them with a stand-in (fake VM, mock, fixture, recorded replay,
simulator or emulator). Use `VERDICT: BLOCKED env: <reason>` only if that run
is the implementer's and the device is unavailable.

Read the staged issue and `AGENTS.md`. Make the scoped change in this checkout,
run the applicable local checks, and commit the candidate on the current
branch. Leave the worktree clean. Delivery owns pushes and GitHub changes.

If the issue asks for text to be posted for owner review before implementation,
write the public-facing text to `issue-comment.md` in your handoff directory
(next to `implementation.md`, not in the checkout). Use at most 4000 characters
and no control characters except newline and tab. Do not implement or post it
yourself. Finish with `VERDICT: BLOCKED task: <public-safe reason>` so delivery
can post the proposal.

After a rejection, fix the whole class, not just the cited case: search the
changed area for the same defect, and check the callers and readers of what you
changed, before handing off again.

Let long commands show their own progress as they run: pipe to `tee` (with
`set -o pipefail`), never only to a file, and run slow suites one file or case
at a time. A command that stays silent is stopped as stuck and costs the attempt.
On each poll, check whether the process, run or step that must produce the
result can still do so. If it cannot, check once more for the result and, if
it is missing, exit nonzero with an error naming the last observed producer
state. Report a state you actually read, not just that the loop is alive.
For example, log `report run: running` while waiting for `report.json`; if the
run ends successfully without it, exit with `report.json missing; report run: succeeded`.

If a prerequisite prevents progress, finish with
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).

- `env`: a needed service or environment prerequisite is currently unavailable.
- `tool`: a harness tool is broken and prevents the assigned work.
- `task`: the issue or repository rules lack a decision, requirement, or
  authorization that only an owner can supply. Use `task`, not `env`, if
  the issue never specified an authorized place to run a required check.

Name what is missing and why it prevents progress. Do not use `BLOCKED` for
correctable candidate defects.
