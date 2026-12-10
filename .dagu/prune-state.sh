#!/usr/bin/env bash
set -euo pipefail

state_dir="${1:?expected state directory}"
dag_name="${2:?expected DAG name}"
run_id="${3:?expected current run ID}"
id_pattern='^[a-zA-Z0-9_-]+$'
[[ "$run_id" =~ $id_pattern ]] || exit 64

[[ ! -L "$state_dir" && ! -L "$state_dir/runs" && ! -L "$state_dir/pi" ]] || {
  echo 'Refusing to prune symlinked delivery state roots.' >&2
  exit 1
}
[[ -d "$state_dir" ]] || exit 0

# Reservation takes the same lock before creating run directories. Use the
# stable state root as the lock inode so there is no lock file to clean up.
exec {state_lock}< "$state_dir"
flock -x "$state_lock"
shopt -s nullglob
entries=("$state_dir"/runs/* "$state_dir"/pi/*)
((${#entries[@]})) || exit 0

# Retain active and retryable runs. Avoid both the default 30-day filter and
# year 0001, which Dagu treats as a zero time and can omit earlier partitions.
dagu_bin="${DAGU_BIN:-${DAGU_EXECUTABLE:-dagu}}"
history="$("$dagu_bin" --context local history "$dag_name" --from 1970-01-01 --limit 1000 --format json)" || exit 1
if ! retained="$(jq -er --arg current "$run_id" --arg pattern "$id_pattern" '
  if type == "array" and length < 1000
    and all(.[]; .dagRunId | type == "string" and test($pattern))
    and any(.[]; .dagRunId == $current)
  then .[].dagRunId
  else error("Incomplete or unexpected Dagu history; leaving delivery state untouched") end
' <<< "$history")"; then
  exit 1
fi

declare -A keep=()
while IFS= read -r id; do
  keep["$id"]=1
done <<< "$retained"

# A valid-looking history can still omit runs. Cross-check the CLI result
# against the local root-run store before deleting anything. Dagu uses both
# flat run directories and YYYY/MM/DD partitions; do not descend into runs.
verify_store() {
  local config store records record
  local record_pattern='^dag-run_[0-9]{8}_[0-9]{6}Z?_([a-zA-Z0-9_-]+)$'
  local found_current=false
  [[ "$dag_name" =~ $id_pattern ]] || return 1
  config="$("$dagu_bin" --context local config)" || return 1
  store="$(awk '/^DAG runs:[[:space:]]+/ { sub(/^DAG runs:[[:space:]]+/, ""); print }' <<< "$config")"
  [[ "$store" == /* && "$store" != *$'\n'* ]] || return 1
  records="$(find "$store/$dag_name/dag-runs" -maxdepth 4 -name 'dag-run_*' -prune -printf '%f\n')" || return 1
  while IFS= read -r record; do
    [[ "$record" =~ $record_pattern ]] || return 1
    local stored_id="${BASH_REMATCH[1]}"
    [[ ${keep[$stored_id]+present} ]] || return 1
    if [[ "$stored_id" == "$run_id" ]]; then found_current=true; fi
  done <<< "$records"
  "$found_current"
}
if ! verify_store; then
  echo 'Dagu history does not cover the local run store; leaving delivery state untouched.' >&2
  exit 1
fi

for entry in "${entries[@]}"; do
  id="${entry##*/}"
  [[ -d "$entry" && ! -L "$entry" && "$id" =~ $id_pattern ]] || continue
  [[ "$id" != "$run_id" && ! ${keep[$id]+present} ]] || continue
  rm -rf -- "$entry"
  printf 'Pruned delivery state: %s\n' "$entry"
done
