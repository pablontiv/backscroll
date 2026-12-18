#!/usr/bin/env bash
set -euo pipefail

# Cleanup can recover the reservation by run ID, even before a freeze succeeds.
lane="$DAGU_DIR"
if [[ ! -f $lane/vendor/workflow-kit/cli.mjs ]]; then
  lane="$BOOTSTRAP"
  bash "$lane/gate.sh" verify
fi

unset ISSUE_NUM
if [[ $1 == infrastructure ]]; then
  if [[ ! -f ${DAGU_DIR%/*}/reservation.json ]]; then
    issue="${SELECTED_ISSUE:-}"
    if [[ ! $issue =~ ^[1-9][0-9]*$ ]]; then issue="${REQUESTED_ISSUE:-}"; fi
    if [[ $issue =~ ^[1-9][0-9]*$ ]]; then export ISSUE_NUM="$issue"; fi
  fi
  stage="${3:-unknown}"
  if [[ $ENGINE == delivery ]]; then
    # dag.run can collapse a child's infrastructure exit to a generic failure.
    if [[ -f ${DAGU_DIR%/*}/provider-unavailable || -f ${DAGU_DIR%/*}/attempt-unavailable ]]; then
      stage="$stage attempt:69"
    fi
  fi
  set -- infrastructure --stage "$stage"
fi
exec node "$lane/vendor/workflow-kit/cli.mjs" "$ENGINE" "$@" --lane "$lane/lane.env" --lane-path "$lane"
