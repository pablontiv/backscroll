#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

add_comment() {
  local kind="$1" body="$2" marker count
  marker="<!-- backscroll:$RUN_ID:$kind -->"
  count="$(gh api --paginate "repos/$GH_REPO/issues/$ISSUE_NUM/comments?per_page=100" |
    jq -sr --arg marker "$marker" '[.[][] | select(.body | endswith($marker))] | length')"
  if [[ "$count" == 0 ]]; then
    gh issue comment "$ISSUE_NUM" --repo "$GH_REPO" --body "$(printf '%s\n\n%s' "$body" "$marker")"
  fi
}

report_rca() {
  local stage="$1" kind="$2" args=()
  if [[ "$ISSUE_NUM" =~ ^[1-9][0-9]*$ ]]; then
    mkdir -p "$STATE_DIR"
    args=(--state-file "$STATE_DIR/t3-thread-issue-$ISSUE_NUM")
  fi
  {
    printf '[dag-rca]\ndag: backscroll\nrepo: %s\nrun_id: %s\nstage: %s\nissue: %s\nlog_dir: ~/.dagu/logs/backscroll/\n' \
      "$GH_REPO" "$RUN_ID" "$stage" "${ISSUE_NUM:-none}"
    printf 'Apply dag-rca to diagnose this %s and propose a systemic fix.\n' "$kind"
    if [[ ${#args[@]} -gt 0 ]]; then
      printf 'If you file a root-cause issue, link it as a native GitHub Planning dependency (Blocked by) on %s#%s.\n' \
        "$GH_REPO" "$ISSUE_NUM"
    fi
    if [[ -s "$ARTIFACTS/qa.log" ]]; then
      printf '\nQA detail\n'
      tail -n 30 "$ARTIFACTS/qa.log"
    fi
    if [[ "$kind" == 'delivery escalation' ]]; then
      printf '\nLatest diagnostics\n'
      tail -n 60 "$RUN_STATE/diagnostics"
    fi
  } | bash "$script_dir/t3-notify.sh" --project "$REPO_ROOT" \
    --title "backscroll $kind (issue ${ISSUE_NUM:-none})" "${args[@]}"
}

case "${1:?expected delivery operation}" in
  select)
    for binary in bash git gh jq go just pi dagu sbx flock; do
      command -v "$binary" >/dev/null || { echo "ERROR: $binary is unavailable" >&2; exit 69; }
    done
    selector_args=()
    if [[ -n "${REQUESTED_ISSUE:-}" ]]; then
      selector_args=(--issue "$REQUESTED_ISSUE")
    fi
    selected="$(GH_REPO="$GH_REPO" "$script_dir/next-issue.sh" "${selector_args[@]}")"
    if [[ -z "$selected" ]]; then
      printf '%s\n' '{"number":0,"title":"","body":"","url":"","comments":""}'
      exit 0
    fi
    gh issue view "$selected" --repo "$GH_REPO" --json number,title,body,labels,state,url,comments |
      jq 'if .state == "OPEN" and (any(.labels[]; .name == "blocked" or .name == "deferred" or .name == "experiment") | not)
        then .comments |= (map("[@" + (.author.login // "ghost") + ", " + .createdAt + "]\n" + .body) | join("\n\n"))
        else {number: 0, title: "", body: "", url: "", comments: ""} end'
    ;;
  reserve)
    [[ "$RUN_ID" =~ ^[A-Za-z0-9_-]+$ && "$ISSUE_NUM" =~ ^[1-9][0-9]*$ ]] || exit 64
    if [[ ! "$MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ || "${#MAX_ATTEMPTS}" -gt 10 || "$MAX_ATTEMPTS" -gt 2147483647 ]]; then
      echo 'MAX_ATTEMPTS must be a positive integer up to 2147483647' >&2
      exit 64
    fi
    [[ ! -L "$STATE_DIR" && ! -L "$STATE_DIR/worktrees" ]] || exit 64
    mkdir -p "$STATE_DIR"
    # Serialize run-directory creation with prune-state.sh.
    exec {state_lock}< "$STATE_DIR"
    flock -x "$state_lock"
    mkdir -p "$RUN_STATE" "$SESSIONS" "$ARTIFACTS" "$STATE_DIR/worktrees"
    worktree="$STATE_DIR/worktrees/issue-$ISSUE_NUM-$RUN_ID"
    printf '%s\n' "$worktree" >"$RUN_STATE/worktree"
    printf 'path=%s\nbranch=backscroll/issue-%s-%s\nmax_attempts=%s\n' \
      "$worktree" "$ISSUE_NUM" "$RUN_ID" "$MAX_ATTEMPTS" >>"$DAGU_OUTPUT_FILE"
    ;;
  fetch)
    origin="$(git -C "$REPO_ROOT" remote get-url origin)"
    git init --quiet --template= --initial-branch="$WORKTREE_BRANCH" "$WORKTREE"
    git -C "$WORKTREE" fetch --no-tags -- "$origin" "refs/heads/$BASE:refs/remotes/origin/$BASE"
    commit="$(git -C "$WORKTREE" rev-parse --verify "refs/remotes/origin/$BASE^{commit}")"
    printf 'base_commit=%s\n' "$commit" >>"$DAGU_OUTPUT_FILE"
    ;;
  prepare)
    mkdir -p "$SESSIONS"/{implement,experiment,qa}
    # The fetch step populated this standalone repository with the pinned base.
    origin="$(git -C "$REPO_ROOT" config --get remote.origin.url)"
    author_name="$(git -C "$REPO_ROOT" config --get user.name || printf %s backscroll-delivery)"
    author_email="$(git -C "$REPO_ROOT" config --get user.email || printf %s backscroll-delivery@users.noreply.github.com)"
    cd -- "$WORKTREE"
    git remote add origin "$origin"
    git update-ref "refs/remotes/origin/$BASE" "$BASE_COMMIT"
    git config user.name "$author_name"
    git config user.email "$author_email"
    git config core.excludesFile /dev/null
    git config core.attributesFile /dev/null
    git checkout --quiet -B "$WORKTREE_BRANCH" "$BASE_COMMIT"

    # Probe the active host launcher from the checkout before either role runs.
    for profile in agent-dev agent-ro; do
      sbx "$profile" -- pi --version || {
        rc=$?
        printf 'ERROR: sbx %s -- pi --version failed (exit %s). Verify the worker has the managed Pi launcher.\n' "$profile" "$rc" >&2
        exit 69
      }
    done

    # Prove that the actual role profiles can commit and read Git history
    # before charging an implementation attempt. Leave HEAD at the pinned base.
    # The host's global Git config is not readable in either role.
    sbx agent-dev -- env GIT_CONFIG_GLOBAL=/dev/null git commit --allow-empty -m 'Sandbox Git preflight'
    sbx agent-ro -- env GIT_CONFIG_GLOBAL=/dev/null git log --oneline "origin/$BASE..HEAD"
    git reset --soft "$BASE_COMMIT"
    ;;
  cleanup)
    # Exit handlers cannot resolve step outputs in env; use the reservation.
    [[ -f "$RUN_STATE/worktree" ]] || exit 0
    [[ ! -L "$STATE_DIR" && ! -L "$STATE_DIR/worktrees" ]] || exit 64
    IFS= read -r worktree <"$RUN_STATE/worktree"
    prefix="$STATE_DIR/worktrees/"
    name="${worktree#"$prefix"}"
    issue_name="${name%-"$RUN_ID"}"
    if [[ "$worktree" != "$prefix$issue_name-$RUN_ID" || ! "$issue_name" =~ ^issue-[1-9][0-9]*$ ||
          "$name" == */* ]]; then
      echo 'Refusing to clean up a path outside the run-owned checkout.' >&2
      exit 64
    fi
    rm -rf -- "$worktree"
    ;;
  escalate)
    stage="$(cat "$RUN_STATE/stage")"
    count="$(cat "$RUN_STATE/count")"
    detail="$(tail -c 45000 "$RUN_STATE/diagnostics")"
    gh issue edit "$ISSUE_NUM" --repo "$GH_REPO" --add-label blocked
    add_comment exhaustion "Delivery exhausted $count implementation attempts at stage $stage (Dagu run $RUN_ID).

$detail

Full diagnostics are in the run artifacts."
    report_rca "$stage" 'delivery escalation'
    ;;
  close)
    if [[ ! "${LANDED_COMMIT:-}" =~ ^[0-9a-fA-F]{40}$ ]]; then
      echo 'LANDED_COMMIT must be a 40-digit hexadecimal commit SHA' >&2
      exit 64
    fi
    add_comment delivered "Delivered to $BASE at $LANDED_COMMIT via Dagu run $RUN_ID."
    state="$(gh issue view "$ISSUE_NUM" --repo "$GH_REPO" --json state --jq .state)"
    if [[ "$state" != CLOSED ]]; then
      gh issue close "$ISSUE_NUM" --repo "$GH_REPO"
    fi
    ;;
  infrastructure)
    if [[ ! "${ISSUE_NUM:-}" =~ ^[1-9][0-9]*$ ]]; then
      ISSUE_NUM="${REQUESTED_ISSUE:-}"
    fi
    if [[ ! "$ISSUE_NUM" =~ ^[1-9][0-9]*$ ]]; then
      ISSUE_NUM=
    fi
    stage=unknown
    for result in $FAILED_STEPS; do
      if [[ "$result" =~ ^([a-z_]+):[1-9][0-9]*$ ]]; then
        stage="${BASH_REMATCH[1]}"
        break
      fi
    done
    report_rca "$stage" 'infrastructure failure'
    ;;
  *) exit 64 ;;
esac
