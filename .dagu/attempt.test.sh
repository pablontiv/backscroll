#!/usr/bin/env bash
set -euo pipefail

script="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/attempt.sh"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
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

printf 'Attempt gate, QA and landing checks passed\n'
