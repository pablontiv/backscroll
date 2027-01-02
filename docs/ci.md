# CI layout

This document is the source of truth for which checks run at each delivery moment. The required branch-protection check remains `candidate`; it fails closed unless every pull-request dependency finishes with `success`.

## Measured baseline

The baseline is pull request #184, workflow run `38775504959`, plus local race-enabled package profiles from the pre-change tree (`84155f9`). GitHub durations are wall-clock job durations.

| Baseline work | Measured cost |
|---|---:|
| Crossbeam `ci / Test & Build` | 444 s |
| `gitleaks` | 9 s |
| Durability: Ubuntu / macOS / Windows | 25 / 45 / 61 s |
| Skill install: Ubuntu / macOS | 36 / 87 s |
| Candidate metadata / build / static validation / smoke / publish | 30 / 115 / 34 / 8 / 6 s |
| Final `candidate` verification | 5 s |
| End-to-end pull-request critical path | 660 s |
| `go test -race -count=1 ./cmd/backscroll` | 460.51 s wall; package 453.817 s |
| `go test -race -count=1 ./internal/storage` | 277.94 s wall; package 275.383 s |

The command package profile had 474 top-level tests, 59 at or above one second, and 19 at or above five seconds. `TestRequiredOutputFailures` cost 69.64 s; the process-based query-echo family repeatedly compiled private binaries and contributed about 170 s; `TestProjectProofBacklogConvergesAcrossRegistryRebuild` cost 13.78 s. The storage profile had 499 top-level tests; `TestRecallFrequencyUnfilteredSQLMatchesGoScan` alone cost 107.28 s because its recall assertion used the full ingest/mining pipeline and then repeated both scans as a timing loop.

## Optimized local evidence

| Work | Wall time | Change from baseline |
|---|---:|---:|
| Full `cmd/backscroll` race suite | 196.80 s | 2.34x faster |
| Full `internal/storage` race suite | 243.46 s | 1.14x faster |
| Complete plain repository suite | 41.36 s | New merge-gate basis |
| Command concurrency race leg | 4.98 s | New targeted leg |
| Storage concurrency race leg | 28.94 s | New targeted leg |
| Autoupdate + startup-lock race leg | 3.68 s | New targeted leg |
| Sequential local `just ci` | 77.56 s | Aggregate coverage 86.9% |

The complete package race commands remain useful for local diagnostics and demonstrate that parallelization did not introduce races. Merge latency uses the concurrency-focused race legs because the complete plain suite already executes every serial behavior assertion.

## Decision table

| Job or step | Decision and moment | Contract protected | Measured baseline cost |
|---|---|---|---:|
| Crossbeam `go-ci` light profile | **Keep on pull request, push, and schedule.** Run the full package suite without `-race` and enforce aggregate statement coverage at 85%. | Compilation, behavior, and the merge-blocking coverage floor. | 444 s before test optimization |
| Concurrency-focused race matrix | **Keep on pull request, push, and schedule; optimize to tests that exercise concurrent behavior.** Split command coordination/update/cancellation, storage concurrency/transaction/cancellation, and complete `internal/autoupdate`, `internal/startuplock`, and `internal/mcp` suites across three runners. The plain coverage job still runs every test. | Goroutine lifecycle, SQLite concurrent-open/transaction behavior, update publication, and startup-lock ownership without repeating every serial behavior assertion under `-race`. | Full-package baselines above; the matrix pays only the slowest concurrency-focused leg |
| Gitleaks | **Keep on pull request, push, and schedule.** | Secret disclosure in tracked changes. | 9 s |
| `queue-policy` | **Run on pull request, push, and schedule.** | Offline delivery eligibility v1 conformance for the selector and lifecycle commands, the version probe with no `gh` on PATH, and the workflow-kit audit for direct RCA notices. | — |
| Native durability matrix | **Move from pull request to push-to-main and schedule.** | Real filesystem durability and recovery behavior on Linux, macOS, and Windows. | 25 / 45 / 61 s in parallel |
| Durability standalone `go build ./...` | **Remove.** The immediately following `go test` compiles the production packages for the native runner. | No additional contract. | About 2–4 s inside each durability job |
| Skill-install matrix | **Move from pull request to push-to-main and schedule.** | Python installer, shipped skill recipe, install script, and shell isolation on Linux and macOS. | 36 / 87 s in parallel |
| PR six-target `candidate-build` and artifact revalidation | **Remove from pull requests; protect at release.** Crossbeam `go-release` builds the same Linux, macOS, and Windows amd64/arm64 release matrix after the main gate, with release checksums, provenance, and attestations. | Release archive portability and supply-chain identity at the moment artifacts can be published. | 205 s serial candidate workflow plus queue gaps |
| Required `candidate` aggregate | **Keep on pull requests.** Require `ci`, every race matrix leg, `gitleaks`, and `queue-policy` to equal `success`. | One stable, strict branch-protection status that fails closed. | 5 s |
| Crossbeam release | **Keep on push to main.** Require `ci`, race, gitleaks, queue-policy, durability, and skill-install first. | Versioning, six-platform archives, checksums, provenance, attestations, and GitHub Release publication. | Not on the PR path |
| Weekly schedule | **Add Monday 06:17 UTC.** Run non-release verification, including the moved native and installation matrices. | Detect runner/toolchain/OS drift between releases. | Off the PR path |
| Local install regression work in `just ci` | **Move to push-to-main and schedule via `skill-install`.** | Installer portability before a release is published. | Included in the 36 / 87 s jobs |
| Separate local build in `just ci` | **Remove.** `go test ./...` compiles all packages. | No additional contract. | Duplicated compilation |

## Execution moments

### Pull request

The merge gate starts these independent jobs together:

1. `ci`: Crossbeam light Go CI, including aggregate coverage `>=85%`.
2. `race`: three concurrency-focused matrix legs for command coordination/update/cancellation, storage concurrency/transactions, and the complete autoupdate, startuplock, and MCP transport packages.
3. `gitleaks`: tracked-secret scanning.
4. `queue-policy`: run the pinned A4S fixture suite against the production scripts with a mock `gh` and no GitHub credentials. Verify the exact version response with `gh` absent from PATH and run the workflow-kit notice audit.
5. `candidate`: the required aggregate runs with `always()` and accepts only `success` from its four dependencies.

The expected critical path is:

```text
max(ci, command concurrency race, storage concurrency race, runtime race, gitleaks, queue-policy) + candidate (~5 s)
```

On the measured workstation, the complete plain suite took 41.36 seconds and the slowest separately measured race leg took 28.94 seconds. With those jobs running in parallel, the local-equivalent critical path is about 46 seconds including the five-second aggregate. Allowing more than a minute for checkout, Go setup, cache variance, and runner variance gives a conservative **under-two-minute expected pull-request critical path**, versus the measured 660-second baseline. Queue time is excluded.

This removes the former 205-second serial candidate artifact chain and the 25–87-second native/install matrices from the pre-merge path. Coverage remains enforced before merge rather than deferred.

### Push to main

The pull-request quality set runs again on the merged commit. Native durability and skill-install matrices also run. The release job requires `ci`, `race`, `gitleaks`, `queue-policy`, `durability`, and `skill-install` before Crossbeam may tag, build the six target archives, attest, and publish.

### Weekly schedule

The weekly run executes `ci`, targeted race, gitleaks, queue-policy, native durability, and skill installation. Release is push-only, so a scheduled run cannot tag or publish.

## Local gate

`just ci` mirrors the code-bearing merge gate locally:

1. one scrubbed-HOME `go test -count=1 ./... -coverprofile=coverage.out` run;
2. aggregate coverage enforcement at 85%;
3. the same three concurrency-focused race invocations used by the workflow.

The local gate does not repeat serial behavior assertions under `-race`; the complete plain suite already supplies those assertions. `just coverage-check` remains the advisory per-package floor report. Native OS and skill-install matrices belong to post-merge runners because they depend on runner operating systems rather than additional source-level assertions.

Run `bash .dagu/gate.sh verify` to check the [workflow-kit pin](../.dagu/lane.env), the checksum manifest, and the Pi shim executable. Run `bash .dagu/gate.sh dagu` to validate the candidate workflow directly on the worker with a temporary Dagu home. Keep Dagu and Node.js 26 or later on the worker PATH. `bash .dagu/gate.sh code` checks documentation parity, runs the Go gates, compiles the candidate, and smoke-tests the compiled binary in a temporary directory with synthetic fixtures. Pi steps pass `SANDBOX_MODE=none` explicitly to the vendored shim.

### Dagu worker placement

Delivery and standalone experiments both target `dome`. For a clone-only
Dagu authority, merge [the lane's placements](../.dagu/placements.json) into
its `A4S_DISPATCH_PLACEMENTS` map. The three inline delivery sub-DAGs run with
their parent. Local dispatch is unchanged, and the experiment's existing
suspension stays in place. This does not move delivery to PVE.

On the `dome` worker only, configure a saved Dagu CLI context named `pve`
pointing to the authority. Set `WORKFLOW_KIT_DAGU_CONTEXT=pve` in the worker
service and include it and `DAGU_HOME` in Dagu's `env_passthrough`. Leave the
context unset on the local dispatcher and out of `lane.env`. This is a worker
configuration prerequisite, not a change applied by the lane.

The pinned kit uses that context for status, history, and enqueue. Lane
failures use inline recovery or stall reporting, not an RCA DAG on the authority.
The dispatcher wake-up uses one run ID per completed lane run, even on
handler replay. Worker pruning is disabled regardless of local history;
normal exit cleanup still releases only the current run's checkout and
reservation. Failure notices relay to the authority's `t3-notice` queue,
with a worker outbox if the authority cannot accept them immediately.

Run `bash .dagu/fixtures/remote-worker.sh` with Dagu 2.32.1, Node 26, Git,
`curl`, and `jq` to exercise both lane DAGs against a disposable loopback
coordinator with a separate worker store. The fixture checks idle and
delivery clean stops, post-reservation failure paths, dispatch replay, remote
hygiene, L3 notice relay without RCA, cleanup, and conflicting local history.
It does not change live registrations or contact GitHub, Pi, or T3. Use real scratch
checkout and state directories when adapting this fixture. Relocate host paths
in one pass: a second replacement over an already relocated checkout can
rewrite it again when `TMPDIR` is under the delivery state directory. A symlink
back to the scratch checkout is not a fix; the kit requires a real checkout path.

### Workflow-kit pin upgrades

The lane's [stable publication](https://github.com/pablontiv/a4s/commit/db32aee4d0a4a718b29085c1b18266ce210e6368) pins `a4s@224b1ff9bbf517ae60d08712d584f0475514808a`, a descendant of `97d65acffe881d253dedc3f3b3ec8748c087a46e` that no longer ships the legacy RCA commands. Checkout mode remains standalone. The delivery failure reporter handles the written-block `recover` route separately from ordinary stall L3 and runs before exit cleanup. For owner-review requests, the implementer can stage `issue-comment.md` in the handoff directory for delivery to post. Standalone reviewers can use Bash for local checks in disposable scratch without changing staged evidence or accessing live sources.

The delivery root treats reserve and prepare exit 12 as a clean stop: it skips implementation, settlement, stall clearing, and immediate redispatch, but retains exit cleanup. The standalone DAG instead uses private recovery sessions and an inline stall reporter. `bash .dagu/fixtures/no-rca.sh` verifies that retired RCA, delivery, and experiment entry points are rejected and that a simulated CI deadline retains exit 124 and reaches the stall recorder once without an RCA submission or GitHub mutation.

The worker must admit the `kit-upgrade` issue against the operator-staged `KIT_UPGRADE_DIR` before fetching the release or opening an attempt. The grant must match the issue's full publication commit and the verified release source pin. From a checkout with the upgrade-aware kit, use the admitted local source and publication with `node .dagu/vendor/workflow-kit/cli.mjs vendor update --target REPO --state RUN_DIR --source A4S_BARE_REPO --publication SHA`. Keep `RUN_DIR` outside the checkout and reuse it for retries so they use the original publication. The running workflow keeps its frozen kit.

Validate the update and rollback in disposable checkouts. For archive fixtures that check exact permissions, use `git -c tar.umask=0022 archive` and extract with `tar -xp`; a restrictive fixture umask otherwise masks the released modes. Run the gate from the fixture repository root, not the parent scratch directory. For admission fixtures, a well-formed grant with the wrong source pin reaches release verification and produces the re-stage/source-pin hold. A malformed grant or mismatched publication produces the authorization hold instead.

The delivery run evaluates the reviewed PR head with workflow-kit's protected-branch checks and the lane's extra required `candidate` check. If `main` moves, the child attempt revalidates against the new base before a guarded squash merge. The root closes the issue after the kit records the confirmed commit.

### Delivery contracts and rollback

- `ACCEPTANCE_PLANNING=hold-v1` checks the prepared issue snapshot before implementation. Write each acceptance check with an observable `Expected:` result. Complete criteria need no planning agent. Recognizable gaps hold the issue for the owner to clarify and release; delivery does not rewrite the issue, spend an attempt, or route this ownership hold to RCA.
- `EXPERIMENT_PROTOCOL=split-v1` uses the shared executor, not the lane's legacy inline hook. It preflights `fixture.sh` and `experiment.sh` and runs them with fresh data and a disposable candidate checkout. Only a setup failure permits one edit to `fixture.sh`; the assertion is byte-checked before replay. Assertion exit 10 returns to implementation. Evidence stays in the run archive; QA gets the original issue, original and repaired script pairs and log previews, and the execution manifest. The shared executor has no silence deadline; the legacy `EXPERIMENT_IDLE_SECONDS` control does not apply. The Pi Bash watchdog still applies to its configured agent roles. The legacy hook remains for the pinned gate's hook-presence check and rollback.
- Inline authoring and repair use the implementation provider. The kit selects QA from a different provider family, excluding any configured parent; missing independent routing stops before a harness starts. Standalone experiments keep their separate reservations, state, and reviewer. `EXPERIMENT_LIVE_HOST=false` remains in effect, so live-host review seals and teardown do not apply. Factory RCA intake and custom integrated delivery are not lane actions; Backscroll uses the kit's default protected PR landing and inline failure handler.
- After a standalone `PASS` is published, the kit stages a decision-only handoff to Research with `Approval: none` and a per-run receipt. Research recommends whether implementation is warranted; it does not file an issue. The lane owns publication, and any implementation handoff needs separate operator approval. Backscroll does not transfer an outstanding result to a second orchestrator or use a watcher or shared ownership ledger. `FAIL` and `INCONCLUSIVE` do not send the PASS notice.

To rehearse rollback, clone the repository into a disposable checkout and revert the adoption commit there. Run `bash .dagu/gate.sh` with the pre-adoption base available as `origin/main` or supplied as `VALIDATED_BASE` for the docs-parity check. Restore the lane config, DAGs, roles, and tests together; do not mix a previous kit pin with new role prompts. To test the previous pin directly, check out the pre-upgrade revision (`a0833be`) in that same temporary clone and run `bash .dagu/gate.sh dagu`. Do not touch existing run directories, holds, or notice receipts. The worker uses each active run's frozen workflow; only new runs see a change to the stable checkout. The hosted `candidate` check runs after the delivery workflow pushes the reviewed commit.

## Test execution design

Process-based query-echo tests share one package binary built lazily by `TestMain`; every process still receives isolated HOME, config, database, and input paths. Read-only output-contract commands share one prepared database and injected startup snapshot per population fixture, then execute their complete success/write-failure matrices in parallel. The project-proof backlog uses one 401-row fixture whose 200, 400, and 401 checkpoints cover the shared cap and terminal remainder without rebuilding a second prefix.

Tests call `t.Parallel()` only when their temporary filesystem/database state and injected dependencies are independent. Process-global environment tests remain serial; startup-coordination subprocesses receive explicit child environments and therefore run in parallel. `startupCoordinator.mutationWait`, `runDependencies.stagingWait`, and `runDependencies.stagingTimer` are the test injection points for bounded startup and autoupdate waits, so tests do not sleep for production defaults.
