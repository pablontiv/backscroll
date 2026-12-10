#!/usr/bin/env bash
set -euo pipefail
# The kit skips gate-code for workflow-only candidates. Build their binary
# after inspect so the experiment and QA still use the validated candidate.
if [[ $1 == install && $TOUCHES_CODE == false ]]; then
  exec bash "$LANE_PATH/hooks/gate-code.sh" build
fi
