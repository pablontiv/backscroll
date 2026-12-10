#!/usr/bin/env bash
set -euo pipefail
umask 077

# Use the checkout that supplied the DAG, never the candidate checkout.
source_dir="$REPO_ROOT/.dagu"
snapshot="$RUN_STATE/dagu"

# Reserve creates RUN_STATE. Serialize retries without another lock path.
exec {run_lock}< "$RUN_STATE"
flock -x "$run_lock"
if [[ -d "$snapshot" && ! -L "$snapshot" ]]; then
  exit 0
fi

# Stage only workflow helpers and briefs on the same filesystem as the
# destination. A failed copy must not publish a directory handlers can use.
staging="$(mktemp -d "$RUN_STATE/.dagu.XXXXXX")"
trap 'rm -rf -- "$staging"' EXIT
cp -R -- "$source_dir"/{bin,roles,*.sh} "$staging/"
mv -T -- "$staging" "$snapshot"
