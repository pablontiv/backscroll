#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd -- "$(dirname -- "$(realpath -e -- "${BASH_SOURCE[0]}")")" && pwd)"
kit="$DIR/vendor/workflow-kit/cli.mjs"
bash "$DIR/gate.sh" verify

if [[ $# == 1 && ( $1 == --policy-version || $1 == --kit-upgrade-version || $1 == --urgent-precedence-version ) ]]; then
  exec node "$kit" select "$@"
fi

export GH_REPO="${GH_REPO:-__GH_REPO__}"
# The dispatcher and the run must skip the same cooling issues.
exec node "$kit" select --cooldown-state "$DIR/state" "$@"
