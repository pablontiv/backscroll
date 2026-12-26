#!/usr/bin/env bash
# Dagu consumes JSON outputs for normal candidate outcomes. Only infrastructure
# failures fail the step; base_moved and rejection are finalized by attempt finish.
set -euo pipefail

# dag.run may collapse a failed child's exit code to 1. Publish the provider
# failure only from the handler, after the step's retry policy is exhausted.
case "$1" in
  begin) rm -f -- "${DAGU_DIR%/*}/provider-unavailable" ;;
  provider-failure)
    case " $HARNESS_EXITS " in
      *':69 '*) : >"${DAGU_DIR%/*}/provider-unavailable" ;;
    esac
    exit 0
    ;;
esac

rc=0
node "$DAGU_DIR/vendor/workflow-kit/cli.mjs" attempt "$@" \
  --lane "$DAGU_DIR/lane.env" --lane-path "$DAGU_DIR" --run-id "$RUN_ID" \
  --attempt-id "$ATTEMPT_ID" --max-attempts "$MAX_ATTEMPTS" || rc=$?

# dag.run can report a generic failure instead of the child's exit code.
if [[ $rc == 69 ]]; then
  : >"${DAGU_DIR%/*}/attempt-unavailable"
fi

# Retain the latest evidence in Dagu's root artifacts UI as well as the
# authoritative per-attempt archives. Neither location is a Pi session grant.
if [[ -n ${ROOT_ARTIFACTS:-} ]]; then
  logs=()
  case "$1" in
    begin) logs=(gate.log diff.md qa.log ci.log) ;;
    inspect) logs=(gate.log diff.md) ;;
    install|gate) logs=(gate.log) ;;
    verify-qa|verify-qa-correction) logs=(qa.log) ;;
    start-ci|branch-ci|deliver) logs=(ci.log) ;;
  esac
  dir="${DAGU_DIR%/*}/attempts/$ATTEMPT_ID"
  mkdir -p -- "$ROOT_ARTIFACTS"
  for log in "${logs[@]}"; do
    if [[ -f $dir/$log ]]; then cp --remove-destination -- "$dir/$log" "$ROOT_ARTIFACTS/$log"; fi
  done
fi
# Keep the count across runs and the diagnosis across attempts.
if [[ $rc == 0 && $1 == finish ]]; then node "$DAGU_DIR/vendor/workflow-kit/cli.mjs" recover record; fi
case "$rc" in
  10|11) exit 0 ;;
  *) exit "$rc" ;;
esac
