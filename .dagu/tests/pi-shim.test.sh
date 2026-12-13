#!/usr/bin/env bash
set -euo pipefail

bin="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../vendor/workflow-kit/bin" && pwd -P)"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
ln -s "$bin" "$scratch/shim-alias"

cat >"$scratch/pi" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ ! -v DAGU_OUTPUT_FILE && ! -v DAG_RUN_LOG_FILE && ! -v DAG_RUN_STEP_NAME ]]
[[ "$(command -v pi)" == "$0" ]]
if [[ "${PI_FIXTURE_CONTEXT:-}" == explicit ]]; then
  [[ "$#" == 5 && "$1" == -nc ]]
else
  [[ "$#" == 5 && "$1" == --no-context-files ]]
fi
shift
[[ "$1" == -p && "$3" == --session-dir ]]
[[ "$2" == $'prompt with spaces\nand a newline' && "$4" == "$SESSION_DIR" ]]
printf '%s\n' 'host Pi invoked'
exit "${PI_FIXTURE_STATUS:-0}"
MOCK
chmod +x "$scratch/pi"
export SESSION_DIR="$scratch/session with spaces"
export PATH="$bin:$scratch/shim-alias:$scratch:$PATH"
export DAGU_OUTPUT_FILE=output DAG_RUN_LOG_FILE=log DAG_RUN_STEP_NAME=step
args=(-p $'prompt with spaces\nand a newline' --session-dir "$SESSION_DIR")

[[ $(SANDBOX_MODE=none pi "${args[@]}") == 'host Pi invoked' ]]
[[ $(env -u SANDBOX_MODE pi "${args[@]}") == 'host Pi invoked' ]]

# The shim isolates Pi from context files unless the caller already opted out.
[[ $(SANDBOX_MODE=none PI_FIXTURE_CONTEXT=explicit pi -nc "${args[@]}") == 'host Pi invoked' ]]

rc=0
SANDBOX_MODE=none PI_FIXTURE_STATUS=42 pi "${args[@]}" >/dev/null || rc=$?
[[ "$rc" == 42 ]]

printf 'Pi shim checks passed\n'
