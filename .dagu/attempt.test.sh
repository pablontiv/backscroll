#!/usr/bin/env bash
set -euo pipefail

script="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/attempt.sh"
tmp="$(mktemp -d)"
trap 'chmod -R u+rwX -- "$tmp" 2>/dev/null || true; rm -rf -- "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 XDG_CONFIG_HOME="$tmp/xdg"
export WORKTREE_BRANCH=backscroll/test BASE=main GH_REPO=pablontiv/backscroll ISSUE_NUM=16 ISSUE_TITLE=fixture
export RUN_STATE="$tmp/state" ARTIFACTS="$tmp/artifacts" MAX_ATTEMPTS=3
mkdir "$RUN_STATE" "$ARTIFACTS" "$tmp/bin"
git init --quiet --bare --initial-branch=main "$tmp/remote"
git init --quiet --initial-branch=main "$tmp/repository"
cd "$tmp/repository"
git config user.name 'Delivery Test'
git config user.email test@example.invalid
git commit --quiet --allow-empty -m base
base="$(git rev-parse HEAD)"
git remote add origin "$tmp/remote"
git push --quiet origin main
git switch --quiet -c "$WORKTREE_BRANCH"
git commit --quiet --allow-empty -m candidate
HEAD_SHA="$(git rev-parse HEAD)"
export HEAD_SHA
touch "$ARTIFACTS"/{gate.log,qa.log,diff.md,ci.log}
printf 'https://example.invalid/pr/1\n' > "$RUN_STATE/pr.url"

# Completed GitHub Actions checks from PR #236. Add a neutral check to cover
# both allowed conclusions alongside the protected candidate.
PR_CHECKS="$(jq -cn '
  def check($conclusion): {__typename: "CheckRun", name: ., status: "COMPLETED", conclusion: $conclusion};
  (["ci / Test & Build", "Race (command)", "Race (storage)", "Race (runtime)",
    "gitleaks / Secret scanning", "candidate"] | map(check("SUCCESS"))) +
  (["ci / Tidy", "ci / Lint", "ci / Vulnerability check",
    "Native durability (${{ matrix.os }})", "Skill install (${{ matrix.os }})", "release"]
    | map(check("SKIPPED"))) +
  ["Optional check" | check("NEUTRAL")]
')"
export PR_CHECKS

# Mock only GitHub and polling delay. Branch push uses a real local bare repo.
cat > "$tmp/bin/sleep" <<'MOCK'
#!/usr/bin/env bash
exit 0
MOCK
cat > "$tmp/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1 $2" in
  'pr view')
    state=OPEN head="$HEAD_SHA" rollup='[]'
    if [[ "$5" == state,headRefOid,mergeStateStatus,statusCheckRollup ]]; then
      polls="$(cat "$ATTEMPT_DIR/polls" 2>/dev/null || echo 0)"
      polls=$((polls + 1))
      printf '%s\n' "$polls" >"$ATTEMPT_DIR/polls"
      candidate='{"__typename":"CheckRun","name":"candidate","status":"COMPLETED","conclusion":"SUCCESS"}'
      external='{"__typename":"StatusContext","context":"external","state":"PENDING","targetUrl":"https://example.invalid/details"}'
      case "$SCENARIO:$polls" in
        pass:1) ;;
        pass:2) rollup="[$candidate,$external]" ;;
        pass:3)
          rollup="$(jq -c --argjson external "${external/PENDING/SUCCESS}" '. + [$external]' <<< "$PR_CHECKS")"
          ;;
        pass:4) [[ -f "$ATTEMPT_DIR/merge-command" ]]; state=MERGED ;;
        fail:1) rollup="[$candidate,${external/PENDING/FAILURE}]" ;;
        failed_check:1)
          rollup="$(jq -c 'map(if .name == "ci / Test & Build" then .conclusion = "FAILURE" else . end)' <<< "$PR_CHECKS")"
          ;;
        skipped_candidate:1)
          rollup="$(jq -c 'map(if .name == "candidate" then .conclusion = "SKIPPED" else . end)' <<< "$PR_CHECKS")"
          ;;
        wrong_head:1) head=another-sha ;;
        *) exit 90 ;;
      esac
    fi
    jq -cn --arg state "$state" --arg head "$head" --argjson rollup "$rollup" \
      '{state:$state,headRefOid:$head,mergeStateStatus:"CLEAN",statusCheckRollup:$rollup}'
    ;;
  'pr merge')
    [[ "$SCENARIO" == pass && $(cat "$ATTEMPT_DIR/polls") == 3 ]]
    [[ "$4 $5 $6 $7" == "--squash --delete-branch --match-head-commit $HEAD_SHA" ]]
    touch "$ATTEMPT_DIR/merge-command"
    ;;
  'run list') echo 123 ;;
  'run view')
    [[ "$3" == 123 && "$6" == --log-failed ]]
    echo 'simulated failed workflow log'
    ;;
  *) exit 91 ;;
esac
MOCK
chmod +x "$tmp/bin/"*
export PATH="$tmp/bin:$PATH"

for scenario in pass fail failed_check skipped_candidate wrong_head; do
  export SCENARIO="$scenario" ATTEMPT_DIR="$tmp/$scenario"
  mkdir "$ATTEMPT_DIR"
  printf '%s\n' "$HEAD_SHA" >"$ATTEMPT_DIR/candidate"
  printf '%s\n' "$base" >"$ATTEMPT_DIR/base"
  printf '1\n' >"$RUN_STATE/count"
  case "$scenario" in
    pass)
      bash "$script" deliver
      [[ -f "$ATTEMPT_DIR/merged" ]]
      bash "$script" finish | jq -e '.outcome == "pass"'
      ;;
    fail)
      bash "$script" deliver
      [[ $(cat "$ATTEMPT_DIR/stage") == ci ]]
      grep -Fq 'simulated failed workflow log' "$ATTEMPT_DIR/diagnostics"
      grep -Fq 'https://example.invalid/details' "$ATTEMPT_DIR/diagnostics"
      bash "$script" finish | jq -e '.outcome == "retry"'
      printf '3\n' >"$RUN_STATE/count"
      bash "$script" finish | jq -e '.outcome == "exhausted"'
      ;;
    failed_check|skipped_candidate)
      bash "$script" deliver
      [[ $(cat "$ATTEMPT_DIR/stage") == ci && ! -e "$ATTEMPT_DIR/merge-command" ]]
      if [[ "$scenario" == failed_check ]]; then
        failed_name='ci / Test & Build' failed_conclusion=FAILURE
      else
        failed_name=candidate failed_conclusion=SKIPPED
      fi
      jq -e --arg name "$failed_name" --arg conclusion "$failed_conclusion" \
        'length == 1 and .[0].name == $name and .[0].conclusion == $conclusion' \
        < <(sed -n '/^\[$/,/^\]$/p' "$ATTEMPT_DIR/diagnostics")
      bash "$script" finish | jq -e '.outcome == "retry"'
      ;;
    wrong_head)
      if bash "$script" deliver; then exit 1; fi
      [[ ! -e "$ATTEMPT_DIR/merged" && ! -e "$ATTEMPT_DIR/stage" ]]
      ;;
  esac
done
export ATTEMPT_DIR="$tmp/gate-failure" DAGU_DIR="$tmp/helpers"
export SESSIONS="$tmp/sessions" TOUCHES_CODE=true TOUCHES_DAGU=false
mkdir -p "$DAGU_DIR" "$ATTEMPT_DIR"
printf '%s\n' "$base" > "$ATTEMPT_DIR/base"
printf '1\n' > "$RUN_STATE/count"
printf '#!/usr/bin/env bash\necho fixture-gate-failure\nexit 10\n' > "$DAGU_DIR/gate.sh"
bash "$script" gate | jq -e '.passed == false'
[[ $(cat "$ATTEMPT_DIR/stage") == gate ]]
grep -Fq fixture-gate-failure "$ATTEMPT_DIR/diagnostics"
bash "$script" finish | jq -e '.outcome == "retry"'

export ATTEMPT_DIR="$tmp/qa-failure" QA_STDOUT="$tmp/qa.log"
mkdir "$ATTEMPT_DIR"
printf '%s\n' "$HEAD_SHA" > "$ATTEMPT_DIR/candidate"
printf 'VERDICT: PASS\n' > "$QA_STDOUT"
bash "$script" verify | jq -e '.passed == false'
[[ $(cat "$ATTEMPT_DIR/stage") == verify_qa ]]
bash "$script" finish | jq -e '.outcome == "retry"'

# Skipped QA without an upstream rejection is infrastructure, not a retry.
export ATTEMPT_DIR="$tmp/skipped-qa"
mkdir "$ATTEMPT_DIR"
rm -- "$RUN_STATE/stage" "$RUN_STATE/diagnostics"
rc=0
bash "$script" finish >"$ATTEMPT_DIR/finish.json" 2>"$ATTEMPT_DIR/finish.log" || rc=$?
[[ "$rc" == 1 && ! -s "$ATTEMPT_DIR/finish.json" && ! -e "$ATTEMPT_DIR/stage" ]]
[[ ! -e "$RUN_STATE/stage" && ! -e "$RUN_STATE/diagnostics" ]]
grep -Fq 'Delivery infrastructure error: no recorded rejection or merge.' "$ATTEMPT_DIR/finish.log"

# Only mock the sandbox boundary. Run the actual supervisor and use real
# sleeps inside the fixture scripts (the GitHub polling stub must not apply).
export SANDBOX_PATH="${PATH#"$tmp/bin:"}"
real_sleep="$(PATH="$SANDBOX_PATH" command -v sleep)"
cat > "$tmp/bin/sbx" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$1 $2" == 'agent-exp --' ]]
[[ "$PWD" == "$RUN_STATE"/experiment-launch.* ]]
[[ -z "$(ls -A)" ]]
printf 'sandbox launched\n' >>"$ATTEMPT_DIR/launches"
if [[ "$EXPERIMENT_CASE" == infrastructure ]]; then
  cat >/dev/null
  echo 'sandbox startup failed' >&2
  exit 125
fi
shift 2
export TMPDIR="$SANDBOX_TMPDIR" PATH="$SANDBOX_PATH"
exec "$@"
MOCK
chmod +x "$tmp/bin/sbx"
export SANDBOX_TMPDIR="$tmp/sandbox"
export BACKSCROLL_SESSION_DIRS="$tmp/host-sessions" BACKSCROLL_INPUTS_SOURCE_DIR="$tmp/host-inputs"
mkdir -p "$SANDBOX_TMPDIR" "$RUN_STATE/bin" "$SESSIONS/experiment" "$SESSIONS/qa"
mkdir -p "$DAGU_DIR/roles" "$DAGU_DIR/bin"
cp "${script%/*}/bin/experiment-watchdog.py" "$DAGU_DIR/bin/"
touch "$ARTIFACTS/issue.txt" "$DAGU_DIR/roles/impl.md"
cat > "$RUN_STATE/bin/backscroll" <<'BINARY'
#!/usr/bin/env bash
case "$1" in
  status) echo 'candidate binary executed' ;;
  stall)
    printf 'last visible output before stall'
    if [[ "$EXPERIMENT_CASE" == closed ]]; then exec >/dev/null 2>&1; fi
    sleep 8
    ;;
  *) exit 2 ;;
esac
BINARY
chmod +x "$RUN_STATE/bin/backscroll"
cat > "$tmp/experiment.sh" <<'EXPERIMENT'
#!/usr/bin/env bash
set -euo pipefail
[[ "$PWD" == "$EXPERIMENT_DIR" && "$PWD" == "$TMPDIR"/backscroll-exp.* ]]
[[ "$HOME" == "$PWD/home" && "$XDG_CONFIG_HOME" == "$PWD/xdg" ]]
[[ "$BACKSCROLL_CONFIG_DIR" == "$PWD/config" && "$BACKSCROLL_DATABASE_PATH" == "$PWD/index.db" ]]
[[ ! -v BACKSCROLL_SESSION_DIRS && ! -v BACKSCROLL_INPUTS_SOURCE_DIR ]]
[[ "$BACKSCROLL_BIN" == "$PWD/backscroll" ]]
./backscroll status
echo 'experiment stderr' >&2
EXPERIMENT

export EXPERIMENT_IDLE_SECONDS=2
for scenario in pass readonly_pass readonly_fail progress idle closed repair missing empty syntax shebang helper bad_verdict unresolved missing_verdict infrastructure; do
  export EXPERIMENT_CASE="$scenario" ATTEMPT_DIR="$tmp/experiment-$scenario" SESSIONS="$tmp/sessions-$scenario"
  printf '0\n' >"$RUN_STATE/count"
  bash "$script" begin | jq -e '.implement == true'
  harness="$SESSIONS/experiment/experiment.sh"
  verdict="$SESSIONS/experiment/experiment-verdict.txt"
  case "$scenario" in
    missing) ;;
    empty) touch "$SESSIONS/experiment/experiment.sh" ;;
    *)
      cp "$tmp/experiment.sh" "$SESSIONS/experiment/experiment.sh"
      case "$scenario" in
        readonly_pass|readonly_fail)
          cat >>"$harness" <<'EXPERIMENT'
skill_dir="$EXPERIMENT_DIR/home/skill"
mkdir "$skill_dir"
printf 'installed skill\n' >"$skill_dir/SKILL.md"
chmod 444 "$skill_dir/SKILL.md"
chmod 555 "$skill_dir"
if [[ "$EXPERIMENT_CASE" == readonly_fail ]]; then exit 3; fi
exit 0
EXPERIMENT
          ;;
        progress)
          # No newlines during progress, and elapsed time exceeds the window.
          cat >>"$SESSIONS/experiment/experiment.sh" <<'EXPERIMENT'
for (( i = 0; i < 6; i++ )); do
  printf '%s' "$i" >&2
  sleep 0.5
done
printf ' done\n'
EXPERIMENT
          ;;
        idle|closed)
          cat >>"$SESSIONS/experiment/experiment.sh" <<'EXPERIMENT'
if [[ "$EXPERIMENT_CASE" == closed ]]; then exec ./backscroll stall; fi
./backscroll stall
printf '\nshould not reach here\n'
EXPERIMENT
          ;;
        repair)
          cat >>"$harness" <<'EXPERIMENT'
mkdir -p big/sessions/{base,big}
touch big/sessions/{base,big}/sample
count=0
for path in "$PWD"/big/sessions/*/*; do
  if [[ "$path" == */big/* ]]; then count=$((count + 1)); fi
done
printf 'bulk partition count: %s (expected 1)\n' "$count"
[[ "$count" == 1 ]]
EXPERIMENT
          ;;
        unresolved|missing_verdict)
          printf 'echo fixture-assertion-failed >&2\nexit 3\n' >>"$harness"
          ;;
        syntax|bad_verdict)
          printf 'if then\n' >>"$harness"
          ;;
        shebang)
          { printf '#!/bin/bash\n'; tail -n +2 "$tmp/experiment.sh"; } >"$harness"
          ;;
        helper)
          cat >>"$harness" <<'EXPERIMENT'
cat >helper.sh <<'HELPER'
#!/bin/bash -e
true
HELPER
EXPERIMENT
          ;;
      esac
      ;;
  esac
  output="$ATTEMPT_DIR/stdout"
  live_log="$ATTEMPT_DIR/stderr"
  rc=0
  if [[ "$scenario" == idle ]]; then
    bash "$script" experiment >"$output" 2>"$live_log" &
    experiment_pid=$!
    streamed=false
    for (( i = 0; i < 150; i++ )); do
      if grep -Fxq 'last visible output before stall' "$live_log" &&
        grep -Fxq 'last visible output before stall' "$ARTIFACTS/experiment.log" && [[ ! -s "$output" ]] &&
        ! grep -Fq 'Experiment inactivity' "$live_log"; then
        streamed=true
        break
      fi
      if ! kill -0 "$experiment_pid" 2>/dev/null; then break; fi
      "$real_sleep" 0.02
    done
    wait "$experiment_pid" || rc=$?
    [[ "$streamed" == true ]]
  else
    bash "$script" experiment >"$output" 2>"$live_log" || rc=$?
  fi
  if [[ "$scenario" == infrastructure ]]; then
    [[ "$rc" == 125 && ! -s "$output" && ! -e "$ATTEMPT_DIR/stage" ]]
    grep -Fq 'sandbox startup failed' "$live_log"
    continue
  fi
  if [[ "$rc" != 0 ]]; then
    printf 'Scenario %s: expected exit 0, got %s\n' "$scenario" "$rc" >&2
    cat "$live_log" >&2
    exit 1
  fi
  if [[ "$scenario" == readonly_* && -n "$(ls -A -- "$SANDBOX_TMPDIR")" ]]; then
    printf 'Scenario %s: sandbox scratch directory was not removed\n' "$scenario" >&2
    cat "$live_log" >&2
    exit 1
  fi
  export EXPERIMENT_STATUS
  EXPERIMENT_STATUS="$(jq -er .status "$output")"
  if [[ "$scenario" == pass || "$scenario" == readonly_pass || "$scenario" == progress ]]; then
    [[ "$EXPERIMENT_STATUS" == passed ]]
    bash "$script" resolve_experiment | jq -e '.passed == true'
    cmp "$ARTIFACTS/experiment.log" "$live_log"
    [[ ! -e "$ATTEMPT_DIR/stage" ]]
    cmp "$SESSIONS/experiment/experiment.sh" "$ARTIFACTS/experiment.sh"
    cmp "$ARTIFACTS/experiment.sh" "$SESSIONS/qa/experiment.sh"
    cmp "$ARTIFACTS/experiment.log" "$SESSIONS/qa/experiment.log"
    grep -Fxq 'candidate binary executed' "$ARTIFACTS/experiment.log"
    grep -Fxq 'experiment stderr' "$ARTIFACTS/experiment.log"
    if [[ "$scenario" == progress ]]; then
      grep -Fxq '012345 done' "$live_log"
      ! grep -Fq 'Experiment inactivity' "$live_log" || exit 1
    fi
  else
    initial="$ATTEMPT_DIR/experiment-initial"
    [[ ! -e "$ATTEMPT_DIR/stage" && ! -e "$SESSIONS/qa/experiment.log" ]]
    cmp "$initial/experiment.log" "$live_log"
    cmp "$initial/experiment.log" "$SESSIONS/experiment/experiment.log"
    case "$scenario" in
      readonly_fail|idle|closed|repair|unresolved|missing_verdict)
        [[ "$EXPERIMENT_STATUS" == failed ]]
        cmp "$initial/experiment.sh" "$harness"
        grep -Fxq 'candidate binary executed' "$live_log"
        ;;
      *)
        [[ "$EXPERIMENT_STATUS" == preflight_failed && ! -e "$ATTEMPT_DIR/launches" ]]
        grep -Fq 'Experiment script defect:' "$live_log"
        if grep -Fq 'candidate binary executed' "$live_log"; then exit 1; fi
        case "$scenario" in
          syntax|bad_verdict) grep -Fq 'failed bash -n syntax validation' "$live_log" ;;
          shebang|helper) grep -Fq 'hardcoded /bin/bash shebang' "$live_log" ;;
          missing|empty) grep -Fq 'experiment.sh is missing or empty' "$live_log" ;;
        esac
        ;;
    esac
    case "$scenario" in
      readonly_fail)
        grep -Fxq 'Experiment script exited 3.' "$live_log"
        ;;
      idle|closed)
        printf 'CANDIDATE_FAILURE\nThe command stalled after printing its partial result.\n' >"$verdict"
        bash "$script" resolve_experiment | jq -e '.passed == false'
        [[ $(cat "$ATTEMPT_DIR/stage") == experiment ]]
        bash "$script" finish | jq -e '.outcome == "retry"'
        grep -Fq 'The command stalled' "$RUN_STATE/diagnostics"
        grep -Fxq 'last visible output before stall' "$RUN_STATE/diagnostics"
        grep -Fxq 'Experiment inactivity: no output for 2s; terminated.' "$RUN_STATE/diagnostics"
        ! grep -Fq 'should not reach here' "$live_log" || exit 1
        [[ $(cat "$RUN_STATE/count") == 1 ]]
        retry_dir="$ATTEMPT_DIR/retry"
        ATTEMPT_DIR="$retry_dir" bash "$script" begin | jq -e '.implement == true'
        cmp "$initial/experiment.sh" "$harness"
        cmp "$initial/experiment.log" "$SESSIONS/experiment/experiment.log"
        [[ $(cat "$RUN_STATE/count") == 2 && ! -e "$verdict" ]]
        grep -Fq 'Confirmed sandbox experiment candidate failure' "$retry_dir/implementation.md"
        ;;
      bad_verdict|unresolved|missing_verdict)
        case "$scenario" in
          bad_verdict) printf 'CANDIDATE_FAILURE\nBlame the candidate for a syntax error.\n' >"$verdict" ;;
          unresolved) printf 'REPAIR\n' >"$verdict"; printf 'echo unsuccessful-repair\n' >>"$harness" ;;
        esac
        rc=0
        bash "$script" resolve_experiment >"$output" 2>"$ATTEMPT_DIR/resolve.log" || rc=$?
        [[ "$rc" == 65 && ! -s "$output" && ! -e "$ATTEMPT_DIR/stage" ]]
        [[ $(cat "$RUN_STATE/count") == 1 && ! -e "$SESSIONS/qa/experiment.log" ]]
        grep -Fq 'no candidate rejection recorded' "$ATTEMPT_DIR/resolve.log"
        if [[ "$scenario" == unresolved ]]; then
          [[ $(wc -l <"$ATTEMPT_DIR/launches") == 2 ]]
        fi
        ;;
      *)
        if [[ "$scenario" == repair ]]; then
          grep -Fxq 'bulk partition count: 2 (expected 1)' "$initial/experiment.log"
          # Narrow the selector without changing the assertion or fixtures.
          replacement='== "$PWD/big/sessions/big/"*'
          original='== */big/*'
          contents="$(<"$initial/experiment.sh")"
          printf '%s\n' "${contents/"$original"/"$replacement"}" >"$harness"
        else
          cp "$tmp/experiment.sh" "$harness"
        fi
        printf 'REPAIR\n' >"$verdict"
        # A successful repair does not need another implementation slot.
        cp "$RUN_STATE/bin/backscroll" "$ATTEMPT_DIR/original-binary"
        MAX_ATTEMPTS=1 bash "$script" resolve_experiment | jq -e '.passed == true'
        [[ $(cat "$RUN_STATE/count") == 1 && ! -e "$ATTEMPT_DIR/stage" ]]
        cmp "$ATTEMPT_DIR/original-binary" "$RUN_STATE/bin/backscroll"
        cmp "$harness" "$SESSIONS/qa/experiment.sh"
        cmp "$ARTIFACTS/experiment.log" "$SESSIONS/qa/experiment.log"
        cmp "$ARTIFACTS/experiment.log" "$SESSIONS/experiment/experiment.log"
        cmp "$initial/experiment.log" "$live_log"
        grep -Fxq 'candidate binary executed' "$ARTIFACTS/experiment.log"
        if [[ "$scenario" == repair ]]; then
          grep -Fxq 'bulk partition count: 1 (expected 1)' "$ARTIFACTS/experiment.log"
          [[ $(wc -l <"$ATTEMPT_DIR/launches") == 2 ]]
        fi
        ;;
    esac
  fi
  [[ -z "$(git status --porcelain)" ]]
done

export ATTEMPT_DIR="$tmp/workflow-only" TOUCHES_CODE=false TOUCHES_DAGU=true
mkdir "$ATTEMPT_DIR"
printf '%s\n' "$HEAD_SHA" >"$ATTEMPT_DIR/candidate"
printf '%s\n' "$base" >"$ATTEMPT_DIR/base"
printf 'experiment role\n' >"$DAGU_DIR/roles/experiment.md"
printf 'QA role\n' >"$DAGU_DIR/roles/qa.md"
printf 'candidate diff\n' >"$ARTIFACTS/diff.md"
printf 'issue acceptance criteria\n' >"$ARTIFACTS/issue.txt"
cat > "$DAGU_DIR/gate.sh" <<'GATE'
#!/usr/bin/env bash
set -eu
case "$1" in
  dagu) echo 'Dagu checks passed' ;;
  build)
    mkdir -p "$RUN_DIR/bin"
    printf '#!/usr/bin/env bash\necho workflow-only-build\n' >"$RUN_DIR/bin/backscroll"
    chmod +x "$RUN_DIR/bin/backscroll"
    ;;
  *) exit 64 ;;
esac
GATE
bash "$script" gate | jq -e '.passed == true'
[[ $("$RUN_STATE/bin/backscroll") == workflow-only-build ]]
cmp "$RUN_STATE/bin/backscroll" "$SESSIONS/qa/backscroll"
for role in experiment qa; do
  cmp "$DAGU_DIR/roles/$role.md" "$SESSIONS/$role/role.md"
  for file in issue.txt diff.md gate.log; do
    cmp "$ARTIFACTS/$file" "$SESSIONS/$role/$file"
  done
done

printf 'Attempt gate, sandbox experiment, QA and landing checks passed\n'
