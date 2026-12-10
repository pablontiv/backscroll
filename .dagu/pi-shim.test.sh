#!/usr/bin/env bash
set -euo pipefail

bin="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/bin" && pwd -P)"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
ln -s "$bin" "$scratch/shim-alias"

# Stand in for sbx without attempting to nest a sandbox or invoke real Pi.
cat >"$scratch/sbx" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ ! -v DAGU_OUTPUT_FILE && ! -v DAG_RUN_LOG_FILE && ! -v DAG_RUN_STEP_NAME ]]
[[ ! -v BACKSCROLL_PI_PROFILE ]]
[[ -z $(command -v pi) || ! $(command -v pi) -ef "$SHIM" ]]
[[ "$#" == 7 && "$2" == -- && "$3" == pi && "$4" == -p ]]
[[ "$5" == $'prompt with spaces\nand a newline' ]]
[[ "$6" == --session-dir && "$7" == "$SESSION_DIR" ]]
printf '%s\n' "$1"
MOCK
chmod +x "$scratch/sbx"
export SHIM="$bin/pi" SESSION_DIR="$scratch/session with spaces"
export PATH="$bin:$scratch/shim-alias:$scratch:$PATH"
export DAGU_OUTPUT_FILE=output DAG_RUN_LOG_FILE=log DAG_RUN_STEP_NAME=step

for profile in agent-dev agent-ro; do
  actual=$(BACKSCROLL_PI_PROFILE="$profile" pi -p $'prompt with spaces\nand a newline' --session-dir "$SESSION_DIR")
  [[ "$actual" == "$profile" ]]
done

for profile in '' agent-exp; do
  rc=0
  BACKSCROLL_PI_PROFILE="$profile" pi --version 2>"$scratch/error" || rc=$?
  [[ "$rc" == 64 ]]
  grep -q 'BACKSCROLL_PI_PROFILE must be agent-dev or agent-ro' "$scratch/error"
done

printf 'Pi shim checks passed\n'
