#!/usr/bin/env bash
set -euo pipefail

case ${ENGINE:?}:${1:-} in
  delivery:cleanup|experiment:cleanup|experiment:notify) ;;
  *) exit 64 ;;
esac

# Handlers must work before a snapshot exists and without any step outputs.
# Use the frozen kit when possible. Cleanup recovers the reservation by run ID.
lane="$DAGU_DIR"
if [[ ! -f $lane/vendor/workflow-kit/cli.mjs ]]; then
  lane="$BOOTSTRAP"
  bash "$lane/gate.sh" verify
fi
unset ISSUE_NUM
if [[ -f $lane/t3-env.sh ]]; then
  source "$lane/t3-env.sh"
elif [[ -f $BOOTSTRAP/t3-env.sh ]]; then
  source "$BOOTSTRAP/t3-env.sh"
fi
exec node "$lane/vendor/workflow-kit/cli.mjs" "$ENGINE" "$@" --lane "$lane/lane.env" --lane-path "$lane"
