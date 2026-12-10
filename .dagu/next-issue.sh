#!/usr/bin/env bash
set -euo pipefail

GH_REPO="${GH_REPO:-pablontiv/backscroll}"

# Check all open issues: an Urgent issue holds the queue even if excluded or blocked.
pages="$(gh api graphql --paginate --slurp \
  -f owner="${GH_REPO%/*}" \
  -f repo="${GH_REPO#*/}" \
  -f query='
    query($owner: String!, $repo: String!, $endCursor: String) {
      repository(owner: $owner, name: $repo) {
        issues(first: 100, states: OPEN, after: $endCursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            number
            labels(first: 100) {
              pageInfo { hasNextPage }
              nodes { name }
            }
            issueDependenciesSummary { blockedBy }
            issueFieldValues(first: 100) {
              pageInfo { hasNextPage }
              nodes {
                ... on IssueFieldSingleSelectValue {
                  name
                  field { ... on IssueFieldSingleSelect { name } }
                }
              }
            }
          }
        }
      }
    }
  ')"

jq -r --arg issue "${1:-}" '
  def native_priority:
    ([.issueFieldValues.nodes[]
      | select((.field.name // "" | ascii_downcase) == "priority")
      | .name][0] // "") | ascii_downcase;

  def priority_rank:
    {urgent: 0, high: 1, medium: 2, low: 3}[.] // 4;

  if any(.[]; (.errors // [] | length) > 0)
     or .[-1].data.repository.issues.pageInfo.hasNextPage != false
  then error("Incomplete GitHub issue pages") else . end
  | [.[] | .data.repository.issues.nodes[]]
  | if any(.[]; .issueFieldValues.pageInfo.hasNextPage != false
                or .labels.pageInfo.hasNextPage != false)
    then error("Incomplete issue labels or Planning fields") else . end
  | map(. + {priority: native_priority})
  | any(.[]; .priority == "urgent") as $urgent_hold
  | map(select((.labels.nodes | any(.name == "blocked" or .name == "deferred" or .name == "experiment") | not)
               and .issueDependenciesSummary.blockedBy == 0
               and (if $urgent_hold then .priority == "urgent" else true end)
               and ($issue == "" or (.number | tostring) == $issue)))
  | sort_by((.priority | priority_rank), .number)
  | .[0].number // empty
' <<< "$pages"
