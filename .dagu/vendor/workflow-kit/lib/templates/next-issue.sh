#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd -- "$(dirname -- "$(realpath -e -- "${BASH_SOURCE[0]}")")" && pwd)"
kit="$DIR/vendor/workflow-kit/cli.mjs"
bash "$DIR/gate.sh" verify

if [[ $# == 1 && ( $1 == --policy-version || $1 == --kit-upgrade-version ) ]]; then
  exec node "$kit" select "$@"
fi

export GH_REPO="${GH_REPO:-__GH_REPO__}"
mode=delivery
args=("$@")
for (( i=0; i<${#args[@]}; i++ )); do
  case "${args[i]}" in
    --) break ;;
    --mode) mode="${args[i+1]:-}"; i=$(( i + 1 )) ;;
    --mode=*) mode="${args[i]#--mode=}" ;;
  esac
done
if [[ $mode == delivery ]]; then
  args=(--cooldown-state "$DIR/state" "${args[@]}")
fi
exec node "$kit" select "${args[@]}"
