#!/usr/bin/env bash
set -euo pipefail
cd -- "${BASH_SOURCE[0]%/*}/../.."
grep -Fxq "SANDBOX_MODE=none" .dagu/lane.env
grep -Fxq "EXPERIMENT_LIVE_HOST=false" .dagu/lane.env
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export DAGU_HOME="$scratch/dagu"
awk 'found {print} /^---$/ {found=1}' .dagu/backscroll.yaml >"$scratch/backscroll-attempt.yaml"
cp -- .dagu/tests/backscroll-attempt.test.yaml "$scratch/"
dagu test "$scratch/backscroll-attempt.yaml"
