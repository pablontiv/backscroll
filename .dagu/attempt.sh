#!/usr/bin/env bash
set -euo pipefail
umask 077

read_count() {
  count=0
  if [[ -e "$RUN_STATE/count" ]]; then
    count="$(cat "$RUN_STATE/count")"
  fi
  [[ "$count" =~ ^(0|[1-9][0-9]*)$ ]]
}

record_rejection() {
  printf '%s\n' "$1" >"$ATTEMPT_DIR/stage"
  cat >"$ATTEMPT_DIR/diagnostics"
}

publish_diff() {
  local valid="$1" dagu=false code=false path
  if [[ -f "$ATTEMPT_DIR/paths" ]]; then
    while IFS= read -r -d '' path; do
      case "$path" in
        .dagu/*) dagu=true ;;
        *) code=true ;;
      esac
    done <"$ATTEMPT_DIR/paths"
  fi
  jq -cn --argjson valid "$valid" --argjson touches_dagu "$dagu" --argjson touches_code "$code" \
    '{$valid, $touches_dagu, $touches_code}' | tee "$ATTEMPT_DIR/diff.json"
}

gate_command() {
  local rc=0
  # Use the installed gate to check the contents of the candidate worktree.
  BASE_COMMIT="$(cat "$ATTEMPT_DIR/base")" RUN_DIR="$ATTEMPT_DIR" bash "$DAGU_DIR/gate.sh" "$1" >>"$ARTIFACTS/gate.log" 2>&1 || rc=$?
  case "$rc" in
    0) ;;
    10)
      record_rejection "$2" <"$ARTIFACTS/gate.log"
      ;;
    *)
      cat "$ARTIFACTS/gate.log" >&2
      exit "$rc"
      ;;
  esac
}

experiment_preflight() {
  local snapshot="$ARTIFACTS/experiment.sh" rc
  if [[ ! -f "$snapshot" ]]; then
    echo 'Experiment script defect: experiment.sh is missing or empty (a non-empty regular file is required).'
    return 10
  fi
  if ! env -u BASH_ENV bash -n -- "$snapshot"; then
    echo 'Experiment script defect: experiment.sh failed bash -n syntax validation.'
    return 10
  fi
  # Scan literal shebangs throughout the source, including helper heredocs
  # and quoted printf strings. This is not analysis of dynamically built code.
  if LC_ALL=C grep -nE '#![[:blank:]]*/bin/bash([^[:alnum:]_./-]|$)' "$snapshot"; then
    echo 'Experiment script defect: hardcoded /bin/bash shebang; use #!/usr/bin/env bash or #!/bin/sh (including helpers).'
    return 10
  else
    rc=$?
    if (( rc != 1 )); then return "$rc"; fi
  fi
}

run_experiment() {
  local script="$SESSIONS/experiment/experiment.sh" launcher_dir rc=0
  local idle_seconds="${EXPERIMENT_IDLE_SECONDS:-120}"
  local -a status
  rm -f -- "$ARTIFACTS/experiment.sh"
  if [[ -f "$script" && ! -L "$script" && -s "$script" ]]; then
    cp --remove-destination "$script" "$ARTIFACTS/experiment.sh"
  fi
  experiment_preflight >"$ARTIFACTS/experiment.log" 2>&1 || rc=$?
  experiment_status=preflight_failed
  if (( rc != 0 )); then
    cat "$ARTIFACTS/experiment.log" >&2
    if (( rc != 10 )); then exit "$rc"; fi
  else
    command -v sbx >/dev/null || { echo 'ERROR: sbx is unavailable' >&2; exit 69; }
    if [[ ! "$idle_seconds" =~ ^[1-9][0-9]{0,4}$ ]] || (( idle_seconds > 86400 )); then
      echo 'ERROR: EXPERIMENT_IDLE_SECONDS must be an integer between 1 and 86400.' >&2
      exit 64
    fi
    # The launcher grants its working directory write access. Give it an
    # empty directory instead of the checkout or delivery state.
    launcher_dir="$(mktemp -d "$RUN_STATE/experiment-launch.XXXXXX")"
    # The sandbox receives the candidate and script snapshot over stdin and
    # streams log bytes back. Tee to worker stderr to keep stdout JSON-only.
    # shellcheck disable=SC2016
    if tar -cf - -C "$RUN_STATE/bin" backscroll -C "$ARTIFACTS" experiment.sh \
      -C "$DAGU_DIR/bin" experiment-watchdog.py |
      (cd "$launcher_dir" && sbx agent-exp -- bash -Eeuo pipefail -c '
        scratch="$(mktemp -d "${TMPDIR:?}/backscroll-exp.XXXXXX")"
        cleanup() {
          local rc=$?
          chmod -R u+rwX -- "$scratch" 2>/dev/null || true
          if ! rm -rf -- "$scratch" && (( rc == 0 )); then
            rc=1
          fi
          exit "$rc"
        }
        trap cleanup EXIT
        cd "$scratch"
        tar -xf -
        chmod +x ./backscroll
        export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/xdg"
        export BACKSCROLL_CONFIG_DIR="$scratch/config" BACKSCROLL_DATABASE_PATH="$scratch/index.db"
        export EXPERIMENT_DIR="$scratch" BACKSCROLL_BIN="$scratch/backscroll"
        unset BACKSCROLL_SESSION_DIRS BACKSCROLL_INPUTS_SOURCE_DIR
        mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$BACKSCROLL_CONFIG_DIR"
        python3 -I ./experiment-watchdog.py "$1"
      ' bash "$idle_seconds") 2>&1 | tee "$ARTIFACTS/experiment.log" >&2; then
      status=(0 0 0)
    else
      status=("${PIPESTATUS[@]}")
    fi
    rm -rf -- "$launcher_dir"
    if (( status[2] != 0 )); then
      echo 'Could not capture the sandbox experiment log.' >&2
      exit "${status[2]}"
    fi
    if (( status[1] != 0 && status[1] != 10 )); then
      exit "${status[1]}"
    fi
    if (( status[0] != 0 )); then
      echo 'Could not stream the candidate binary and experiment script.' >&2
      exit "${status[0]}"
    fi
    experiment_status=failed
    if (( status[1] == 0 )); then
      experiment_status=passed
      cp --remove-destination "$ARTIFACTS"/{experiment.sh,experiment.log} "$SESSIONS/qa/"
    fi
  fi
  cp --remove-destination "$ARTIFACTS/experiment.log" "$SESSIONS/experiment/experiment.log"
}

resolve_experiment() {
  local verdict="$SESSIONS/experiment/experiment-verdict.txt" decision evidence
  local initial="$ATTEMPT_DIR/experiment-initial" passed=false
  case "$EXPERIMENT_STATUS" in
    passed|preflight_failed|failed) ;;
    *) echo 'Invalid initial experiment status.' >&2; exit 65 ;;
  esac
  if [[ "$EXPERIMENT_STATUS" == passed ]]; then
    passed=true
  else
    [[ -f "$verdict" && ! -L "$verdict" ]] || {
      echo 'Experiment triage did not provide a verdict; no candidate rejection recorded.' >&2
      exit 65
    }
    cp --remove-destination "$verdict" "$ATTEMPT_DIR/experiment-verdict.txt"
    verdict="$ATTEMPT_DIR/experiment-verdict.txt"
    decision="$(head -n 1 "$verdict")"
    case "$decision" in
      REPAIR)
        run_experiment
        if [[ "$experiment_status" != passed ]]; then
          echo 'Experiment still failed after the single repair; no candidate rejection recorded.' >&2
          exit 65
        fi
        passed=true
        ;;
      CANDIDATE_FAILURE)
        # A preflight defect is never candidate evidence. A verdict must
        # explain a failure of the exact harness that actually ran.
        evidence="$(tail -n +2 "$verdict")"
        if [[ "$EXPERIMENT_STATUS" != failed || ! "$evidence" =~ [^[:space:]] ||
              ! -f "$SESSIONS/experiment/experiment.sh" || -L "$SESSIONS/experiment/experiment.sh" ]] ||
           ! cmp -s "$initial/experiment.sh" "$SESSIONS/experiment/experiment.sh"; then
          echo 'Invalid candidate failure verdict; no candidate rejection recorded.' >&2
          exit 65
        fi
        {
          printf 'Confirmed sandbox experiment candidate failure.\n\n'
          cat "$verdict"
          printf '\nexperiment.sh\n'
          cat "$initial/experiment.sh"
          printf '\nexperiment.log (last 60 lines)\n'
          tail -n 60 "$initial/experiment.log"
        } | record_rejection experiment
        ;;
      *)
        echo 'Experiment triage verdict must be REPAIR or CANDIDATE_FAILURE; no candidate rejection recorded.' >&2
        exit 65
        ;;
    esac
  fi
  jq -cn --argjson passed "$passed" '{$passed}'
}

assert_reviewed_head() {
  local head status branch
  head="$(git rev-parse HEAD)"
  status="$(git status --porcelain)"
  branch="$(git branch --show-current)"
  if [[ "$head" != "$candidate" || -n "$status" || "$branch" != "$WORKTREE_BRANCH" ]]; then
    echo 'The reviewed checkout changed unexpectedly.' >&2
    return 1
  fi
}

ci_result() {
  jq -c '
    def result:
      if .__typename == "CheckRun" and (.name | type) == "string" then
        if .status == "COMPLETED" then
          if .conclusion == "SUCCESS" or (.name != "candidate" and (.conclusion | IN("SKIPPED", "NEUTRAL"))) then
            "SUCCESS"
          else "FAILURE" end
        elif (.status | IN("QUEUED", "IN_PROGRESS", "PENDING", "REQUESTED", "WAITING")) then
          "PENDING"
        else error("Invalid check run: \(.)") end
      elif .__typename == "StatusContext" and (.context | type) == "string" then
        if .state == "EXPECTED" then "PENDING"
        elif (.state | IN("SUCCESS", "PENDING", "FAILURE", "ERROR")) then .state
        else error("Invalid status context: \(.)") end
      else error("Unrecognized rollup entry: \(.)") end;
    (.statusCheckRollup // []) as $checks
    | {candidate: any($checks[]; .__typename == "CheckRun" and .name == "candidate"),
     checks: [$checks[] | . + {result: result}]}
    | . + {failed: [.checks[] | select(.result != "SUCCESS" and .result != "PENDING")],
           ready: (.candidate and all(.checks[]; .result == "SUCCESS"))}
  '
}

record_ci_failure() {
  local pr_url="$1" head="$2" result="$3" runs url run_id job_id
  local -A failed_runs=()
  {
    printf 'CI rejected %s (%s)\n\n' "$head" "$pr_url"
    # Keep the complete failed entries, including detailsUrl/targetUrl for
    # external checks and annotations when an Actions job ID is available.
    jq '.failed' <<< "$result"
    while IFS= read -r url; do
      if [[ "$url" =~ ^https://github[.]com/$GH_REPO/actions/runs/([0-9]+)/job/([0-9]+) ]]; then
        run_id="${BASH_REMATCH[1]}"
        job_id="${BASH_REMATCH[2]}"
        failed_runs["$run_id"]=1
        gh api --paginate "repos/$GH_REPO/check-runs/$job_id/annotations" ||
          echo 'Check annotations unavailable.'
      fi
    done < <(jq -r '.failed[] | .detailsUrl // empty' <<< "$result")
    if runs="$(gh run list --repo "$GH_REPO" --commit "$head" --event pull_request \
      --status completed --json databaseId,conclusion --jq '.[] | select(.conclusion != "success") | .databaseId')"; then
      while IFS= read -r run_id; do
        [[ -n "$run_id" ]] || continue
        failed_runs["$run_id"]=1
      done <<< "$runs"
    else
      echo 'Actions workflow runs unavailable.'
    fi
    for run_id in "${!failed_runs[@]}"; do
      printf '\nFailed workflow log for run %s\n' "$run_id"
      gh run view "$run_id" --repo "$GH_REPO" --log-failed || echo 'Workflow logs unavailable.'
    done
  } >"$ATTEMPT_DIR/ci.log" 2>&1
  cp "$ATTEMPT_DIR/ci.log" "$ARTIFACTS/ci.log"
  record_rejection ci <"$ATTEMPT_DIR/ci.log"
}

deliver() {
  local candidate head base_commit remote_base pr_url pr pr_head pr_state result merge_state
  candidate="$(cat "$ATTEMPT_DIR/candidate")"
  assert_reviewed_head
  head="$candidate"
  base_commit="$(cat "$ATTEMPT_DIR/base")"

  if [[ -s "$RUN_STATE/pr.url" ]]; then
    pr_url="$(cat "$RUN_STATE/pr.url")"
    pr="$(gh pr view "$pr_url" --json state,headRefOid)" || return 75
    if jq -e --arg head "$head" '.state == "MERGED" and .headRefOid == $head' <<< "$pr" >/dev/null; then
      touch "$ATTEMPT_DIR/merged"
      return
    fi
    [[ "$(jq -er .state <<< "$pr")" == OPEN ]] || { echo "PR is no longer open: $pr_url" >&2; return 1; }
  else
    pr_url="$(gh pr list --repo "$GH_REPO" --base "$BASE" --head "$WORKTREE_BRANCH" --state open \
      --json isCrossRepository,url --jq 'map(select(.isCrossRepository | not))[0].url // empty')" || return 75
  fi

  remote_base="$(git ls-remote --exit-code origin "refs/heads/$BASE")" || return 75
  if [[ "${remote_base%%$'\t'*}" != "$base_commit" ]]; then
    printf 'origin/%s advanced after validation. Rebase and revalidate.\n' "$BASE" | record_rejection integration
    return
  fi

  # A fixed, run-owned branch and a persisted lease allow retries without
  # overwriting any unrelated update to the candidate branch.
  if [[ ! -e "$ATTEMPT_DIR/pushed" ]]; then
    local lease='' remote_head
    if [[ -f "$RUN_STATE/pushed-head" ]]; then lease="$(cat "$RUN_STATE/pushed-head")"; fi
    remote_head="$(git ls-remote origin "refs/heads/$WORKTREE_BRANCH")" || return 75
    if [[ "${remote_head%%$'\t'*}" != "$head" ]]; then
      git push --force-with-lease="refs/heads/$WORKTREE_BRANCH:$lease" \
        origin "$head:refs/heads/$WORKTREE_BRANCH" || return 75
    fi
    printf '%s\n' "$head" >"$RUN_STATE/pushed-head"
    printf '%s\n' "$lease" >"$ATTEMPT_DIR/previous-head"
    touch "$ATTEMPT_DIR/pushed"
  fi
  if [[ -z "$pr_url" ]]; then
    pr_url="$(gh pr create --repo "$GH_REPO" --base "$BASE" --head "$WORKTREE_BRANCH" \
      --title "$ISSUE_TITLE" --body "Closes #$ISSUE_NUM")" || return 75
  fi
  printf '%s\n' "$pr_url" >"$RUN_STATE/pr.url"

  local first_poll=$SECONDS seen_head=false previous_head
  previous_head="$(cat "$ATTEMPT_DIR/previous-head")"
  while true; do
    pr="$(gh pr view "$pr_url" --json state,headRefOid,mergeStateStatus,statusCheckRollup)" || return 75
    pr_head="$(jq -er .headRefOid <<< "$pr")"
    pr_state="$(jq -er .state <<< "$pr")"
    if [[ "$pr_head" != "$head" ]]; then
      if [[ "$seen_head" == false && "$pr_state" == OPEN && "$pr_head" == "$previous_head" ]] &&
        (( SECONDS - first_poll < 30 )); then
        sleep 5
        continue
      fi
      printf 'PR HEAD differs from the reviewed SHA %s: %s\n' "$head" "$pr_url" >&2
      return 1
    fi
    seen_head=true
    if [[ "$pr_state" == MERGED ]]; then
      touch "$ATTEMPT_DIR/merged"
      printf 'Merged %s (%s)\n' "$pr_url" "$head"
      return
    fi
    [[ "$pr_state" == OPEN ]] || { echo "PR is no longer open: $pr_url" >&2; return 1; }
    printf '%s\n' "$pr" >"$ATTEMPT_DIR/pr-status.json"
    result="$(ci_result <<< "$pr")"
    if jq -e '.failed | length > 0' <<< "$result" >/dev/null; then
      record_ci_failure "$pr_url" "$head" "$result"
      return
    fi
    merge_state="$(jq -er .mergeStateStatus <<< "$pr")"
    case "$merge_state" in
      BEHIND|DIRTY)
        printf 'GitHub reported %s for %s. Rebase and revalidate.\n' "$merge_state" "$pr_url" |
          record_rejection integration
        return
        ;;
      CLEAN)
        # candidate is the protected aggregate for ci, race and gitleaks.
        if [[ ! -f "$ATTEMPT_DIR/merge-requested" ]] && jq -e .ready <<< "$result" >/dev/null; then
          remote_base="$(git ls-remote --exit-code origin "refs/heads/$BASE")" || return 75
          if [[ "${remote_base%%$'\t'*}" != "$base_commit" ]]; then
            printf 'origin/%s advanced during CI. Rebase and revalidate.\n' "$BASE" | record_rejection integration
            return
          fi
          # A URL lets gh merge outside the checkout, so branch deletion
          # cannot switch or delete the local reviewed branch.
          (cd "$ATTEMPT_DIR" && gh pr merge "$pr_url" --squash --delete-branch --match-head-commit "$head") || return 75
          touch "$ATTEMPT_DIR/merge-requested"
        fi
        ;;
    esac
    sleep 10
  done
}

case "${1:?expected attempt operation}" in
  begin)
    mkdir -p "$ATTEMPT_DIR" "$SESSIONS"/{implement,experiment,qa}
    # Keep the author harness and latest log across implementation attempts.
    rm -f -- "$SESSIONS/experiment/experiment-verdict.txt" \
      "$SESSIONS/qa"/{experiment.sh,experiment.log} "$ARTIFACTS"/{experiment.sh,experiment.log}
    : >"$ARTIFACTS/gate.log"
    : >"$ARTIFACTS/diff.md"
    : >"$ARTIFACTS/qa.log"
    : >"$ARTIFACTS/ci.log"
    read_count
    implement=true
    validate=true
    if (( count >= MAX_ATTEMPTS )); then
      implement=false
      validate=false
      {
        printf 'No implementation attempts remain.\n'
        if [[ -s "$RUN_STATE/diagnostics" ]]; then cat "$RUN_STATE/diagnostics"; fi
      } | record_rejection budget
    fi
    if [[ "$implement" == true ]]; then
      printf '%s\n' "$((count + 1))" >"$RUN_STATE/count.tmp"
      mv "$RUN_STATE/count.tmp" "$RUN_STATE/count"
      {
        cat "$ARTIFACTS/issue.txt"
        printf '\nImplementation attempt %s of %s. Commit the candidate in this worktree.\n' "$((count + 1))" "$MAX_ATTEMPTS"
        if [[ -s "$RUN_STATE/diagnostics" ]]; then
          printf '\nPrevious rejection\n'
          cat "$RUN_STATE/diagnostics"
        fi
      } >"$ATTEMPT_DIR/implementation.md"
      cp --remove-destination "$ATTEMPT_DIR/implementation.md" "$SESSIONS/implement/implementation.md"
      cp --remove-destination "$DAGU_DIR/roles/impl.md" "$SESSIONS/implement/role.md"
    fi
    jq -cn --argjson implement "$implement" --argjson validate "$validate" '{$implement, $validate}'
    ;;
  inspect)
    if [[ "$(git branch --show-current)" != "$WORKTREE_BRANCH" ]]; then
      echo 'The agent left the reserved delivery branch.' >&2
      exit 1
    fi
    base_commit="$(git rev-parse --verify "origin/$BASE^{commit}")"
    status="$(git status --porcelain)"
    if [[ -n "$status" ]]; then
      printf 'git status --porcelain reported uncommitted changes. Review and commit the intended changes.\n%s\n' "$status" |
        record_rejection inspect_diff
    else
      printf '==> git rebase %s\n' "$base_commit" >>"$ARTIFACTS/gate.log"
      if ! git rebase "$base_commit" >>"$ARTIFACTS/gate.log" 2>&1; then
        git ls-files --unmerged >"$ATTEMPT_DIR/conflicts"
        if [[ ! -s "$ATTEMPT_DIR/conflicts" ]]; then
          cat "$ARTIFACTS/gate.log" >&2
          exit 1
        fi
        git rebase --abort
        record_rejection rebase <"$ARTIFACTS/gate.log"
      fi
    fi
    candidate="$(git rev-parse HEAD)"
    git diff --no-renames --name-only -z "$base_commit...HEAD" >"$ATTEMPT_DIR/paths"
    git diff --no-ext-diff --no-textconv --no-renames --binary "$base_commit...HEAD" >"$ATTEMPT_DIR/patch"
    printf '%s\n' "$candidate" >"$ATTEMPT_DIR/candidate"
    printf '%s\n' "$base_commit" >"$ATTEMPT_DIR/base"
    {
      printf '# Candidate %s\n\nBase %s (%s)\n\n````diff\n' "$candidate" "$BASE" "$base_commit"
      cat "$ATTEMPT_DIR/patch"
      printf '````\n'
    } >"$ARTIFACTS/diff.md"
    if [[ ! -s "$ATTEMPT_DIR/paths" && ! -e "$ATTEMPT_DIR/stage" ]]; then
      printf 'git diff --name-only origin/%s...HEAD reported no candidate changes. Commit the issue changes.\n' "$BASE" |
        record_rejection inspect_diff
    fi
    if [[ -e "$ATTEMPT_DIR/stage" ]]; then
      cat "$ATTEMPT_DIR/diagnostics" >>"$ARTIFACTS/gate.log"
      publish_diff false
    else
      publish_diff true
    fi
    ;;
  gate)
    if [[ ! -e "$ATTEMPT_DIR/stage" && "$TOUCHES_CODE" == true ]]; then
      gate_command code gate
    fi
    if [[ "$TOUCHES_DAGU" == true ]]; then
      gate_command dagu gate
    fi
    if [[ ! -e "$ATTEMPT_DIR/stage" ]]; then
      status="$(git status --porcelain)"
      if [[ -n "$status" || "$(git rev-parse HEAD)" != "$(cat "$ATTEMPT_DIR/candidate")" ]]; then
        printf '\ngit status --porcelain after deterministic checks:\n%s\n' "$status" >>"$ARTIFACTS/gate.log"
        record_rejection gate <"$ARTIFACTS/gate.log"
      fi
    fi
    if [[ ! -e "$ATTEMPT_DIR/stage" && ! -x "$ATTEMPT_DIR/bin/backscroll" ]]; then
      gate_command build gate
    fi
    passed=false
    if [[ ! -e "$ATTEMPT_DIR/stage" ]]; then
      mkdir -p "$RUN_STATE/bin"
      cp --remove-destination "$ATTEMPT_DIR/bin/backscroll" "$RUN_STATE/bin/backscroll"
      cp --remove-destination "$ATTEMPT_DIR/bin/backscroll" "$SESSIONS/qa/backscroll"
      for role in experiment qa; do
        cp --remove-destination "$ARTIFACTS"/{issue.txt,gate.log,diff.md} "$SESSIONS/$role/"
        cp --remove-destination "$DAGU_DIR/roles/$role.md" "$SESSIONS/$role/role.md"
      done
      passed=true
    fi
    jq -cn --argjson passed "$passed" '{$passed}'
    ;;
  experiment)
    rm -f -- "$SESSIONS/experiment/experiment-verdict.txt"
    run_experiment
    if [[ "$experiment_status" != passed ]]; then
      initial="$ATTEMPT_DIR/experiment-initial"
      mkdir -p "$initial"
      cp --remove-destination "$ARTIFACTS/experiment.log" "$initial/"
      rm -f -- "$initial/experiment.sh"
      if [[ -f "$ARTIFACTS/experiment.sh" ]]; then
        cp --remove-destination "$ARTIFACTS/experiment.sh" "$initial/"
      fi
    fi
    jq -cn --arg status "$experiment_status" '{$status}'
    ;;
  resolve_experiment)
    resolve_experiment
    ;;
  verify)
    passed=false
    if [[ ! -e "$ATTEMPT_DIR/stage" ]]; then
      cp "$QA_STDOUT" "$ARTIFACTS/qa.log"
      candidate="$(cat "$ATTEMPT_DIR/candidate")"
      assert_reviewed_head
      if awk '/^BINARY EVIDENCE: [^[:space:]]/ {evidence=1}
              /^VERDICT:/ {count++} NF {last=$0}
              END {sub(/\r$/, "", last); exit !(evidence && count == 1 && last == "VERDICT: PASS")}' "$ARTIFACTS/qa.log"; then
        passed=true
      else
        { printf 'QA did not report binary evidence and a single final VERDICT: PASS.\n'; cat "$ARTIFACTS/qa.log"; } |
          record_rejection verify_qa
      fi
    fi
    jq -cn --argjson passed "$passed" '{$passed}'
    ;;
  deliver)
    deliver
    ;;
  finish)
    outcome=pass
    if [[ -e "$ATTEMPT_DIR/stage" ]]; then
      read_count
      outcome=exhausted
      if (( count < MAX_ATTEMPTS )); then outcome=retry; fi
      cp "$ATTEMPT_DIR/stage" "$RUN_STATE/stage"
      cp "$ATTEMPT_DIR/diagnostics" "$RUN_STATE/diagnostics"
      if [[ ! -s "$ARTIFACTS/gate.log" ]]; then
        cp "$ATTEMPT_DIR/diagnostics" "$ARTIFACTS/gate.log"
      fi
    else
      if [[ ! -f "$ATTEMPT_DIR/merged" ]]; then
        echo 'Delivery infrastructure error: no recorded rejection or merge. Check skipped steps and missing outputs.' >&2
        exit 1
      fi
      rm -f "$RUN_STATE/stage" "$RUN_STATE/diagnostics"
    fi
    cp "$ARTIFACTS"/{gate.log,diff.md,qa.log,ci.log} "$ATTEMPT_DIR/"
    for file in experiment.sh experiment.log; do
      if [[ -f "$ARTIFACTS/$file" ]]; then cp "$ARTIFACTS/$file" "$ATTEMPT_DIR/"; fi
    done
    jq -cn --arg outcome "$outcome" '{$outcome}'
    ;;
  *) exit 64 ;;
esac
