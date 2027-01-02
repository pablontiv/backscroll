#!/usr/bin/env bash
# Adapt the queue conformance close fixture to the real delivery engine's ledger.
# The factory fixture exercises shared L3 escalation directly.
set -euo pipefail
[[ ${1:-} == close ]] || exit 64
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# Only use the factory fixture's fake gh, never the host's executable.
fixture_gh="$(dirname -- "${SNAPSHOT:?expected queue fixture snapshot}")/gh"
[[ -f ${ISSUE_STATE:?expected queue fixture issue} && -x $fixture_gh ]] || exit 64
export FIXTURE_GH="$fixture_gh"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
# Bridge the kit's authenticated comment lookup to the v1 factory mock API.
cat >"$fixture/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ $* == 'api user' ]]; then
  printf '%s\n' '{"login":"fixture"}'
elif [[ $# == 4 && $1 == api && $2 == --paginate && $3 == --slurp ]]; then
  "$FIXTURE_GH" api --paginate "$4" | jq -s .
else
  exec "$FIXTURE_GH" "$@"
fi
SH
chmod +x "$fixture/gh"
export PATH="$fixture:$PATH"
node --input-type=module - "$fixture" <<'JS'
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [root] = process.argv.slice(2);
const { GH_REPO, BASE, ISSUE_NUM: issue, RUN_ID: id, LANDED_COMMIT: commit } = process.env;
const run = join(root, 'state', 'runs', id);
const leases = join(root, 'state', 'reservations');
const worktrees = join(root, '.dagu', 'worktrees');
for (const dir of [run, leases, worktrees]) mkdirSync(dir, { recursive: true });
const name = `issue-${issue}-${id}`;
writeFileSync(join(root, 'lane.env'), `LANE_NAME=backscroll\nREPO_ROOT=${root}\nSTATE_DIR=state\nGH_REPO=${GH_REPO}\nBASE=${BASE}\n`);
writeFileSync(join(leases, issue), `${id}\n`);
writeFileSync(join(run, 'reservation.json'), JSON.stringify({ issue, path: join(worktrees, name), branch: `backscroll/${name}`, checkout: 'standalone' }));
// The factory mock returns an empty live body; close compares it to the prepared snapshot.
writeFileSync(join(run, 'issue.json'), JSON.stringify({ number: Number(issue), body: '' }));
writeFileSync(join(run, 'attempt-ledger.json'), JSON.stringify({ result: { outcome: 'pass', commit } }));
JS
node "$DIR/vendor/workflow-kit/cli.mjs" delivery close --lane "$fixture/lane.env"
