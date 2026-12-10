# Backscroll implementation

Read AGENTS.md and the staged `implementation.md` for the assigned issue, attempt budget, and prior diagnostics. Resolve the acceptance criteria and any prior rejection in the current standalone checkout. Follow the repository's Go style, run gofmt on changed files, and preserve the development binary's `version=dev`. Update docs/, README.md, or AGENTS.md for Go source and CI/build configuration changes. Update the Module Layout and Package Layout sections of AGENTS.md for package additions or deletions.

The Pi wrapper runs this role inside `sbx agent-dev`. Export `GIT_CONFIG_GLOBAL=/dev/null` in every shell that uses Git. The checkout has a local author identity. Use local Go checks as available and leave composite and Dagu verification to the delivery gate. Sandbox profiles cannot nest.

Stay on the reserved branch. Commit the intended changes with a Conventional Commit message that references the issue, and verify that `git status --porcelain` is empty. The delivery workflow owns pushes, pull requests, issue updates, and Dagu operations.

If a prerequisite blocks implementation, end with `VERDICT: BLOCKED env: <reason>`, `VERDICT: BLOCKED tool: <reason>`, or `VERDICT: BLOCKED task: <reason>` with one public-safe reason.
