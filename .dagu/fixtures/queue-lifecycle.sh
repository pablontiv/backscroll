#!/usr/bin/env bash
# Bridge the v1 offline fixture state to the kit's reservation and attempt ledger.
set -euo pipefail
: "${SNAPSHOT:?queue fixture required}" "${ISSUE_STATE:?queue fixture required}"
cli="$REPO_ROOT/.dagu/vendor/workflow-kit/cli.mjs"
fixture="$RUN_STATE"
[[ $fixture == "$HOME/$RUN_ID" && $SNAPSHOT == "$HOME/snapshot.json" && $ISSUE_STATE == "$HOME/issue.json" ]]
root="$fixture/repo"
state="$fixture/state"
run="$state/runs/$RUN_ID"
mkdir -p "$root/.dagu/worktrees" "$run" "$state/reservations" "$fixture/bin"
cat >"$fixture/lane.env" <<LANE
LANE_NAME=backscroll
GH_REPO=$GH_REPO
REPO_ROOT=$root
STATE_DIR=$state
LANE
printf '%s\n' "$RUN_ID" >"$state/reservations/$ISSUE_NUM"
name="issue-$ISSUE_NUM-$RUN_ID"
printf '{"issue":"%s","path":"%s","branch":"backscroll/%s","checkout":"standalone"}\n' \
  "$ISSUE_NUM" "$root/.dagu/worktrees/$name" "$name" >"$run/reservation.json"
case "$1" in
  escalate) printf '{"count":3,"result":{"outcome":"exhausted","stage":"qa"}}\n' ;;
  close) printf '{"result":{"outcome":"pass","commit":"%s"}}\n' "$LANDED_COMMIT" ;;
  *) exit 64 ;;
esac >"$run/attempt-ledger.json"
# This fixture exercises issue state transitions. The escalation notification
# already ran in this simulated run.
printf 'true\n' >"$run/escalation-notified.json"

# Extend the fixture's gh stub for the kit's authenticated comment read-back.
export FIXTURE_GH
FIXTURE_GH="$(command -v gh)"
cat >"$fixture/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  'api user') printf '{"login":"fixture"}\n' ;;
  'api --paginate --slurp repos/'*'/issues/'*'/comments?per_page=100') printf '[[]]\n' ;;
  *) exec "$FIXTURE_GH" "$@" ;;
esac
GH
chmod +x "$fixture/bin/gh"
export PATH="$fixture/bin:$PATH"
exec node "$cli" delivery "$1" --lane "$fixture/lane.env"
