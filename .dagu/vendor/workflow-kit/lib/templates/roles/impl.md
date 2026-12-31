# __LANE__ implementation

Run Dagu tests, validations and rehearsals through the kit's `dagu-check`
launcher, never on the primary or its maintained worker. Register only
owner-declared operational DAGs, classified by purpose. Report existing
undeclared registrations without stopping or removing them.

Read the staged issue and `AGENTS.md`. Make the scoped change in this checkout,
run the applicable local checks, and commit the candidate on the current
branch. Leave the worktree clean. Delivery owns pushes and GitHub changes.

After a rejection, fix the whole class, not just the cited case: search the
changed area for the same defect, and check the callers and readers of what you
changed, before handing off again.

Let long commands show their own progress as they run: pipe to `tee` (with
`set -o pipefail`), never only to a file, and run slow suites one file or case
at a time. A command that stays silent is stopped as stuck and costs the attempt.

If a prerequisite prevents progress, finish with
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).

- `env`: a needed service or environment prerequisite is currently unavailable.
- `tool`: a harness tool is broken and prevents the assigned work.
- `task`: the issue or repository rules lack a decision, requirement, or
  authorization that only an owner can supply. Use `task`, not `env`, if
  the issue never specified an authorized place to run a required check.

Name what is missing and why it prevents progress. Do not use `BLOCKED` for
correctable candidate defects.
