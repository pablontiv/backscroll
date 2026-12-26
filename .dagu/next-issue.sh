#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd -- "${BASH_SOURCE[0]%/*}" && pwd)"
export GH_REPO="${GH_REPO:-pablontiv/backscroll}"
if [[ $# == 1 && $1 =~ ^--(policy|kit-upgrade|urgent-precedence)-version$ ]]; then
  exec node "$DIR/vendor/workflow-kit/cli.mjs" select "$1"
fi
# The kit accepts an issue number as a positional argument.
args=()
while (( $# )); do
  if [[ $1 == --issue ]]; then
    shift
    if [[ ! ${1:-} =~ ^[1-9][0-9]*$ ]]; then
      echo '--issue requires an issue number.' >&2
      exit 64
    fi
  fi
  args+=("$1")
  shift
done
set -- "${args[@]}"
exec node "$DIR/vendor/workflow-kit/cli.mjs" select \
  --cooldown-state "$(sed -n 's/^STATE_DIR=//p' "$DIR/lane.env")" "$@"
