#!/usr/bin/env bash
# Dagu consumes JSON outputs for normal candidate outcomes. Only infrastructure
# failures fail the step; base_moved and rejection are finalized by attempt finish.
set -euo pipefail
args=("$@")
if [[ $1 == verify-impl ]]; then
  args+=(--impl-exit-code "$IMPL_EXIT_CODE")
fi
rc=0
node "$DAGU_DIR/vendor/workflow-kit/cli.mjs" attempt "${args[@]}" \
  --lane "$DAGU_DIR/lane.env" --lane-path "$DAGU_DIR" --run-id "$RUN_ID" \
  --attempt-id "$ATTEMPT_ID" --max-attempts "$MAX_ATTEMPTS" || rc=$?

# Retain the latest evidence in Dagu's root artifacts UI as well as the
# authoritative per-attempt archives. Neither location is a Pi session grant.
if [[ -n ${ROOT_ARTIFACTS:-} ]]; then
  logs=()
  case "$1" in
    begin) logs=(gate.log diff.md qa.log ci.log experiment.log) ;;
    inspect) logs=(gate.log diff.md) ;;
    install|gate) logs=(gate.log) ;;
    experiment|experiment-retry) logs=(experiment.sh experiment.log experiment-evidence.json) ;;
    verify-qa) logs=(qa.log) ;;
    deliver) logs=(ci.log) ;;
  esac
  dir="${DAGU_DIR%/*}/attempts/$ATTEMPT_ID"
  mkdir -p -- "$ROOT_ARTIFACTS"
  if [[ $1 == begin ]]; then rm -f -- "$ROOT_ARTIFACTS"/{experiment.sh,experiment-evidence.json}; fi
  for log in "${logs[@]}"; do
    if [[ $log == experiment.sh && ! -f $dir/$log ]]; then rm -f -- "$ROOT_ARTIFACTS/$log"; fi
    if [[ -f $dir/$log ]]; then cp --remove-destination -- "$dir/$log" "$ROOT_ARTIFACTS/$log"; fi
  done
fi
# Keep the count across runs and the diagnosis across attempts.
if [[ $rc == 0 && $1 == finish ]]; then node "$DAGU_DIR/vendor/workflow-kit/cli.mjs" recover record; fi
case "$rc" in
  10|11) exit 0 ;;
  *) exit "$rc" ;;
esac
