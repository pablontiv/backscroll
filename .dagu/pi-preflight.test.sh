#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 XDG_CONFIG_HOME="$scratch"
export REPO_ROOT="$scratch/source" BASE=main WORKTREE_BRANCH=backscroll/test
export SESSIONS="$scratch/sessions"
export PI_TRACE="$scratch/pi-trace"
git init --quiet --template= --initial-branch="$BASE" "$REPO_ROOT"
git -C "$REPO_ROOT" config user.name 'Preflight Test'
git -C "$REPO_ROOT" config user.email test@example.invalid
git -C "$REPO_ROOT" commit --quiet --allow-empty -m base
git -C "$REPO_ROOT" remote add origin "$REPO_ROOT"
BASE_COMMIT=$(git -C "$REPO_ROOT" rev-parse HEAD)
export BASE_COMMIT

# Simulate an activated launcher or a missing launcher without nesting sbx.
mkdir "$scratch/bin"
cat >"$scratch/bin/sbx" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$PWD" == "$WORKTREE" && "$2" == -- ]]
case "$1" in agent-dev|agent-ro) ;; *) exit 64 ;; esac
if [[ "$3" == pi ]]; then
  [[ $# == 4 && "$4" == --version ]]
  printf '%s\n' "$1" >>"$PI_TRACE"
  if [[ "$1" == "$FAIL_PROFILE" ]]; then exit 127; fi
else
  [[ "$3" == env && "$4" == GIT_CONFIG_GLOBAL=/dev/null && "$5" == git ]]
  shift 2
  exec "$@"
fi
MOCK
chmod +x "$scratch/bin/sbx"
export PATH="$scratch/bin:$PATH"

for profile in none agent-dev agent-ro; do
  export WORKTREE="$scratch/checkout-$profile" FAIL_PROFILE="$profile"
  : >"$PI_TRACE"
  DAGU_OUTPUT_FILE="$scratch/base-output" bash "$script_dir/delivery.sh" fetch
  grep -Fxq "base_commit=$BASE_COMMIT" "$scratch/base-output"
  [[ -d "$WORKTREE/.git" && ! -e "$WORKTREE/.git/objects/info/alternates" ]]
  rc=0
  bash "$script_dir/delivery.sh" prepare >"$scratch/output" 2>&1 || rc=$?
  expected=$'agent-dev\nagent-ro'
  if [[ "$profile" == agent-dev ]]; then expected=agent-dev; fi
  [[ $(<"$PI_TRACE") == "$expected" ]]
  if [[ "$profile" == none ]]; then
    [[ "$rc" == 0 ]]
    [[ -d "$SESSIONS/implement" && -d "$SESSIONS/experiment" && -d "$SESSIONS/qa" ]]
    [[ $(git -C "$WORKTREE" rev-parse HEAD) == "$BASE_COMMIT" ]]
  else
    [[ "$rc" == 69 ]]
    grep -Fq "sbx $profile -- pi --version failed (exit 127)." "$scratch/output"
  fi
done

printf 'Pi preflight checks passed\n'
