#!/usr/bin/env bash
set -euo pipefail

# Side-effect-free handshake used by dispatch and the offline conformance gate.
if [[ $# == 1 && $1 == --policy-version ]]; then
  echo 1
  exit 0
fi

usage() {
  echo 'Usage: next-issue.sh --policy-version | [--mode delivery|experiment] [--issue NUMBER | NUMBER]' >&2
  exit 64
}

mode=
issue=
while (( $# > 0 )); do
  case "$1" in
    --mode)
      [[ -z "$mode" && ( "${2:-}" == delivery || "${2:-}" == experiment ) ]] || usage
      mode=$2
      shift 2
      ;;
    *)
      if [[ "$1" == --issue ]]; then shift; fi
      [[ -z "$issue" && "${1:-}" =~ ^[1-9][0-9]*$ ]] || usage
      issue=$1
      shift
      ;;
  esac
done
mode=${mode:-delivery}
GH_REPO="${GH_REPO:-pablontiv/backscroll}"

# Excluded Urgent issues still hold the delivery queue. Fetch the full census.
pages="$(gh api graphql --paginate --slurp \
  -f owner="${GH_REPO%/*}" \
  -f repo="${GH_REPO#*/}" \
  -f query='
    query($owner: String!, $repo: String!, $endCursor: String) {
      repository(owner: $owner, name: $repo) {
        nameWithOwner
        issues(first: 100, states: OPEN, after: $endCursor) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes {
            id number state
            labels(first: 100) {
              totalCount pageInfo { hasNextPage endCursor }
              nodes { name }
            }
            issueDependenciesSummary { blockedBy }
            issueFieldValues(first: 100) {
              totalCount pageInfo { hasNextPage endCursor }
              nodes {
                __typename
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

jq -sr --arg repo "$GH_REPO" --arg issue "$issue" --arg mode "$mode" '
  def text: type == "string" and test("\\S");
  def count: type == "number" and . >= 0 and . <= 9007199254740991 and floor == .;
  def unique_values: length == (unique | length);
  def page:
    (.totalCount | count) and (.nodes | type == "array") and
    (.pageInfo.hasNextPage | type == "boolean") and
    (if (.nodes | length) > 0 then (.pageInfo.endCursor | text)
     else .pageInfo.endCursor == null and (.pageInfo | has("endCursor")) end);
  def complete: page and .pageInfo.hasNextPage == false and .totalCount == (.nodes | length);
  def selects: [.issueFieldValues.nodes[] | select(.__typename == "IssueFieldSingleSelectValue")];
  def valid_issue:
    (.id | text) and (.number | count and . > 0) and .state == "OPEN" and
    (.issueDependenciesSummary.blockedBy | count) and
    (.labels | complete and all(.nodes[]; .name | text) and ([.nodes[].name] | unique_values)) and
    (.issueFieldValues | complete and all(.nodes[]; .__typename | text)) and
    (selects | all(.[]; (.field.name | text) and (.name | text)) and
      ([.[].field.name | ascii_downcase] | unique_values));
  def native_priority:
    (selects | map(select((.field.name | ascii_downcase) == "priority")) | .[0].name // "") | ascii_downcase;
  def priority_rank: {urgent: 0, high: 1, medium: 2, low: 3}[.] // 4;

  if length != 1 or (.[0] | type) != "array" or (.[0] | length) == 0
  then error("Missing or malformed GitHub issue pages") else .[0] end
  | if all(.[]; (has("errors") | not) or .errors == []) and
       all(.[]; (.data.repository.nameWithOwner | ascii_downcase) == ($repo | ascii_downcase))
    then map(.data.repository.issues) else error("GitHub GraphQL error or repository mismatch") end
  | . as $pages
  | if all(.[]; page and .totalCount == $pages[0].totalCount) and
       (.[-1].pageInfo.hasNextPage == false) and
       all(.[:-1][]; .pageInfo.hasNextPage and (.nodes | length > 0)) and
       (length == 1 or (.[-1].nodes | length > 0)) and
       ([.[].pageInfo.endCursor] | unique_values)
    then [.[].nodes[]] else error("Incomplete or inconsistent GitHub issue pagination") end
  | if length == $pages[0].totalCount and all(.[]; valid_issue) and
       ([.[].number] | unique_values) and ([.[].id] | unique_values)
    then . else error("Malformed or incomplete open issue data") end
  | map(. + {priority: native_priority})
  | any(.[]; .priority == "urgent") as $urgent_hold
  | map(select((.labels.nodes | any(.name == "blocked" or .name == "deferred") | not)
               and .issueDependenciesSummary.blockedBy == 0
               and ((.labels.nodes | any(.name == "experiment")) == ($mode == "experiment"))
               and ($mode == "experiment" or ($urgent_hold | not) or .priority == "urgent")
               and ($issue == "" or (.number | tostring) == $issue)))
  | sort_by((.priority | priority_rank), .number)
  | .[0].number // empty
' <<< "$pages"
