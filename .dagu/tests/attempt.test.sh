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
cp -a -- "$source_lane"/{hooks,roles,attempt-step.sh} "$lane/"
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
    printf '%s\n' '[{"data":{"repository":{"nameWithOwner":"pablontiv/backscroll","issues":{"totalCount":1,"pageInfo":{"hasNextPage":false,"endCursor":"end"},"nodes":[{"id":"issue","number":16,"state":"OPEN","issueDependenciesSummary":{"blockedBy":0},"labels":{"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}},"issueFieldValues":{"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}}}]}}}}]'
    ;;
  'issue view')
    printf '%s\n' '{"number":16,"title":"Fixture","body":"","state":"OPEN","url":"https://github.com/pablontiv/backscroll/issues/16","labels":[],"comments":[]}'
    ;;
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
