#!/usr/bin/env bash
# The kit runs this hook with the candidate as its working directory.
# Exit 10 rejects the candidate; 69 reports a missing prerequisite.
set -euo pipefail
checks() {
  __CHECK__
}
# A subshell tested by || or if would ignore set -e.
set +e
(set -e; checks)
rc=$?
case "$rc" in
  0|69|75) exit "$rc" ;;
  126|127) exit 69 ;;
  *) exit 10 ;;
esac
