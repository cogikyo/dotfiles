#!/usr/bin/env bash
set -euo pipefail
export GIT_OPTIONAL_LOCKS=0
export GIT_TERMINAL_PROMPT=0
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES

landed=$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")/landed.sh

refuse() {
  echo "refused: $*" >&2
  exit 2
}

[[ -x $landed ]] || refuse "missing executable $landed"

has_target=0
target=
if [[ ${1-} == --target ]]; then
  (($# >= 2)) || refuse "missing value for --target"
  [[ -n $2 ]] || refuse "empty target ref"
  has_target=1
  target=$2
  shift 2
fi
if [[ ${1-} == -- ]]; then
  shift
elif [[ ${1-} == -* ]]; then
  refuse "unknown option $1"
fi
(($# >= 1)) || refuse "usage: check-landed.sh [--target <ref>] [--] <worktree>..."

checked=0
landed_count=0
unlanded_count=0
refused_count=0
exit_code=0

for arg in "$@"; do
  checked=$((checked + 1))
  if [[ -z $arg ]]; then
    printf 'checkout: <empty>\n  status: refused\n  refused: empty worktree path\n'
    refused_count=$((refused_count + 1))
    exit_code=2
    continue
  fi

  rc=0
  if ((has_target)); then
    out=$("$landed" "$arg" "$target" 2>&1) || rc=$?
  else
    out=$("$landed" "$arg" 2>&1) || rc=$?
  fi

  printf 'checkout: %s\n' "$arg"
  if ((rc == 0)) && [[ $out == landed:\ * && $out != *$'\n'* ]]; then
    landed_count=$((landed_count + 1))
    printf '  status: landed\n  %s\n' "$out"
  elif ((rc == 1)) && [[ -n $out ]] && ! grep -qv '^unique: ' <<<"$out"; then
    unlanded_count=$((unlanded_count + 1))
    if ((exit_code < 1)); then
      exit_code=1
    fi
    printf '  status: unlanded\n  %s\n' "${out//$'\n'/$'\n  '}"
  else
    refused_count=$((refused_count + 1))
    exit_code=2
    printf '  status: refused\n'
    if [[ -n $out ]]; then
      printf '  %s\n' "${out//$'\n'/$'\n  '}"
    else
      printf '  refused: landed.sh exited %d\n' "$rc"
    fi
  fi
done

printf 'summary: checked=%d landed=%d unlanded=%d refused=%d (read-only comparison; not removal permission)\n' \
  "$checked" "$landed_count" "$unlanded_count" "$refused_count"
exit "$exit_code"
