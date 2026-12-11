#!/usr/bin/env bash
set -euo pipefail
umask 077

author="$SESSIONS/experiment_author"
reusable="$RUN_STATE/reusable-experiment.sh"

experiment_preflight() {
  local snapshot="$ATTEMPT_DIR/experiment.sh" rc
  if [[ ! -f "$snapshot" || -L "$snapshot" || ! -s "$snapshot" ]]; then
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
  local script="$author/experiment.sh" launcher_dir rc=0
  local idle_seconds="${EXPERIMENT_IDLE_SECONDS:-120}"
  local -a status
  rm -f -- "$ATTEMPT_DIR/experiment.sh" || return 69
  if [[ -f "$script" && ! -L "$script" && -s "$script" ]]; then
    cp --remove-destination "$script" "$ATTEMPT_DIR/experiment.sh" || return 69
  fi
  experiment_preflight >"$raw_log" 2>&1 || rc=$?
  experiment_status=preflight_failed
  if (( rc != 0 )); then
    cat "$raw_log" >&2
    if (( rc != 10 )); then return "$rc"; fi
  else
    command -v sbx >/dev/null || { echo 'ERROR: sbx is unavailable'; return 69; }
    if [[ ! "$idle_seconds" =~ ^[1-9][0-9]{0,4}$ ]] || (( idle_seconds > 86400 )); then
      echo 'ERROR: EXPERIMENT_IDLE_SECONDS must be an integer between 1 and 86400.'
      return 69
    fi
    # The launcher grants its working directory write access. Give it an
    # empty directory instead of the checkout or delivery state.
    launcher_dir="$(mktemp -d "$RUN_STATE/experiment-launch.XXXXXX")" || return 69
    # The sandbox receives the candidate and script snapshot over stdin and
    # streams log bytes back. Tee to worker stderr to keep stdout JSON-only.
    # shellcheck disable=SC2016
    if tar -cf - -C "$RUN_STATE/bin" backscroll -C "$ATTEMPT_DIR" experiment.sh \
      -C "$LANE_PATH/hooks" experiment-watchdog.py |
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
        export EXPERIMENT_DIR="$scratch" BACKSCROLL_BIN="$scratch/backscroll" EXPERIMENT_IDLE_SECONDS="$1"
        unset BACKSCROLL_SESSION_DIRS BACKSCROLL_INPUTS_SOURCE_DIR
        mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$BACKSCROLL_CONFIG_DIR"
        python3 -I ./experiment-watchdog.py "$1"
      ' bash "$idle_seconds") 2>&1 | tee "$raw_log" >&2; then
      status=(0 0 0)
    else
      status=("${PIPESTATUS[@]}")
    fi
    rm -rf -- "$launcher_dir" || return 69
    if (( status[2] != 0 )); then
      echo 'Could not capture the sandbox experiment log.' >&2
      return "${status[2]}"
    fi
    if (( status[1] != 0 && status[1] != 10 )); then
      return "${status[1]}"
    fi
    if (( status[0] != 0 )); then
      echo 'Could not stream the candidate binary and experiment script.' >&2
      return "${status[0]}"
    fi
    experiment_status=failed
    if (( status[1] == 0 )); then
      experiment_status=passed
    fi
  fi
  return 0
}

case "$1" in
  plan)
    rm -f -- "$author"/{experiment.sh,experiment.log,rejection.txt,prior-experiment.sh,prior-experiment.log}
    if [[ $REVALIDATE == true && -f $reusable ]]; then
      cp -- "$reusable" "$author/experiment.sh"
      echo reuse
    else
      rm -f -- "$reusable"
      for prior in prior-experiment.sh prior-experiment.log; do
        if [[ -f $RUN_STATE/$prior ]]; then cp -- "$RUN_STATE/$prior" "$author/$prior"; fi
      done
      echo author
    fi
    exit 0
    ;;
  experiment|experiment-retry) ;;
  *) exit 64 ;;
esac

if [[ $1 == experiment-retry && -f $ATTEMPT_DIR/experiment.sh &&
      -f $author/experiment.sh && ! -L $author/experiment.sh ]] &&
    cmp -s -- "$ATTEMPT_DIR/experiment.sh" "$author/experiment.sh"; then
  if [[ $(<"$ATTEMPT_DIR/experiment-initial-status") == failed &&
        -f $author/rejection.txt && ! -L $author/rejection.txt ]] &&
      grep -q '[^[:space:]]' "$author/rejection.txt"; then
    printf 'Confirmed experiment candidate failure:\n'
    head -c 4096 -- "$author/rejection.txt"
    exit 10
  fi
  echo 'Experiment repair supplied neither a changed script nor a confirmed candidate failure.'
  exit 69
fi

# The kit appends stdout to its combined attempt log. Tee sends the same
# bytes to live stderr, while each round keeps its own raw evidence.
raw_log="$ATTEMPT_DIR/$1.raw.log"
printf '==> %s\n' "$1"
rc=0
run_experiment || rc=$?
if [[ -f $raw_log ]]; then cat -- "$raw_log"; fi
if (( rc != 0 )); then exit "$rc"; fi
if [[ -f $ATTEMPT_DIR/experiment.sh ]]; then
  cp -- "$ATTEMPT_DIR/experiment.sh" "$RUN_STATE/prior-experiment.sh"
else
  rm -f -- "$RUN_STATE/prior-experiment.sh"
fi
cp -- "$raw_log" "$RUN_STATE/prior-experiment.log"
if [[ $experiment_status == passed ]]; then
  cp -- "$ATTEMPT_DIR/experiment.sh" "$reusable"
elif [[ $1 == experiment ]]; then
  if [[ -f $ATTEMPT_DIR/experiment.sh ]]; then
    cp -- "$ATTEMPT_DIR/experiment.sh" "$ATTEMPT_DIR/experiment-initial.sh"
  fi
  printf '%s\n' "$experiment_status" >"$ATTEMPT_DIR/experiment-initial-status"
  cp --remove-destination -- "$raw_log" "$author/experiment.log"
  exit 10
else
  echo 'Experiment still failed after the single repair.'
  cp --remove-destination -- "$raw_log" "$author/experiment.log"
  exit 10
fi
