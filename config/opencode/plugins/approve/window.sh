#!/usr/bin/env bash
set -euo pipefail

session=$1
reason=$2
command=$3
id=$4
if [[ ! $id =~ ^[0-9a-f]{32}$ ]]; then
  printf 'turnkey request id %q is malformed\n' "$id" >&2
  exit 2
fi
prompt='#'

wrapped=$(fmt -w 72 <<<"$reason")
ticks=${reason//[^\`]/}
if ((${#ticks} % 2 == 0)); then
  wrapped=$(awk -v on=$'\e[36m' -v off=$'\e[39m' '{
    line = code ? on : ""
    n = split($0, part, "`")
    for (i = 1; i <= n; i++) {
      if (i > 1) { code = !code; line = line (code ? on : off) }
      line = line part[i]
    }
    print line off
  }' <<<"$wrapped")
fi

highlighted=$(bat --no-config --language=bash --theme=ansi --style=plain --color=always --paging=never <<<"$command" 2>/dev/null) ||
  highlighted=$command

printf '\e]2;%s\a\n \e[1;30;41m %s \e[0m\n\n' "$session" "$session"
while IFS= read -r line; do printf '   %s\n' "$line"; done <<<"$wrapped"
printf '\n'
while IFS= read -r line; do
  printf '   \e[2m%s\e[0m %s\n' "$prompt" "$line"
  prompt=' '
done <<<"$highlighted"
printf -v rule '%76s' ''
printf '\e[2m%s\e[0m\n' "${rule// /─}"

status=0
/usr/bin/sudo -k /usr/local/bin/turnkey approve "$id" || status=$?
if ((status == 0)); then color=32 glyph=✓; else color=31 glyph=✗; fi
printf '\n \e[%sm%s %s\e[0m \e[2m· Enter to close\e[0m\n' "$color" "$glyph" "exit $status"
while read -r -s -t 0.1 -n 4096; do :; done
read -r -s || true
