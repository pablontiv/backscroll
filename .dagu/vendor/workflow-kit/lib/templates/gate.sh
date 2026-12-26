#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$DIR/.."

verify() {
  version="$(sed -n 's/^KIT_VERSION=//p' .dagu/lane.env)"
  [[ $version =~ ^(a4s|lane)@[a-f0-9]{40}$ ]] || return 69
  cmp -s .dagu/vendor/workflow-kit/VERSION <(printf '%s\n' "$version") || return 69
  sha256sum --quiet --strict -c .dagu/vendor/workflow-kit/SHA256SUMS || return 69
  test -x .dagu/vendor/workflow-kit/bin/pi || return 69
}

case "${1:-all}" in
  verify) verify ;;
  code) exec bash .dagu/hooks/gate-code.sh ;;
  all|dagu)
    verify
    if [[ ${1:-all} == all ]]; then bash .dagu/hooks/gate-code.sh; fi
    shift || true
    exec node .dagu/vendor/workflow-kit/cli.mjs dagu-gate --repo "$PWD" --version "$version" "$@"
    ;;
  *) exit 64 ;;
esac
