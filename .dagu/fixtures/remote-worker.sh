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
# Do not inherit the enclosing delivery run's Dagu homes or Git overrides.
for variable in ${!DAGU_@} ${!A4S_@}; do unset "$variable"; done
unset WORKFLOW_KIT_DAGU_CONTEXT BASH_ENV ENV BASE_COMMIT ISSUE_NUM
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
unset GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS
export HOME="$root/home" TMPDIR="$root/tmp" XDG_STATE_HOME="$root/xdg-state" XDG_CONFIG_HOME="$root/config"
export GIT_CONFIG_NOSYSTEM=1 NO_PROXY=127.0.0.1 no_proxy=127.0.0.1
mkdir -p "$authority/dags" "$worker/dags" "$checkout" "$root/bin" "$HOME" "$TMPDIR"
export T3_BIN="$root/bin/t3"
cat >"$T3_BIN" <<'SH'
#!/usr/bin/env bash
touch "${0%/*}/t3-called"
echo 'Unexpected local T3 call' >&2
exit 69
SH
cp -a "$repo/.dagu" "$checkout/"
# Replace only original host paths. A second substitution pass would rewrite
# the inserted checkout path when the enclosing run's TMPDIR is under state.
node --input-type=module - "$repo" "$root" <<'JS'
import {readFileSync, writeFileSync} from 'node:fs';
const [repo, root] = process.argv.slice(2);
const values = {
  '/home/shared/harness/backscroll': `${root}/checkout`,
  '/home/shared/harness/.backscroll-delivery': `${root}/state`,
  'PATH: /home/pones/bin:': `PATH: ${root}/bin:${process.env.PATH}:`,
};
function relocate(name, destination) {
  const source = readFileSync(`${repo}/.dagu/${name}`, 'utf8');
  writeFileSync(destination, source.replace(/\/home\/shared\/harness\/(?:backscroll|\.backscroll-delivery)|PATH: \/home\/pones\/bin:/g,
    key => values[key]));
}
for (const dag of ['backscroll', 'backscroll-experiment']) {
  relocate(`${dag}.yaml`, `${root}/authority/dags/${dag}.yaml`);
}
relocate('lane.env', `${root}/checkout/.dagu/lane.env`);
JS

printf 'auth: {mode: none}\nqueues: {enabled: true}\npeer: {token: fixture}\n' >"$authority/config.yaml"
printf 'auth: {mode: none}\npeer: {token: fixture}\nenv_passthrough: [WORKFLOW_KIT_DAGU_CONTEXT, DAGU_HOME, DAGU_BIN, XDG_STATE_HOME, T3_BIN]\n' >"$worker/config.yaml"
# Test sinks: keep real enqueue, status and history, but no live side effects.
printf 'worker_selector: local\nparams: [{TRIGGER_DAG: ""}]\nsteps: [{id: wake, run: "echo dispatch"}]\n' >"$authority/dags/dispatch.yaml"
printf 'worker_selector: local\nparams: [{ID: ""}, {NOTICE: ""}]\nsteps: [{id: receive, run: "echo notice"}]\n' >"$authority/dags/t3-notice.yaml"
printf 'worker_selector: local\nparams: [{LANE: ""}]\nsteps: [{id: inspect, run: "echo hygiene"}]\n' >"$authority/dags/issue-hygiene.yaml"
# Neither lane should attempt to enqueue dag-rca, even at the L3 threshold.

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
  'api graphql '*)
    bin=${0%/*}
    if [[ -f $bin/stop-at-reserve ]]; then
      # Return the selected issue once, then make it disappear on reserve.
      rm -- "$bin/stop-at-reserve"
      jq -c . "$bin/issues.json"
      cp -- "$bin/idle.json" "$bin/issues.json"
    else
      exec jq -c . "$bin/issues.json"
    fi ;;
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

# Pick distinct loopback ports for the authority, coordinator and worker health.
ports=$(node --input-type=module <<'JS'
import { createServer } from 'node:net';
import { once } from 'node:events';
const servers = Array.from({length: 3}, () => createServer());
await Promise.all(servers.map(server => once(server.listen(0, '127.0.0.1'), 'listening')));
console.log(servers.map(server => server.address().port).join(' '));
servers.forEach(server => server.close());
JS
)
read -r port coordinator worker_health <<<"$ports"
url="http://127.0.0.1:$port/api/v1"
local_cli "$worker" context add pve --server "$url" --api-key dagu_fixture
DAGU_HOME="$authority" "$dagu" --context local start-all --host 127.0.0.1 --port "$port" \
  --coordinator.host 127.0.0.1 --coordinator.port "$coordinator" \
  --coordinator.advertise 127.0.0.1 --peer.insecure >"$root/authority.log" 2>&1 &
server_pid=$!
wait_ready() {
  local pid=$1 log=$2 endpoint=$3
  until curl -fsS "$endpoint" >/dev/null 2>&1; do
    kill -0 "$pid" && kill -0 "$server_pid" || return 1
    if grep -Eqi 'address already in use|unknown (flag|command)|permission denied|authentication failed' "$log"; then return 1; fi
    sleep 0.1
  done
}
wait_ready "$server_pid" "$root/authority.log" "$url/health"
DAGU_HOME="$worker" WORKFLOW_KIT_DAGU_CONTEXT=pve DAGU_BIN="$root/bin/dagu" XDG_STATE_HOME="$worker/state" \
  "$dagu" --context local worker --worker.coordinators "127.0.0.1:$coordinator" --worker.labels host=dome \
  --worker.health-port "$worker_health" --worker.id fixture-dome --peer.insecure >"$root/worker.log" 2>&1 &
worker_pid=$!
wait_ready "$worker_pid" "$root/worker.log" "http://127.0.0.1:$worker_health/ready"

start() {
  local dag=$1 id=$2
  shift 2
  local placement
  placement=$(jq -er --arg dag "$dag" '.[$dag]' "$repo/.dagu/placements.json")
  local_cli "$authority" start --worker-label "host=$placement" --run-id "$id" "$dag" "$@" >"$root/$id.log" 2>&1
}
dispatch_count() {
  remote_cli history dispatch --format json | jq -e --arg dag "$1" --argjson count "$2" \
    '[.[] | select(.params == ("TRIGGER_DAG=" + $dag))] | length == $count' >/dev/null
}
for dag in backscroll backscroll-experiment; do
  start "$dag" "$dag-idle"
  remote_cli status "$dag" --run-id "$dag-idle" --format json | jq -e '
    .status == "succeeded" and
    (.steps | map({key: .name, value: .status}) | from_entries |
      .prune_state == "succeeded" and .select_issue == "succeeded" and .reserve == "skipped" and
      .onSuccess == "succeeded" and .onExit == "succeeded")' >/dev/null
  dispatch_count "$dag" 1
  worker_kit dispatch-after-run "$dag" "$dag-idle"
  dispatch_count "$dag" 1
done

# Fail after an actual reservation, freeze, and standalone checkout. Run the
# same production preflight hook boundary, but without building or calling Pi.
git init -q -b main "$root/origin"
git -C "$root/origin" -c user.name=Fixture -c user.email=fixture@example.test commit -q --allow-empty -m Fixture
git init -q -b main "$checkout"
git -C "$checkout" remote add origin "$root/origin"
write_issues idle >"$root/bin/idle.json"
write_issues selected >"$root/bin/issues.json"
touch "$root/bin/stop-at-reserve"
# The remaining prepare hook fixture makes the issue disappear after checkout.
rm -- "$checkout/.dagu/hooks/install.sh"
printf '#!/usr/bin/env bash\ncp -- %q %q\n' "$root/bin/idle.json" "$root/bin/issues.json" >"$checkout/.dagu/hooks/preflight.sh"
for stop in reserve prepare_worktree; do
  id="backscroll-stop-$stop"
  start backscroll "$id" -- ISSUE=41
  remote_cli status backscroll --run-id "$id" --format json | jq -e '
    .status == "succeeded" and
    (.steps | map({key: .name, value: .status}) | from_entries |
      .implement == "skipped" and .settle == "skipped" and .clear_stall == "skipped" and
      .onSuccess == "skipped" and .onFailure == "not_started" and .onExit == "succeeded")' >/dev/null
  jq -e --arg step "${stop%_worktree}" '.step == $step' "$state/runs/$id/selection-stop.json" >/dev/null
  test ! -e "$state/reservations/41"
  test ! -e "$checkout/.dagu/worktrees/issue-41-$id"
  dispatch_count backscroll 1
  write_issues selected >"$root/bin/issues.json"
done
cat >"$checkout/.dagu/hooks/preflight.sh" <<'SH'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$PWD" >"${BASH_SOURCE[0]%/dagu/hooks/preflight.sh}/preflight.cwd"
exit 69
SH
write_issues selected >"$root/bin/issues.json"
# Exercise both L3 reporters without firing eleven prior runs per DAG.
for dag in backscroll backscroll-experiment; do
  issue=41 run_state=$state prefix=issue
  if [[ $dag == backscroll-experiment ]]; then
    issue=42 run_state=$state/experiment prefix=experiment
  fi
  jq -n --arg issue "$issue" '{lane:{signature:"prepare_worktree:69",count:11,runs:["earlier"],issues:[$issue],briefs:[]}}' >"$run_state/stalls.json"
  id="$dag-fail"
  if start "$dag" "$id" -- "ISSUE=$issue"; then echo "Expected $dag preflight to fail" >&2; exit 1; fi
  remote_cli status "$dag" --run-id "$id" --format json | jq -e '
    .status == "failed" and
    (.steps | map({key: .name, value: .status}) | from_entries |
      .reserve == "succeeded" and .freeze_dagu == "succeeded" and .prepare_worktree == "failed" and
      .onFailure == "succeeded" and .onSuccess == "not_started" and .onExit == "succeeded")' >/dev/null
  worktree="$checkout/.dagu/worktrees/$prefix-$issue-$id"
  test "$(<"$run_state/runs/$id/preflight.cwd")" = "$worktree"
  test -f "$run_state/runs/$id/cleaned.json"
  test ! -e "$run_state/reservations/$issue"
  test ! -e "$worktree"
  dispatch_count "$dag" 1
  test "$(<"$run_state/runs/orphan/evidence")" = retained
  test "$(<"$run_state/reservations/99")" = orphan
  local_cli "$worker" history "$dag" --format json | cmp - "$root/$dag.before"
done

grep -q '^--context pve status dispatch ' "$root/calls"
grep -q '^--context pve history issue-hygiene ' "$root/calls"
grep -q '^--context pve enqueue issue-hygiene ' "$root/calls"
if grep -Eq '\bdag-rca\b' "$root/calls" || grep -Eqv '^--context pve (status |history |enqueue )' "$root/calls" ||
   grep -Eq '^--context pve history backscroll' "$root/calls"; then exit 1; fi
test ! -e "$root/bin/t3-called"
remote_cli history t3-notice --format json >"$root/notices.json"
node --input-type=module - "$root" <<'JS'
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
const root = process.argv[2];
const notices = new Map();
for (const line of readFileSync(`${root}/calls`, 'utf8').split('\n')) {
  const match = /^--context pve enqueue .*\bt3-notice .*\bID=(notice-[a-f0-9]{48}) NOTICE=([\w-]+)$/.exec(line);
  if (match) notices.set(match[1], gunzipSync(Buffer.from(match[2], 'base64url')).toString());
}
const ids = JSON.parse(readFileSync(`${root}/notices.json`, 'utf8')).map(row => row.dagRunId);
assert.equal(ids.length, 2);
for (const run of ['backscroll-fail', 'backscroll-experiment-fail']) {
  assert.equal(ids.filter(id => notices.get(id)?.includes(run)).length, 1, `one authority notice for ${run}`);
}
JS

# With no worker context, the same kit command still wakes the local dispatcher.
for _ in first repeat; do
  DAGU_HOME="$authority" DAGU_BIN="$dagu" \
    node "$checkout/.dagu/vendor/workflow-kit/cli.mjs" dispatch-after-run backscroll local-completion
done
dispatch_count backscroll 2
dispatch_count backscroll-experiment 1
printf '%s\n' 'Both worker DAGs: idle, dispatch replay, failed preflight with cleanup and L3 notice relay, no RCA or pruning. Delivery clean stops verified at reserve and prepare.'
