#!/usr/bin/env bash
set -euo pipefail

freeze="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/freeze-dagu.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export REPO_ROOT="$tmp/host checkout" WORKTREE="$tmp/candidate" RUN_STATE="$tmp/run"
mkdir -p "$REPO_ROOT/.dagu/"{bin,roles,runtime,state,worktrees} \
  "$WORKTREE/.dagu/"{bin,roles} "$RUN_STATE" "$tmp/bin"
for path in delivery.sh bin/pi roles/impl.md; do
  printf 'host %s\n' "$path" >"$REPO_ROOT/.dagu/$path"
  printf 'candidate %s\n' "$path" >"$WORKTREE/.dagu/$path"
done
chmod +x "$REPO_ROOT/.dagu/bin/pi"
touch "$WORKTREE/.dagu/candidate-only.sh" "$REPO_ROOT/.dagu/backscroll.yaml"
for dir in runtime state worktrees; do touch "$REPO_ROOT/.dagu/$dir/not-a-helper"; done
cd -- "$WORKTREE"

# Fail after a real partial copy and check that it was never visible at the
# final path, even while the copy was in progress.
export REAL_CP="$(command -v cp)"
cat >"$tmp/bin/cp" <<'MOCK'
#!/usr/bin/env bash
set -eu
"$REAL_CP" -- "$REPO_ROOT/.dagu/delivery.sh" "${@: -1}"
[[ ! -e "$RUN_STATE/dagu" ]]
exit 42
MOCK
chmod +x "$tmp/bin/cp"
rc=0
PATH="$tmp/bin:$PATH" bash "$freeze" || rc=$?
[[ "$rc" == 42 && ! -e "$RUN_STATE/dagu" ]]
if compgen -G "$RUN_STATE/.dagu.*"; then exit 1; fi

bash "$freeze"
snapshot="$RUN_STATE/dagu"
for path in delivery.sh bin/pi roles/impl.md; do
  cmp -- "$REPO_ROOT/.dagu/$path" "$snapshot/$path"
done
[[ -x "$snapshot/bin/pi" ]]
for path in candidate-only.sh backscroll.yaml runtime state worktrees; do
  [[ ! -e "$snapshot/$path" ]]
done

# A retry must reuse the original snapshot, even after host and candidate edits.
printf 'new host helper\n' >"$REPO_ROOT/.dagu/delivery.sh"
printf 'new candidate helper\n' >"$WORKTREE/.dagu/delivery.sh"
bash "$freeze"
grep -Fxq 'host delivery.sh' "$snapshot/delivery.sh"
printf 'Delivery workflow snapshot checks passed.\n'
