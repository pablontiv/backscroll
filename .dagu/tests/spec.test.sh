#!/usr/bin/env bash
set -euo pipefail
cd -- "${BASH_SOURCE[0]%/*}/../.."
bash -n .dagu/runtime/sbx
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export DAGU_HOME="$scratch/dagu"
awk 'found {print} /^---$/ {found=1}' .dagu/backscroll.yaml >"$scratch/backscroll-attempt.yaml"
cp -- .dagu/tests/backscroll-attempt.test.yaml "$scratch/"
dagu test "$scratch/backscroll-attempt.yaml"
