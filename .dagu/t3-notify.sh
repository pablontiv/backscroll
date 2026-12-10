#!/usr/bin/env bash
# Send a T3 escalation/failure message, reusing one thread per ticket when --state-file is given.
# Usage: t3-notify.sh --project DIR --title TITLE [--state-file PATH] < message
set -euo pipefail

project="" title="" state_file=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project) project=${2:?missing --project}; shift 2 ;;
    --title) title=${2:?missing --title}; shift 2 ;;
    --state-file) state_file=${2:?missing --state-file}; shift 2 ;;
    *) echo "t3-notify: unknown arg: $1" >&2; exit 2 ;;
  esac
done
[ -n "$project" ] || { echo "t3-notify: --project is required" >&2; exit 2; }
[ -n "$title" ] || { echo "t3-notify: --title is required" >&2; exit 2; }

msg=$(cat)
[ -n "$msg" ] || { echo "t3-notify: empty message on stdin" >&2; exit 2; }

T3="${T3_BIN:-$(command -v t3 || ls -t "${HOME}"/.npm/_npx/*/node_modules/.bin/t3 2>/dev/null | head -n 1 || true)}"
[ -n "$T3" ] || { echo "t3-notify: t3 executable not found" >&2; exit 69; }

if [ -n "$state_file" ] && [ -s "$state_file" ]; then
  tid=$(awk 'NF { print $0; exit }' "$state_file" | tr -d '\r\n')
  if [ -n "$tid" ] && "$T3" thread send "$tid" - <<< "$msg"; then
    printf '%s\n' "$tid"
    exit 0
  fi
fi

out=$("$T3" thread start --title "$title" \
  --provider "${T3_NOTIFY_PROVIDER:-antigravity-ops}" \
  --model "${T3_NOTIFY_MODEL:-gemini-4-neon}" "$project" - <<< "$msg")
tid=$(printf '%s\n' "$out" | awk 'NF { line = $0 } END { print line }' | tr -d '\r\n')
if [ -n "$state_file" ] && [ -n "$tid" ]; then
  mkdir -p "$(dirname "$state_file")"
  tmp="${state_file}.$$.tmp"
  printf '%s\n' "$tid" > "$tmp" && mv -f "$tmp" "$state_file"
fi
printf '%s\n' "$out"
