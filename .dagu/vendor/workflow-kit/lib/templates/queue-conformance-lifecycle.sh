#!/usr/bin/env bash
# Compatibility adapter for the v1 queue-conformance lifecycle fixtures.
# The actual DAG always uses the kit's reservation and confirmed-merge ledger.
set -euo pipefail

comment_once() {
  local marker="<!-- a4s:$RUN_ID:$1 -->" count
  count="$(gh api --paginate "repos/$GH_REPO/issues/$ISSUE_NUM/comments?per_page=100" |
    jq -sr --arg marker "$marker" '[.[][] | select(.body | endswith($marker))] | length')"
  if [[ $count == 0 ]]; then
    gh issue comment "$ISSUE_NUM" --repo "$GH_REPO" --body "$(printf '%s\n\n%s' "$2" "$marker")"
  fi
}

case "${1:-}" in
  escalate)
    gh issue edit "$ISSUE_NUM" --repo "$GH_REPO" --add-label blocked
    comment_once exhaustion "Delivery exhausted $(<"$RUN_STATE/count") attempts at $(<"$RUN_STATE/stage") (Dagu run $RUN_ID)."
    ;;
  close)
    [[ $LANDED_COMMIT =~ ^[0-9a-f]{40}$ ]]
    comment_once delivered "Delivered to $BASE at $LANDED_COMMIT via Dagu run $RUN_ID."
    if [[ $(gh issue view "$ISSUE_NUM" --repo "$GH_REPO" --json state --jq .state) != CLOSED ]]; then
      gh issue close "$ISSUE_NUM" --repo "$GH_REPO"
    fi
    ;;
  *) exit 64 ;;
esac
