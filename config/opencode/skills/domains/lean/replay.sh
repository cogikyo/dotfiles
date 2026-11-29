#!/usr/bin/env bash
set -euo pipefail

exec python3 -IB - "${OMA:-$HOME/math/open-math-agents}" "$@" <<'PY'
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

oma = Path(sys.argv[1]).resolve()
args = sys.argv[2:]
usage = "usage: replay.sh [--golf] <dir> <id>... | replay.sh pick <lo> <hi> [n]"
problems = {p["id"]: p for p in json.loads((oma / "data/catalog.json").read_text())["problems"]}

if args[:1] == ["pick"]:
    if len(args) not in (3, 4):
        sys.exit(usage)
    try:
        lo, hi, n = map(int, (args + ["10"])[1:4])
    except ValueError:
        sys.exit(usage)
    if not (0 <= lo <= hi and n >= 0):
        sys.exit(usage)
    sys.path.insert(0, str(oma / "tools"))
    from prooflen import length, strip

    for id in sorted(problems):
        if not n:
            break
        p = problems[id]
        if p["kind"] != "known" or not p["module"].startswith("FormalConjectures."):
            continue
        proof = oma / "proofs" / f"{id}.lean"
        if not proof.is_file():
            continue
        source = proof.read_text()
        if "OMA.answer" in source or "OMA.disproof" in source or "theoremOMA.solution:" not in strip(source):
            continue
        size = length(proof)
        if lo <= size <= hi:
            print(id, size, p["difficulty"], " ".join(p["title"].split())[:60], sep="\t")
            n -= 1
    sys.exit()

golf = args[:1] == ["--golf"]
if golf:
    args = args[1:]
if len(args) < 2:
    sys.exit(usage)
seat, ids = Path(args[0]), args[1:]
for id in ids:
    if id not in problems:
        sys.exit(f"unknown catalog id: {id}")
    if golf and not (oma / "proofs" / f"{id}.lean").is_file():
        sys.exit(f"no merged proof for {id}")

seat.mkdir(parents=True, exist_ok=True)
for name in ("data", "reductions", "statements", "tools"):
    link, target = seat / name, oma / name
    if link.is_symlink() and link.resolve() == target.resolve():
        continue
    link.symlink_to(target, target_is_directory=True)
for name in ("proofs", "scratch"):
    directory = seat / name
    if directory.is_symlink():
        sys.exit(f"expected a real directory: {directory}")
    directory.mkdir(exist_ok=True)

with TemporaryDirectory(dir=seat / "scratch") as tmp:
    staged = Path(tmp) / "proof"
    for id in ids:
        dest = seat / "proofs" / f"{id}.lean"
        if dest.exists() or dest.is_symlink():
            continue
        if golf:
            staged.write_bytes((oma / "proofs" / dest.name).read_bytes())
        else:
            p = problems[id]
            staged.write_text(f"import {p['module']}\n\ntheorem OMA.solution : type_of% @{p['decl']} := by\n  sorry\n")
        os.link(staged, dest)
        staged.unlink()
PY
