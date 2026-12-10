#!/usr/bin/env bash
set -euo pipefail
[[ $QA_VERDICT == 'VERDICT: PASS' ]] || exit 0
if ! awk '/^BINARY EVIDENCE: [^[:space:]]/ {evidence=1}
          /^VERDICT:/ {count++} NF {last=$0}
          END {sub(/\r$/, "", last); exit !(evidence && count == 1 && last == "VERDICT: PASS")}' "$HARNESS_ARTIFACT"; then
  echo 'QA did not report binary evidence and a single final VERDICT: PASS.'
  exit 10
fi
