#!/usr/bin/env bash
set -euo pipefail
lane="$(cd -- "${BASH_SOURCE[0]%/*}/.." && pwd)"
scratch="$(mktemp -d)"
trap 'chmod -R u+rwX -- "$scratch"; rm -rf -- "$scratch"' EXIT
export LANE_PATH="$lane" RUN_STATE="$scratch/run" ATTEMPT_DIR="$scratch/run/attempt"
export SESSIONS="$scratch/pi" HARNESS_ARTIFACT="$scratch/qa.log" QA_VERDICT="VERDICT: PASS"
export TMPDIR="$scratch/tmp" TOUCHES_CODE=false REVALIDATE=false
mkdir -p "$TMPDIR" "$scratch/bin" "$ATTEMPT_DIR" "$SESSIONS"/{experiment_author,qa}
export PATH="$scratch/bin:$PATH"
git init -q --initial-branch=main "$scratch/repo"
cd -- "$scratch/repo"

expect_status() {
  local expected="$1" actual=0
  shift
  "$@" || actual=$?
  [[ $actual == "$expected" ]] || { printf 'Expected %s, got %s: %s\n' "$expected" "$actual" "$*" >&2; exit 1; }
}
qa() { bash "$lane/hooks/qa-verify.sh" verify-qa; }
printf '%s\n' 'VERDICT: PASS' >"$HARNESS_ARTIFACT"
expect_status 10 qa
printf '%s\n' 'BINARY EVIDENCE: ./backscroll status exited 0' 'VERDICT: PASS' >"$HARNESS_ARTIFACT"
expect_status 0 qa
printf '%s\n' 'VERDICT: FAIL' >>"$HARNESS_ARTIFACT"
expect_status 10 qa
QA_VERDICT="VERDICT: FAIL" expect_status 0 qa

cat >"$scratch/bin/go" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [[ "$1 $2" == "env CC" ]]; then echo true; exit 0; fi
[[ "$1 $2" == "build -o" ]]
printf '#!/usr/bin/env bash\nprintf "fixture candidate\\n"\n' >"$3"
chmod +x "$3"
MOCK
cat >"$scratch/bin/sbx" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$1 $2" == "agent-exp --" && -z $(ls -A) ]]
shift 2
exec "$@"
MOCK
chmod +x "$scratch/bin/"*
bash "$lane/hooks/install.sh" install
cmp "$RUN_STATE/bin/backscroll" "$SESSIONS/qa/backscroll"
author="$SESSIONS/experiment_author"
experiment() { bash "$lane/hooks/experiment.sh" "$@"; }
[[ $(experiment plan) == author ]]
expect_status 10 experiment experiment
grep -Fq 'missing or empty' "$author/experiment.log"
printf '%s\n' 'if then' >"$author/experiment.sh"
expect_status 10 experiment experiment
grep -Fq 'bash -n' "$author/experiment.log"
printf '%s\n' '#!/bin/bash' 'true' >"$author/experiment.sh"
expect_status 10 experiment experiment
grep -Fq 'hardcoded /bin/bash' "$author/experiment.log"
cat >"$author/experiment.sh" <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
[[ $HOME == "$EXPERIMENT_DIR/home" && $XDG_CONFIG_HOME == "$EXPERIMENT_DIR/xdg" ]]
[[ $BACKSCROLL_CONFIG_DIR == "$EXPERIMENT_DIR/config" && $BACKSCROLL_DATABASE_PATH == "$EXPERIMENT_DIR/index.db" ]]
[[ $BACKSCROLL_BIN == "$EXPERIMENT_DIR/backscroll" && $EXPERIMENT_IDLE_SECONDS == 120 ]]
[[ ! -v BACKSCROLL_SESSION_DIRS && ! -v BACKSCROLL_INPUTS_SOURCE_DIR ]]
[[ $("$BACKSCROLL_BIN") == 'fixture candidate' ]]
mkdir "$HOME/readonly"
chmod 000 "$HOME/readonly"
printf 'passing fixture assertion\n' >&2
SCRIPT
expect_status 0 experiment experiment-retry >"$scratch/output" 2>"$scratch/stderr"
grep -Fq 'passing fixture assertion' "$scratch/output"
grep -Fq 'passing fixture assertion' "$scratch/stderr"
cmp "$ATTEMPT_DIR/experiment.sh" "$RUN_STATE/prior-experiment.sh"
[[ -z $(ls -A "$TMPDIR") ]]
[[ $(REVALIDATE=true experiment plan) == reuse ]]
cmp "$ATTEMPT_DIR/experiment.sh" "$author/experiment.sh"

[[ $(experiment plan) == author ]]
printf 'printf "candidate failure\\n"; exit 2\n' >"$author/experiment.sh"
expect_status 10 experiment experiment
printf 'Synthetic candidate violates the observed assertion.\n' >"$author/rejection.txt"
expect_status 10 experiment experiment-retry

[[ $(experiment plan) == author ]]
printf 'printf "initial assertion failed\\n"; exit 2\n' >"$author/experiment.sh"
expect_status 10 experiment experiment
grep -Fq 'initial assertion failed' "$author/experiment.log"
expect_status 69 experiment experiment-retry
printf 'printf "repaired assertion still failed\\n"; exit 3\n' >"$author/experiment.sh"
expect_status 10 experiment experiment-retry >"$scratch/output"
grep -Fq 'repaired assertion still failed' "$scratch/output"
grep -Fq 'repaired assertion still failed' "$author/experiment.log"

printf '%s\n' 'if then' >"$author/experiment.sh"
expect_status 10 experiment experiment-retry >"$scratch/output"
grep -Fq 'failed bash -n syntax validation' "$scratch/output"
