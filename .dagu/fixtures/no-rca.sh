#!/usr/bin/env bash
# Exercise the retired RCA entry points and the real CI deadline path offline.
set -euo pipefail
repo=$(cd -- "${BASH_SOURCE[0]%/*}/../.." && pwd)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export HOME="$root/home" XDG_CONFIG_HOME="$root/home" XDG_STATE_HOME="$root/home"
export DAGU_HOME="$root/dagu" DAGU_BIN="$root/bin/dagu" T3_BIN="$root/bin/t3"
export PATH="$root/bin:$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
unset WORKFLOW_KIT_DAGU_CONTEXT ISSUE_NUM GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE
unset GIT_CONFIG_GLOBAL GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
export CALLS="$root/calls"
mkdir -p "$HOME" "$root/bin"
: >"$CALLS"
cat >"$root/bin/gh" <<'SH'
#!/usr/bin/env bash
printf 'gh %s\n' "$*" >>"$CALLS"
# Simulate the CI wait wrapper's deadline exit, not a wall-clock wait.
[[ $1 == pr && $2 == list ]] && exit 124
exit 69
SH
cat >"$root/bin/timeout" <<'SH'
#!/usr/bin/env bash
[[ $1 == --signal=KILL ]] || exit 69
shift 2
exec "$@"
SH
for tool in dagu t3; do
  printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "${0##*/}" "$*" >>"$CALLS"\nexit 69\n' >"$root/bin/$tool"
done
chmod +x "$root/bin/"*

export BOOTSTRAP="$root/checkout/.dagu" RUN_ID=fixture ATTEMPT_ID=child MAX_ATTEMPTS=2
export DAGU_DIR="$root/state/runs/$RUN_ID/dagu"
mkdir -p "$BOOTSTRAP/worktrees" "$DAGU_DIR"
ln -s "$repo/.dagu/vendor" "$DAGU_DIR/vendor"
lane="$DAGU_DIR/lane.env"
printf 'LANE_NAME=backscroll\nGH_REPO=pablontiv/backscroll\nREPO_ROOT=%s\nSTATE_DIR=%s\n' "$root/checkout" "$root/state" >"$lane"
cp -- "$lane" "$BOOTSTRAP/lane.env"
kit="$DAGU_DIR/vendor/workflow-kit/cli.mjs"

# Seed valid reservations so the obsolete commands reach operation dispatch.
reserve() {
  local state=$1 kind=$2 issue=$3 run="$1/runs/$RUN_ID" name="$2-$3-$RUN_ID"
  mkdir -p "$state/reservations" "$run" "$BOOTSTRAP/worktrees/$name"
  printf '%s\n' "$RUN_ID" >"$state/reservations/$issue"
  jq -n --arg issue "$issue" --arg path "$BOOTSTRAP/worktrees/$name" --arg branch "backscroll/$name" \
    '{issue:$issue,path:$path,branch:$branch,checkout:"standalone"}' >"$run/reservation.json"
  printf '{}\n' >"$run/prepared.json"
}
expect_exit() {
  local expected=$1 rc=0
  shift
  "$@" >"$root/stdout" 2>"$root/stderr" || rc=$?
  if [[ $rc != "$expected" ]]; then
    printf 'Expected exit %s, got %s: %s\n' "$expected" "$rc" "$*" >&2
    tail -20 "$root/stderr" >&2
    return 1
  fi
}
expect_exit 64 node "$kit" rca
grep -Fq 'Usage: workflow-kit' "$root/stderr"
experiment="$root/state/experiment"
reserve "$experiment" experiment 42
mkdir -p "$experiment/runs/$RUN_ID/review" "$experiment/pi/$RUN_ID/runner"
printf '{"phase":"rejected","step":"review_report","reason":"Fixture rejection"}\n' >"$experiment/runs/$RUN_ID/experiment.json"
for operation in escalate infrastructure; do
  expect_exit 64 node "$kit" experiment "$operation" --lane "$lane" --issue 42
  grep -Fq 'Unknown experiment operation' "$root/stderr"
done
test ! -s "$CALLS"

# Start at the approved attempt boundary; the shared kit executes real land()
# until the fake PR lookup expires. The lane's actual wrapper must retain 124.
reserve "$root/state" issue 41
for operation in escalate infrastructure; do
  expect_exit 64 node "$kit" delivery "$operation" --lane "$lane" --issue 41
  grep -Fq 'Unknown delivery operation' "$root/stderr"
done
test ! -s "$CALLS"
worktree="$BOOTSTRAP/worktrees/issue-41-$RUN_ID"
git init -q -b "backscroll/issue-41-$RUN_ID" "$worktree"
git -C "$worktree" -c user.name=Fixture -c user.email=fixture@example.test commit -qm fixture --allow-empty
head=$(git -C "$worktree" rev-parse HEAD)
run="${DAGU_DIR%/*}"
mkdir -p "$run/attempts/$ATTEMPT_ID"
printf '{"active":"child","count":1}\n' >"$run/attempt-ledger.json"
jq -n --arg head "$head" '{phase:"qa_verified",candidate:$head,base:$head}' >"$run/attempts/$ATTEMPT_ID/state.json"
expect_exit 124 bash "$repo/.dagu/attempt-step.sh" deliver
grep -Fxq 'deliver:124' "$run/attempt-ci-deadline"
grep -Fq 'CI command deadline expired' "$run/attempts/$ATTEMPT_ID/ci.log"
# Simulate dag.run masking the exit; the lane's reporter still sees deliver:124.
for _ in first replay; do
  FAILED_STEPS=implement:1 SELECTED_ISSUE=41 node "$kit" stall failed | jq -e '.level == "none"' >/dev/null
done
jq -e '.["41"] | .signature == "deliver:124" and .count == 1' "$root/state/stalls.json" >/dev/null
jq -e '.count == 1 and (has("result") | not)' "$run/attempt-ledger.json" >/dev/null
test "$(<"$CALLS")" = 'gh pr list --head backscroll/issue-41-fixture --base main --state all --json number,isCrossRepository --repo pablontiv/backscroll'
printf '%s\n' 'Retired RCA entry points rejected; CI exit 124 recorded once with no RCA or notice.'
