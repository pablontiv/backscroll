#!/usr/bin/env bash
set -euo pipefail
lane="$(cd -- "${BASH_SOURCE[0]%/*}/.." && pwd)"
scratch="$(mktemp -d)"
original_path="$PATH"
trap 'PATH="$original_path" rm -rf -- "$scratch"' EXIT

export HOME="$scratch/home"
old="$HOME/.npm/_npx/old/node_modules/.bin/t3"
new="$HOME/.npm/_npx/new/node_modules/.bin/t3"
unusable="$HOME/.npm/_npx/unusable/node_modules/.bin/t3"
desktop="$HOME/.t3/bin/t3"
fallback="$scratch/bin/t3"
for cli in "$old" "$new" "$unusable" "$desktop" "$fallback"; do
  mkdir -p -- "${cli%/*}"
  printf '#!/usr/bin/env bash\nexit 99\n' >"$cli"
done
chmod +x -- "$old" "$new" "$desktop" "$fallback"
touch -t 202601010000 "$old"
touch -t 202601020000 "$new"
touch -t 202601030000 "$unusable"

export PATH="${desktop%/*}:${fallback%/*}"
unset T3_BIN
source "$lane/t3-env.sh"
[[ $T3_BIN == "$new" ]]
"$BASH" -c '[[ $T3_BIN == "$1" ]]' bash "$new"

T3_BIN="$old"
source "$lane/t3-env.sh"
[[ $T3_BIN == "$old" ]]

PATH="${fallback%/*}"
HOME="$scratch/empty-home"
T3_BIN=""
source "$lane/t3-env.sh"
[[ $T3_BIN == "$fallback" ]]

HOME="$scratch/home"
PATH="${desktop%/*}:${fallback%/*}"
PATH="$original_path" rm -- "$old" "$new"
unset T3_BIN
source "$lane/t3-env.sh"
[[ ! -v T3_BIN ]]
