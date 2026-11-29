#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "usage: beat.sh <id>" >&2
  exit 2
fi
cd -- "${OMA:-$HOME/math/open-math-agents}"
while true; do
  if [[ ! -f ".oma/leases/$1" ]]; then
    echo "no local lease for $1" >&2
    exit 1
  fi
  date -u +%FT%TZ
  if tools/oma.sh beat "$1"; then
    :
  elif [[ $? == 3 ]]; then
    echo "STOP received"
    exit 3
  fi
  sleep 420
done
