#!/usr/bin/env bash
set -euo pipefail
cd -- "${BASH_SOURCE[0]%/*}/../.."
env -u GH_TOKEN -u GITHUB_TOKEN node .dagu/vendor/a4s/packages/factory/src/queue-conformance.mjs \
  --lane pablontiv/backscroll "$PWD" .dagu/queue-conformance-lifecycle.sh

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
ln -s -- "$(command -v node)" "$scratch/node"
env -i PATH="$scratch" "$(command -v bash)" .dagu/next-issue.sh --policy-version |
  diff -u <(printf '1\n') -

# The existing selector also accepts --issue NUMBER as a positional alias.
node --input-type=module >"$scratch/issues.json" <<'JS'
import { selectorCases } from './.dagu/vendor/a4s/packages/factory/src/queue-fixtures.v1.mjs';
const fixture = selectorCases('pablontiv/backscroll').find(item => item.id === 'explicit-eligible-but-not-first');
console.log(JSON.stringify(fixture.snapshot.pages));
JS
cat >"$scratch/gh" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$1 $2" == 'api graphql' ]]
cat -- "${BASH_SOURCE[0]%/*}/issues.json"
MOCK
chmod +x "$scratch/gh"
[[ $(GH_REPO=pablontiv/backscroll PATH="$scratch:$PATH" .dagu/next-issue.sh --issue 5 --mode delivery) == 5 ]]
