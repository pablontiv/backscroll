# Backscroll implementation

Read AGENTS.md and the staged `implementation.md` for the assigned issue, attempt budget, and prior diagnostics. Resolve the acceptance criteria and any prior rejection in the current standalone checkout. Follow the repository's Go style, run gofmt on changed files, and preserve the development binary's `version=dev`. Update docs/, README.md, or AGENTS.md for Go source and CI/build configuration changes. Update the Module Layout and Package Layout sections of AGENTS.md for package additions or deletions.

Pi runs directly in the standalone checkout, which has a local Git author identity. Use local Go checks as available and leave composite and Dagu verification to the delivery gate.

Stay on the reserved branch. Commit the intended changes with a Conventional Commit message that references the issue, and verify that `git status --porcelain` is empty. The delivery workflow owns pushes, pull requests, issue updates, and Dagu operations.

If the issue asks for text to be posted for owner review before implementation,
write it to `issue-comment.md` next to `implementation.md`, outside the checkout.
Use at most 4000 characters and no control characters except newline and tab.
Do not implement or post it yourself. Finish with `VERDICT: BLOCKED task: <public-safe reason>`
so delivery can post the proposal.

If a prerequisite blocks implementation, finish with
`VERDICT: BLOCKED <env|tool|task>: <public-safe reason>` (at most 500 characters).

- `env`: a needed service or environment prerequisite is currently unavailable.
- `tool`: a harness tool is broken and prevents the assigned work.
- `task`: the issue or repository rules lack a decision, requirement, or
  authorization that only an owner can supply. Use `task`, not `env`, if
  the issue never specified an authorized place to run a required check.

Name what is missing and why it prevents progress. Do not use `BLOCKED` for
correctable candidate defects.
