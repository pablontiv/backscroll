#!/usr/bin/env bash
# Run the lane DAGs against a real coordinator and a separate worker Dagu home.
set -euo pipefail
repo="$(cd -- "${BASH_SOURCE[0]%/*}/../.." && pwd)"
root=$(mktemp -d)
server_pid= worker_pid=
cleanup() {
  local rc=$?
  if ((rc)); then
    for log in "$root"/*.log; do [[ ! -f $log ]] || tail -60 "$log" >&2; done
  fi
  for pid in "$worker_pid" "$server_pid"; do
    [[ -z $pid ]] || { kill "$pid" 2>/dev/null || :; wait "$pid" || :; }
  done
  rm -rf -- "$root"
}
trap cleanup EXIT

dagu=$(command -v dagu)
authority="$root/authority"
worker="$root/worker"
checkout="$root/checkout"
state="$root/state"
export HOME="$root/home" TMPDIR="$root/tmp" XDG_STATE_HOME="$root/xdg-state"
unset WORKFLOW_KIT_DAGU_CONTEXT DAGU_BIN DAGU_EXECUTABLE
mkdir -p "$authority/dags" "$worker/dags" "$checkout" "$root/bin" "$HOME" "$TMPDIR"
export T3_BIN="$root/bin/t3"
printf '#!/usr/bin/env bash\necho "Unexpected local T3 call" >&2\nexit 69\n' >"$T3_BIN"
cp -a "$repo/.dagu" "$checkout/"
# Only relocate absolute host paths and prepend fixture gh to the YAML PATH.
for dag in backscroll backscroll-experiment; do
  sed -e "s|/home/shared/harness/backscroll|$checkout|g" \
      -e "s|/home/shared/harness/\.backscroll-delivery|$state|g" \
      -e "s|PATH: /home/pones/bin:|PATH: $root/bin:$PATH:|" \
      "$repo/.dagu/$dag.yaml" >"$authority/dags/$dag.yaml"
done
sed -e "s|/home/shared/harness/backscroll|$checkout|g" \
    -e "s|/home/shared/harness/\.backscroll-delivery|$state|g" \
    "$repo/.dagu/lane.env" >"$checkout/.dagu/lane.env"

printf 'auth: {mode: none}\nqueues: {enabled: true}\npeer: {token: fixture}\n' >"$authority/config.yaml"
printf 'auth: {mode: none}\npeer: {token: fixture}\nenv_passthrough: [WORKFLOW_KIT_DAGU_CONTEXT, DAGU_HOME, DAGU_BIN, XDG_STATE_HOME, T3_BIN]\n' >"$worker/config.yaml"
# Test sinks: keep real enqueue, status and history, but no live side effects.
printf 'worker_selector: local\nparams: [{TRIGGER_DAG: ""}]\nsteps: [{id: wake, run: "echo dispatch"}]\n' >"$authority/dags/dispatch.yaml"
printf 'worker_selector: local\nparams: [{ID: ""}, {NOTICE: ""}]\nsteps: [{id: receive, run: "echo notice"}]\n' >"$authority/dags/t3-notice.yaml"
printf 'worker_selector: local\nparams: [{LANE: ""}]\nsteps: [{id: inspect, run: "echo hygiene"}]\n' >"$authority/dags/issue-hygiene.yaml"
# Intentionally no authority dag-rca: the experiment failure must relay an
# unconfirmed RCA enqueue through t3-notice rather than use the worker store.

local_cli() { DAGU_HOME="$1" "$dagu" --context local "${@:2}"; }
remote_cli() { DAGU_HOME="$worker" "$dagu" --context pve "$@"; }
worker_kit() {
  DAGU_HOME="$worker" WORKFLOW_KIT_DAGU_CONTEXT=pve DAGU_BIN="$root/bin/dagu" \
    node "$checkout/.dagu/vendor/workflow-kit/cli.mjs" "$@"
}

# Create conflicting local history and retained reservations for both DAGs.
for dag in backscroll backscroll-experiment; do
  printf 'steps: [{id: local_record, run: "echo local only"}]\n' >"$worker/dags/$dag.yaml"
  local_cli "$worker" start --run-id only-local "$dag" >"$root/local-$dag.log" 2>&1
  local_cli "$worker" history "$dag" --format json >"$root/$dag.before"
done
for dir in "$state" "$state/experiment"; do
  mkdir -p "$dir/runs/orphan" "$dir/reservations"
  printf 'retained\n' >"$dir/runs/orphan/evidence"
  printf 'orphan\n' >"$dir/reservations/99"
done

# Record the worker kit's actual CLI calls, rejecting any local fallback.
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> %q\n[[ $1 == --context && $2 == pve ]] || exit 70\nexec %q "$@"\n' \
  "$root/calls" "$dagu" >"$root/bin/dagu"
cat >"$root/bin/gh" <<'SH'
#!/usr/bin/env bash
set -eu
case "$*" in
  'api graphql '*) exec jq -c . "${0%/*}/issues.json" ;;
  'api --hostname github.com --paginate --slurp repos/pablontiv/backscroll/issues?state=open&per_page=100')
    printf '%s\n' '[[{"state":"open","number":43,"title":"Fixture","body":"short","updated_at":"2026-01-01T00:00:00Z","user":{"login":"fixture"}}]]' ;;
  *) printf 'Unexpected fixture gh call: %s\n' "$*" >&2; exit 69 ;;
esac
SH
chmod +x "$root/bin/"*
write_issues() {
  node --input-type=module - "$1" <<'JS'
const connection = nodes => ({ nodes, totalCount: nodes.length,
  pageInfo: { hasNextPage: false, endCursor: nodes.length ? 'cursor' : null } });
const nodes = process.argv[2] === 'selected' ? [[41, []], [42, [{ name: 'experiment' }]]].map(([number, labels]) => ({
  number, id: `issue${number}`, state: 'OPEN', body: 'short', labels: connection(labels),
  issueDependenciesSummary: { blockedBy: 0 }, issueFieldValues: connection([]),
})) : [];
console.log(JSON.stringify([{ data: { repository: { nameWithOwner: 'pablontiv/backscroll', issues: connection(nodes) } } }]));
JS
}
write_issues idle >"$root/bin/issues.json"

# Allocate both loopback ports before releasing either one.
read -r port coordinator < <(node --input-type=module <<'JS'
import { createServer } from 'node:net';
import { once } from 'node:events';
const servers = [createServer(), createServer()];
await Promise.all(servers.map(server => once(server.listen(0, '127.0.0.1'), 'listening')));
console.log(servers.map(server => server.address().port).join(' '));
servers.forEach(server => server.close());
JS
)
url="http://127.0.0.1:$port/api/v1"
local_cli "$worker" context add pve --server "$url" --api-key dagu_fixture
DAGU_HOME="$authority" "$dagu" --context local start-all --port "$port" --coordinator.port "$coordinator" \
  --coordinator.advertise 127.0.0.1 --peer.insecure >"$root/authority.log" 2>&1 &
server_pid=$!
until curl -fsS "$url/health" >/dev/null 2>&1; do kill -0 "$server_pid"; sleep 0.1; done
DAGU_HOME="$worker" WORKFLOW_KIT_DAGU_CONTEXT=pve DAGU_BIN="$root/bin/dagu" XDG_STATE_HOME="$worker/state" \
  "$dagu" --context local worker --worker.coordinators "127.0.0.1:$coordinator" --worker.labels host=dome \
  --worker.health-port 0 --worker.id fixture-dome --peer.insecure >"$root/worker.log" 2>&1 &
worker_pid=$!

start() {
  local dag=$1 id=$2
  shift 2
  local placement
  placement=$(jq -er --arg dag "$dag" '.[$dag]' "$repo/.dagu/placements.json")
  local_cli "$authority" start --worker-label "host=$placement" --run-id "$id" "$dag" "$@" >"$root/$id.log" 2>&1
}
for dag in backscroll backscroll-experiment; do
  start "$dag" "$dag-idle"
  remote_cli status "$dag" --run-id "$dag-idle" --format json | jq -e '
    .status == "succeeded" and
    (.steps | map({key: .name, value: .status}) | from_entries |
      .prune_state == "succeeded" and .select_issue == "succeeded" and .reserve == "skipped" and
      .onSuccess == "succeeded" and .onExit == "succeeded")' >/dev/null
  worker_kit dispatch-after-run "$dag" "$dag-idle"
  remote_cli history dispatch --format json | jq -e --arg dag "$dag" \
    '[.[] | select(.params == ("TRIGGER_DAG=" + $dag))] | length == 1' >/dev/null
done

# Fail after an actual reservation, freeze, and standalone checkout. Run the
# same production preflight hook boundary, but without building or calling Pi.
git init -q -b main "$root/origin"
git -C "$root/origin" -c user.name=Fixture -c user.email=fixture@example.test commit -q --allow-empty -m Fixture
git init -q -b main "$checkout"
git -C "$checkout" remote add origin "$root/origin"
printf '#!/usr/bin/env bash\nexit 69\n' >"$checkout/.dagu/hooks/preflight.sh"
write_issues selected >"$root/bin/issues.json"
# Exercise Delivery's existing L3 threshold without firing eleven prior runs.
printf '%s\n' '{"lane":{"signature":"prepare_worktree:69","count":11,"runs":["earlier"],"issues":["41"],"briefs":[]}}' >"$state/stalls.json"
for dag in backscroll backscroll-experiment; do
  issue=41 run_state=$state prefix=issue failure_handler=succeeded
  if [[ $dag == backscroll-experiment ]]; then
    # An unconfirmed RCA enqueue stays retryable even after the notice relays.
    issue=42 run_state=$state/experiment prefix=experiment failure_handler=failed
  fi
  id="$dag-fail"
  if start "$dag" "$id" -- "ISSUE=$issue"; then echo "Expected $dag preflight to fail" >&2; exit 1; fi
  remote_cli status "$dag" --run-id "$id" --format json | jq -e --arg failure "$failure_handler" '
    .status == "failed" and
    (.steps | map({key: .name, value: .status}) | from_entries |
      .reserve == "succeeded" and .freeze_dagu == "succeeded" and .prepare_worktree == "failed" and
      .onFailure == $failure and .onSuccess == "not_started" and .onExit == "succeeded")' >/dev/null
  test -f "$run_state/runs/$id/cleaned.json"
  test ! -e "$run_state/reservations/$issue"
  test ! -e "$checkout/.dagu/worktrees/$prefix-$issue-$id"
  test "$(<"$run_state/runs/orphan/evidence")" = retained
  test "$(<"$run_state/reservations/99")" = orphan
  local_cli "$worker" history "$dag" --format json | cmp - "$root/$dag.before"
done

grep -q '^--context pve status dispatch ' "$root/calls"
grep -q '^--context pve history issue-hygiene ' "$root/calls"
grep -q '^--context pve enqueue issue-hygiene ' "$root/calls"
grep -q '^--context pve enqueue dag-rca ' "$root/calls"
if grep -qE '^--context pve (config |history backscroll)' "$root/calls"; then exit 1; fi
remote_cli history t3-notice --format json | jq -e '[.[] | select(.dagRunId | startswith("notice-"))] | length == 2' >/dev/null

# With no worker context, the same kit command still wakes the local dispatcher.
for _ in first repeat; do
  DAGU_HOME="$authority" DAGU_BIN="$dagu" \
    node "$checkout/.dagu/vendor/workflow-kit/cli.mjs" dispatch-after-run backscroll local-completion
done
local_cli "$authority" history dispatch --format json | jq -e 'length == 3' >/dev/null
printf '%s\n' 'Both worker DAGs: idle, one dispatch per completion, failed preflight with cleanup and notice relay, no pruning.'
