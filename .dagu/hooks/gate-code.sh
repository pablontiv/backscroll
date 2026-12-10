#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd -- "$repo_root"
mode="${1:-gate}"
if [[ -n ${ATTEMPT_DIR:-} ]]; then
  RUN_DIR="$ATTEMPT_DIR"
elif [[ -z ${RUN_DIR:-} ]]; then
  RUN_DIR="$(mktemp -d)"
  trap 'rm -rf -- "$RUN_DIR"' EXIT
fi
RUN_DIR="$(realpath -m -- "$RUN_DIR")"
OUT_BIN="$RUN_DIR/bin/backscroll"

# Exit 10 is a correctable gate rejection. A missing tool or broken sandbox
# remains an infrastructure failure.
check() {
  printf '==>'
  printf ' %q' "$@"
  printf '\n'
  "$@" || exit 10
}

build() {
  command -v go >/dev/null || exit 69
  mkdir -p -- "$(dirname -- "$OUT_BIN")"
  check go build -o "$OUT_BIN" ./cmd/backscroll
}

changed() {
  [[ -n "$(git diff --name-only --no-renames "$@")" ]]
}

docs_parity() {
  local base="${VALIDATED_BASE:-${BASE_COMMIT:-origin/${BASE:-main}}}" range
  git rev-parse --verify "$base^{commit}" >/dev/null
  range="$base...HEAD"
  if changed "$range" -- '*.go' ':(exclude)*_test.go' ||
    changed "$range" -- .github/ install.sh install.ps1 Justfile go.mod .goreleaser.yml; then
    if ! changed "$range" -- docs/ README.md AGENTS.md; then
      echo 'Go source or CI/build configuration changed. Update docs/, README.md, or AGENTS.md.' >&2
      exit 10
    fi
  fi
  if changed --diff-filter=AD "$range" -- 'internal/**/*.go' 'cmd/**/*.go' &&
    ! changed "$range" -- AGENTS.md; then
    echo 'Update Module Layout and Package Layout in AGENTS.md when adding or removing package files.' >&2
    exit 10
  fi
}

smoke() {
  command -v sbx >/dev/null || exit 69
  # stdin makes the exact staged binary available across the sandbox boundary.
  # Paths and fixture configuration are created after entering the sandbox.
  # shellcheck disable=SC2016
  sbx agent-exp -- bash -Eeuo pipefail -c '
    trap "exit 10" ERR
    scratch="$(mktemp -d "${TMPDIR:?}/backscroll-smoke.XXXXXX")"
    cleanup() {
      local rc=$?
      trap - ERR
      chmod -R u+rwX -- "$scratch" 2>/dev/null || true
      if ! rm -rf -- "$scratch" && (( rc == 0 )); then
        rc=1
      fi
      exit "$rc"
    }
    trap cleanup EXIT
    cd "$scratch"
    export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/xdg"
    export BACKSCROLL_CONFIG_DIR="$scratch/config" BACKSCROLL_DATABASE_PATH="$scratch/index.db"
    unset BACKSCROLL_SESSION_DIRS BACKSCROLL_INPUTS_SOURCE_DIR
    mkdir -p "$HOME" "$BACKSCROLL_CONFIG_DIR" fixtures
    cat > ./backscroll
    chmod +x ./backscroll
    ./backscroll --version | grep dev
    ./backscroll presets install --config-home "$BACKSCROLL_CONFIG_DIR"
    inputs="$BACKSCROLL_CONFIG_DIR/backscroll/inputs"
    test -s "$inputs/pi.inputs.toml"
    cat > "$inputs/smoke.inputs.toml" <<MANIFEST
version = 1
[[inputs]]
id = "smoke"
source = "ke"
active = true
[inputs.discover]
roots = ["$scratch/fixtures"]
include = ["*.md"]
[inputs.decode]
format = "markdown_document"
MANIFEST
    printf "%s\n" "# Delivery smoke" "" "backscrollsmokecertainty" > fixtures/smoke.md
    ./backscroll config --json | jq -e --arg db "$BACKSCROLL_DATABASE_PATH" '\''.database.path == $db'\''
    ./backscroll status --json | jq -e --arg db "$BACKSCROLL_DATABASE_PATH" '\''.database.path == $db'\''
    ./backscroll validate --json | jq -e '\''.valid and .database_exists'\''
    ./backscroll search --text backscrollsmokecertainty --all-projects --source ke --json |
      jq -e --arg fixture "$scratch/fixtures/smoke.md" '\''length == 1 and .[0].source_path == $fixture'\''
  ' <"$OUT_BIN"
}

configure_compiler() {
  command -v go >/dev/null || exit 69
  local nix_gcc
  compiler="$(go env CC)"
  if [[ "$compiler" == gcc ]] && ! command -v gcc >/dev/null && command -v nix >/dev/null; then
    nix_gcc="$(nix eval --offline --raw nixpkgs#gcc.outPath 2>/dev/null)" || nix_gcc=
    if [[ -n "$nix_gcc" && -x "$nix_gcc/bin/gcc" ]]; then
      export CC="$nix_gcc/bin/gcc"
      compiler="$CC"
    fi
  fi
}

code_checks() {
  for binary in just awk; do command -v "$binary" >/dev/null || exit 69; done
  # The Go race detector needs a C compiler even though the CLI is pure Go.
  if ! command -v "${compiler%% *}" >/dev/null; then
    printf 'Go C compiler unavailable (%s). Set CC or add the compiler to PATH.\n' "$compiler" >&2
    exit 69
  fi
  docs_parity
  check just check
  # just ci runs the plain test suite with an isolated home/config, checks
  # aggregate statement coverage with awk, and runs the targeted race suite.
  check just ci
  build
  smoke
}

case "$mode" in
  gate|code) configure_compiler; code_checks ;;
  build) configure_compiler; build ;;
  *) exit 64 ;;
esac

if [[ -n ${ATTEMPT_DIR:-} ]]; then
  mkdir -p -- "$RUN_STATE/bin"
  for destination in "$RUN_STATE/bin/backscroll" "$SESSIONS/qa/backscroll"; do
    cp --remove-destination -- "$OUT_BIN" "$destination"
  done
fi
