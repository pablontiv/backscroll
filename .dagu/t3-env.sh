#!/usr/bin/env bash

# Temporary CLI discovery until the workflow-kit resync (issue #272).
backscroll_resolve_t3() {
  [[ -n ${HOME:-} ]] || return 0
  local candidate newest='' desktop="$HOME/.t3/bin/t3"
  for candidate in "$HOME"/.npm/_npx/*/node_modules/.bin/t3; do
    [[ -f $candidate && -x $candidate && ! $candidate -ef $desktop ]] || continue
    if [[ -z $newest || $candidate -nt $newest ]]; then
      newest="$candidate"
    fi
  done
  if [[ -z $newest ]]; then
    candidate="$(command -v t3)" || return 0
    [[ -f $candidate && -x $candidate && $candidate != "$desktop" && ! $candidate -ef $desktop ]] || return 0
    newest="$candidate"
  fi
  export T3_BIN="$newest"
}

if [[ -z ${T3_BIN:-} ]]; then
  backscroll_resolve_t3
fi
unset -f backscroll_resolve_t3
