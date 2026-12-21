#!/usr/bin/env bash
set -euo pipefail
source_lane="$(cd -- "${BASH_SOURCE[0]%/*}/.." && pwd)"
cli="$source_lane/vendor/workflow-kit/cli.mjs"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" TMPDIR="$scratch/tmp"
repo="$scratch/repo"
state="$scratch/state"
lane="$scratch/lane"
mkdir -p "$HOME" "$TMPDIR" "$lane" "$scratch/bin"
cp -a -- "$source_lane"/{hooks,roles,attempt-step.sh,root-handler.sh,t3-env.sh} "$lane/"
ln -s -- "$source_lane/vendor" "$lane/vendor"
cat >"$lane/lane.env" <<LANE
LANE_NAME=backscroll
GH_REPO=pablontiv/backscroll
REPO_ROOT=$repo
STATE_DIR=$state
LANE_PATH=$lane
SANDBOX_MODE=none
EXPERIMENT_LIVE_HOST=false
CHECKOUT_MODE=standalone
MAX_ATTEMPTS=1
EXPERIMENT_INLINE=true
EXPERIMENT_REPAIR=true
KIT_VERSION=$(<"$source_lane/vendor/workflow-kit/VERSION")
LANE
git init -q --initial-branch=main "$repo"
git -C "$repo" config user.name Test
git -C "$repo" config user.email test@example.invalid
mkdir -p "$repo/.dagu/vendor" "$repo/.dagu/hooks"
cp -a -- "$source_lane/vendor/workflow-kit" "$repo/.dagu/vendor/"
# The Dagu gate checks required hooks in the candidate, not in the host lane.
cp -- "$lane"/hooks/{gate-code,experiment}.sh "$repo/.dagu/hooks/"
cp -- "$lane/lane.env" "$repo/.dagu/lane.env"
git -C "$repo" add .dagu
git -C "$repo" commit -qm base
git -C "$repo" remote add origin "$repo"
base="$(git -C "$repo" rev-parse HEAD)"
cat >"$scratch/bin/gh" <<'GH'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'api graphql')
    printf '%s\n' '[{"data":{"repository":{"nameWithOwner":"pablontiv/backscroll","issues":{"totalCount":1,"pageInfo":{"hasNextPage":false,"endCursor":"end"},"nodes":[{"id":"issue","number":16,"state":"OPEN","issueDependenciesSummary":{"blockedBy":0},"labels":{"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}},"issueFieldValues":{"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}]}}}}]' |
      jq -c --arg experiment "${FIXTURE_EXPERIMENT:-}" 'if $experiment == "true" then
        .[0].data.repository.issues.nodes[0].labels |= (.totalCount = 1 | .pageInfo.endCursor = "label-end" | .nodes = [{name:"experiment"}]) else . end'
    ;;
  'issue view')
    jq -nc --arg body "${FIXTURE_CRITERIA:-}" --arg experiment "${FIXTURE_EXPERIMENT:-}" \
      '{number:16,title:"Fixture",body:$body,state:"OPEN",url:"https://github.com/pablontiv/backscroll/issues/16",
        labels:(if $experiment == "true" then [{name:"experiment"}] else [] end),comments:[]}'
    ;;
  'issue edit') [[ $* == 'issue edit 16 --repo pablontiv/backscroll --add-label blocked' ]] ;;
  'api user') echo '{"login":"fixture"}' ;;
  'api --paginate') echo '[[]]' ;;
  'issue comment')
    if [[ ${FIXTURE_EXPERIMENT:-} == true ]]; then
      grep -F 'Experiment verdict: **PASS**'
    else
      grep -F 'Clarify the acceptance criteria before releasing the hold.'
    fi ;;
  'issue close') [[ ${FIXTURE_EXPERIMENT:-} == true && $3 == 16 ]] ;;
  *) exit 99 ;;
esac
GH
cat >"$lane/hooks/preflight.sh" <<'PREFLIGHT'
#!/usr/bin/env bash
set -eu
[[ $1 == prepare && $SANDBOX_MODE == none && $PWD == "$WORKTREE" ]]
[[ $(git rev-parse HEAD) == "$BASE_COMMIT" ]]
[[ $(git config --local user.email) == test@example.invalid ]]
if [[ ${FAIL_PREFLIGHT:-false} == true ]]; then exit 69; fi
PREFLIGHT
cat >"$scratch/bin/go" <<'GO'
#!/usr/bin/env bash
set -eu
if [[ "$1 $2" == "env CC" ]]; then echo true; exit 0; fi
[[ "$1 $2" == "build -o" ]]
printf '#!/usr/bin/env bash\nprintf "fixture candidate\\n"\n' >"$3"
chmod +x "$3"
GO
cat >"$lane/hooks/deliver.sh" <<'DELIVER'
#!/usr/bin/env bash
if [[ $ATTEMPT_ID == first ]]; then exit 11; fi
printf '%s\n' "$CANDIDATE"
DELIVER
chmod +x "$scratch/bin/"*
export PATH="$scratch/bin:$PATH"
unset ISSUE_NUM REQUESTED_ISSUE BASE_COMMIT
delivery() { node "$cli" delivery "$@" --lane "$lane/lane.env" --run-id "$run"; }
attempt() { node "$cli" attempt "$@" --lane "$lane/lane.env" --run-id "$run" --attempt-id "$attempt_id"; }

run=failed
delivery reserve --issue 16 >/dev/null
rc=0
FAIL_PREFLIGHT=true delivery prepare --base-commit "$base" >/dev/null || rc=$?
[[ $rc == 69 && ! -e $state/runs/failed/prepared.json ]]
delivery cleanup
[[ ! -e $repo/.dagu/worktrees/issue-16-failed && ! -e $state/reservations/16 ]]

run=ready
delivery reserve --issue 16 >/dev/null
candidate="$(delivery prepare --base-commit "$base" | jq -er .path)"
[[ $(git -C "$candidate" rev-parse HEAD) == "$base" ]]
[[ -z $(git -C "$candidate" status --porcelain) ]]
sessions="$state/pi/$run"
printf 'candidate workflow\n' >"$candidate/.dagu/fixture"
git -C "$candidate" add .dagu/fixture
git -C "$candidate" commit -qm candidate
printf 'Implemented.\n' >"$scratch/impl.log"
printf 'BINARY EVIDENCE: ./backscroll produced fixture candidate\nVERDICT: PASS\n' >"$scratch/qa.log"

for attempt_id in first revalidation; do
  if [[ $attempt_id == first ]]; then
    attempt begin | jq -e '.implement and .validate and .count == 0'
  else
    attempt begin | jq -e '(.implement | not) and .validate and .count == 1'
  fi
  attempt verify-impl --artifact "$scratch/impl.log" | jq -e .validate
  attempt inspect | jq -e '.valid and .touches_dagu and (.touches_code | not)'
  attempt install | jq -e .passed
  cmp "$state/runs/$run/bin/backscroll" "$sessions/qa/backscroll"
  if [[ $attempt_id == first ]]; then
    attempt gate | jq -e '.passed and .author_experiment'
    printf '[[ $("$BACKSCROLL_BIN") == "fixture candidate" ]]\nprintf "candidate checked\\n"\n' \
      >"$sessions/experiment_author/experiment.sh"
  else
    attempt gate | jq -e '.passed and (.author_experiment | not)'
  fi
  attempt experiment | jq -e .passed
  grep -Fxq 'candidate checked' "$sessions/qa/experiment.log"
  cmp "$sessions/experiment_author/experiment.sh" "$sessions/qa/experiment.sh"
  attempt verify-qa --artifact "$scratch/qa.log" | jq -e .passed
  if [[ $attempt_id == first ]]; then
    rc=0
    attempt deliver || rc=$?
    [[ $rc == 11 ]]
    attempt finish | jq -e '.outcome == "retry" and .stage == "base_moved" and .count == 1'
  else
    attempt deliver | jq -e '.commit | length == 40'
    attempt finish | jq -e '.outcome == "pass" and .count == 1'
  fi
done
delivery cleanup
[[ ! -e $candidate && ! -e $state/reservations/16 ]]

# Exercise the opt-ins from the real lane, using the current kit in both modes.
# The legacy run above also checks the single-script contract on base revalidation.
grep -E '^(EXPERIMENT_PROTOCOL|ACCEPTANCE_PLANNING|IMPL_MODEL|QA_MODEL)=' "$source_lane/lane.env" >>"$lane/lane.env"
printf 'ROUTING_CONFIG=%s\n' "$lane/routing.json" >>"$lane/lane.env"
cp -- "$source_lane/routing.json" "$lane/routing.json"
export FIXTURE_CRITERIA=$'## Acceptance criteria\n- [ ] Run the candidate. Expected: stdout is fixture candidate.'
split_attempt() {
  local frozen="$state/runs/$run/dagu"
  if [[ ! -e $frozen ]]; then cp -a -- "$lane" "$frozen"; fi
  DAGU_DIR="$frozen" RUN_ID="$run" ATTEMPT_ID="$attempt_id" MAX_ATTEMPTS=2 ROOT_ARTIFACTS="$scratch/artifacts" \
    bash "$frozen/attempt-step.sh" "$@"
}
for run in fixed-fixture weaker-assertion candidate-defect; do
  attempt_id=first
  delivery reserve --issue 16 >/dev/null
  candidate=$(delivery prepare --base-commit "$base" | jq -er .path)
  sessions="$state/pi/$run"
  author="$sessions/experiment_author"
  qa="$sessions/qa"
  retained="$state/runs/$run/attempts/$attempt_id/experiment-evidence"
  printf 'candidate workflow\n' >"$candidate/.dagu/fixture"
  git -C "$candidate" add .dagu/fixture
  git -C "$candidate" commit -qm candidate
  split_attempt begin | jq -e '.implement and .validate and .count == 0 and
    .impl_model == "anthropic/claude-opus-5-6" and .qa_model == "openai-codex/gpt-6.3-astra"'
  IMPL_EXIT_CODE=0 split_attempt verify-impl --artifact "$scratch/impl.log" | jq -e .validate
  split_attempt inspect | jq -e .valid
  split_attempt install | jq -e .passed
  split_attempt gate | jq -e '.passed and .author_experiment'
  expected='fixture candidate'
  if [[ $run == candidate-defect ]]; then expected='corrected candidate'; fi
  printf 'test -f "$EXPERIMENT_DIR/ready" || exit 1\nprintf "assertion ran\\n"\n[[ $(%q) == %q ]] || exit 10\n' \
    "$qa/backscroll" "$expected" >"$author/experiment.sh"
  if [[ $run == candidate-defect ]]; then
    # A valid assertion finds a mismatch. No repair or QA is staged.
    printf 'touch "$EXPERIMENT_DIR/ready"\n' >"$author/fixture.sh"
    split_attempt experiment | jq -e '(.passed or .repair) | not'
    jq -e '.outcome == "candidate" and .status == 10' "$retained/original/result.json"
    [[ ! -e $retained/repair && ! -e $qa/experiment-evidence.json ]]
    split_attempt finish | jq -e '.outcome == "retry" and .stage == "experiment" and .count == 1'
    attempt_id=next
    split_attempt begin | jq -e '.implement and .count == 1'
    grep -Fq 'Experiment assertion rejected the candidate.' "$sessions/implement/implementation.md"
  else
    printf 'echo setup-failed; exit 1\n' >"$author/fixture.sh"
    split_attempt experiment | jq -e '(.passed | not) and .repair'
    grep -Fxq setup-failed "$author/experiment.log"
    printf 'echo setup-fixed; touch "$EXPERIMENT_DIR/ready"\n' >"$author/fixture.sh"
    if [[ $run == weaker-assertion ]]; then
      printf ':\n' >"$author/experiment.sh"
      split_attempt experiment-retry | jq -e '(.passed or .repair) | not'
      jq -e '.outcome == "invalid" and (.phases | length == 0)' "$retained/repair/result.json"
      [[ ! -e $qa/experiment-evidence.json ]]
      split_attempt finish | jq -e '.outcome == "retry" and .stage == "experiment" and .count == 1'
    else
      split_attempt experiment-retry | jq -e '.passed and (.repair | not)'
      cmp "$state/runs/$run/issue.json" "$qa/issue.json"
      jq -e --arg criteria "${FIXTURE_CRITERIA##*$'\n'}" '.status == "ready" and .criteria == [$criteria]' "$qa/acceptance-plan.json"
      jq -e '.final == "repair" and .changed == {"experiment.sh":false,"fixture.sh":true} and
        .runs.original.result.outcome == "repair" and .runs.repair.result.outcome == "pass"' "$qa/experiment-evidence.json"
      cmp "$qa/experiment-evidence.json" "$scratch/artifacts/experiment-evidence.json"
      for round in original repair; do
        for script in experiment.sh fixture.sh; do
          cmp "$retained/$round/$script" "$qa/experiment-$round-$script"
        done
        cmp "$retained/$round/execution.log" "$qa/experiment-$round.log"
      done
      grep -Fxq setup-failed "$qa/experiment-original.log"
      if grep -Fxq 'assertion ran' "$qa/experiment-original.log"; then exit 1; fi
      grep -Fxq setup-fixed "$qa/experiment-repair.log"
      grep -Fxq 'assertion ran' "$qa/experiment-repair.log"
      split_attempt verify-qa --artifact "$scratch/qa.log" | jq -e .passed
    fi
  fi
  delivery cleanup
done

run=ambiguous
attempt_id=first
FIXTURE_CRITERIA=$'## Acceptance criteria\n- [ ] Check the candidate. Expected: TBD.'
delivery reserve --issue 16 >/dev/null
delivery prepare --base-commit "$base" >/dev/null
split_attempt begin | jq -e '(.implement or .validate) | not'
[[ ! -e $state/pi/$run/implement/implementation.md ]]
split_attempt finish | jq -e '.outcome == "blocked" and .stage == "acceptance_planning" and .count == 0'
delivery escalate
[[ ! -e $state/runs/$run/escalation-hold.json ]]
delivery cleanup
FIXTURE_CRITERIA=$'## Acceptance criteria\n- [ ] Run the candidate. Expected: stdout is fixture candidate.'

run=no-independent-route
attempt_id=first
delivery reserve --issue 16 >/dev/null
delivery prepare --base-commit "$base" >/dev/null
cp -a -- "$lane" "$state/runs/$run/dagu"
jq '.pools.qa = ["claude-opus"]' "$lane/routing.json" >"$state/runs/$run/dagu/routing.json"
printf 'ROUTING_CONFIG=%s\nQA_MODEL=anthropic/claude-opus-5-6\n' "$state/runs/$run/dagu/routing.json" >>"$state/runs/$run/dagu/lane.env"
rc=0
split_attempt begin >"$scratch/route.out" 2>"$scratch/route.err" || rc=$?
[[ $rc == 69 && ! -s $scratch/route.out && ! -e $state/runs/$run/attempt-ledger.json ]]
grep -Fq 'no eligible qa provider' "$scratch/route.err"
delivery cleanup

# Run the real child bookkeeping against a shared attempt ledger, simulating
# only Pi's exit code. An interrupted implementation can leave partial work.
run=watchdog
candidate=$(delivery reserve --issue 16 | jq -er .path)
delivery prepare --base-commit "$base" >/dev/null
brief="$state/pi/$run/implement/implementation.md"
printf 'partial work\n' >"$candidate/partial.txt"
export DAGU_HOME="$scratch/dagu"
awk 'found {print} /^---$/ {found=1}' "$source_lane/backscroll.yaml" >"$scratch/backscroll-attempt.yaml"
for n in 1 2 3; do
  outcome=retry
  if [[ $n == 3 ]]; then outcome=exhausted; fi
  cat >"$scratch/backscroll-attempt.test.yaml" <<SPEC
default_mock: {}
cases:
  - name: watchdog cut $n ends the child with $outcome
    params:
      DAGU_DIR: '$lane'
      WORKTREE: '$candidate'
      RUN_ID: '$run'
      MAX_ATTEMPTS: '3'
      PATH: '$PATH'
    real: [begin, verify_implementation, finish]
    mocks:
      implement: {exit_code: 70}
    expect:
      status: succeeded
      steps:
        implement: {status: succeeded, attempts: 1}
        verify_implementation:
          called_with:
            env: {IMPL_EXIT_CODE: '70'}
          outputs: {validate: 'false'}
        inspect_diff: skipped
        deliver: skipped
        finish:
          outputs: {outcome: $outcome, commit: ''}
SPEC
  dagu test "$scratch/backscroll-attempt.yaml"
  jq -e --argjson count "$n" '.count == $count and .result.stage == "implement"' \
    "$state/runs/$run/attempt-ledger.json"
  grep -Fq "Implementation attempt $n of 3" "$brief"
  if [[ $n != 1 ]]; then
    grep -Fxq 'Previous rejection' "$brief"
    grep -Fq 'The Bash inactivity watchdog interrupted implementation' "$brief"
    grep -Fq 'the interruption alone does not establish a candidate defect' "$brief"
  fi
done
delivery cleanup
[[ ! -e $candidate && ! -e $state/reservations/16 ]]

# Exercise the standalone PASS path through the lane's real notice entry point.
# Only GitHub, T3 transport, and the external handoff staging CLI are mocked.
export FIXTURE_EXPERIMENT=true T3_BIN="$scratch/bin/t3" NOTICE_FIXTURE="$scratch/notice"
unset T3_NOTIFY_LEGACY_CLASSIFIER
mkdir -p "$NOTICE_FIXTURE" "$HOME/.agents/skills/handoff/scripts"
cat >"$HOME/.agents/skills/handoff/scripts/handoff.mjs" <<'STAGE'
import { cpSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const [cmd, source, laneFlag, lane, slugFlag, slug] = process.argv.slice(2);
if (cmd !== 'stage' || laneFlag !== '--lane' || lane !== 'backscroll' || slugFlag !== '--slug' || !/^dagu-[a-f0-9]{64}$/.test(slug)) process.exit(99);
const dir = join(process.env.NOTICE_FIXTURE, slug);
cpSync(source, dir, { recursive: true });
appendFileSync(join(process.env.NOTICE_FIXTURE, 'stage.calls'), 'stage\n');
console.log(`Execute this handoff: ${join(dir, 'HANDOFF.md')}`);
STAGE
cat >"$T3_BIN" <<'T3'
#!/usr/bin/env bash
set -eu
[[ $1 == thread && $2 == start && $3 == --json && $6 == --provider && $7 == codex ]]
printf 'start\n' >>"$NOTICE_FIXTURE/t3.calls"
IFS= read -r message || [[ -n $message ]]
[[ $message == 'Execute this handoff: '* ]]
brief=${message#Execute this handoff: }
grep -Fx 'Target: research' "$brief" >&2
grep -Fx 'Approval: none' "$brief" >&2
grep -F 'Do not file an issue or make changes.' "$brief" >&2
grep -Fx 'Experiment verdict: PASS' "${brief%/*}/files/notice.txt" >&2
printf '%s\n' '{"threadId":"f0000000-0000-4000-8000-000000000000"}'
T3
chmod +x "$T3_BIN"
run=notice
experiment() { node "$cli" experiment "$@" --lane "$lane/lane.env" --run-id "$run"; }
experiment reserve --issue 16 >/dev/null
candidate=$(experiment prepare --base-commit "$base" | jq -er .path)
# Match the standalone DAG's frozen lane: its offline step does not need a binary hook.
mv -- "$lane/hooks/experiment.sh" "$scratch/legacy-hook.sh"
[[ -e $state/experiment/reservations/16 && ! -e $state/reservations/16 ]]
runner=$(experiment render | jq -er 'select(.runner_model != .reviewer_model) | .runner_dir')
printf 'VERDICT: PASS\nSummary: Candidate returned the expected output.\n\nEvidence: Synthetic fixture passed.\n' >"$runner/report.md"
printf 'Report staged.\n' >"$scratch/runner.log"
printf 'VERDICT: PASS\n' >"$scratch/reviewer.log"
experiment check-report --artifact "$scratch/runner.log" | jq -e '.status == "ready"'
experiment offline | jq -e '.status == "passed"'
experiment decide --artifact "$scratch/reviewer.log" | jq -e '.verdict == "PASS"'
experiment publish | jq -e '.verdict == "PASS"'
notice() { DAGU_DIR="$lane" ENGINE=experiment RUN_ID="$run" bash "$lane/root-handler.sh" notify; }
notice | jq -e .notified
notice_state="$state/experiment/runs/$run"
grep -Eq '^experiment-decision:' "$notice_state/t3-experiment-decision"
# Replay both after completion and after loss of the outer notified bit.
notice
jq 'del(.notified)' "$notice_state/experiment.json" >"$scratch/replay.json"
mv -- "$scratch/replay.json" "$notice_state/experiment.json"
notice | jq -e .notified
[[ $(<"$NOTICE_FIXTURE/t3.calls") == start && $(<"$NOTICE_FIXTURE/stage.calls") == stage ]]
experiment cleanup
[[ ! -e $candidate && ! -e $state/experiment/reservations/16 ]]
