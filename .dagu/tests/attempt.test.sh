#!/usr/bin/env bash
set -euo pipefail
source_lane="$(cd -- "${BASH_SOURCE[0]%/*}/.." && pwd)"
cli="$source_lane/vendor/workflow-kit/cli.mjs"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 TMPDIR="$scratch/tmp"
export FIXTURE_TRACE="$scratch/sbx.log"
repo="$scratch/repo"
state="$scratch/state"
lane="$scratch/lane"
mkdir -p "$HOME" "$TMPDIR" "$lane" "$scratch/bin"
cp -a -- "$source_lane"/{hooks,roles} "$lane/"
cat >"$lane/lane.env" <<LANE
LANE_NAME=backscroll
GH_REPO=pablontiv/backscroll
REPO_ROOT=$repo
STATE_DIR=$state
LANE_PATH=$lane
SANDBOX_MODE=sbx
CHECKOUT_MODE=standalone
MAX_ATTEMPTS=1
EXPERIMENT_INLINE=true
EXPERIMENT_REPAIR=true
KIT_VERSION=$(<"$source_lane/vendor/workflow-kit/VERSION")
LANE
git init -q --initial-branch=main "$repo"
git -C "$repo" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m base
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
cat >"$scratch/bin/sbx" <<'SBX'
#!/usr/bin/env bash
set -eu
echo "$1 $3 $4" >>"${FIXTURE_TRACE:-$HOME/../sbx.log}"
case "$1/$3" in
  agent-ro/pi) [[ ${FAIL_PREFLIGHT:-false} == false ]] ;;
  agent-dev/pi|agent-exp/node) exit 0 ;;
  agent-dev/env|agent-ro/env|agent-exp/bash) shift 2; exec "$@" ;;
  *) exit 99 ;;
esac
SBX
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
grep -Fq 'agent-dev env GIT_CONFIG_GLOBAL=/dev/null' "$FIXTURE_TRACE"
grep -Fq 'agent-ro env GIT_CONFIG_GLOBAL=/dev/null' "$FIXTURE_TRACE"
sessions="$state/pi/$run"
mkdir -p "$candidate/.dagu"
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
