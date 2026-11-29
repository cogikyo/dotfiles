#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 ]]; then
  echo "usage: score.sh <dir>" >&2
  exit 2
fi
oma=$(cd -- "${OMA:-$HOME/math/open-math-agents}" && pwd)
cd -- "$1"
export OMA_FC="$oma/.oma/formal-conjectures"
exec python3 -IB - "$oma" <<'PY'
import json
import subprocess
import sys
from pathlib import Path

oma = Path(sys.argv[1])
sys.path.insert(0, str(oma / "tools"))
from prooflen import length, shorter

proofs = sorted(p for p in Path("proofs").glob("*.lean") if p.is_file())
if not proofs:
    sys.exit("no proofs to score: expected files in proofs/*.lean")
score = Path.cwd() / "score"
score.mkdir(exist_ok=True)
failed = False
for proof in proofs:
    out = score / (proof.stem + ".json")
    out.write_text("")
    check = subprocess.run(["tools/check.sh", proof, out])
    try:
        result = json.loads(out.read_text())
        verdict, reason = result["verdict"], result["reason"]
    except (ValueError, KeyError):
        verdict, reason = "fault", f"checker returned {check.returncode} without a verdict"
    failed |= verdict != "accepted" or check.returncode != 0

    size = length(proof)
    merged = oma / "proofs" / proof.name
    baseline = length(merged) if merged.is_file() else None
    change = f"{100 * (size - baseline) / baseline:+.1f}%" if baseline else ""
    replaces = verdict == "accepted" and baseline is not None and shorter(baseline, size)
    print(proof.stem, verdict, " ".join(reason.split())[:60], size, baseline if baseline is not None else "",
          change, "yes" if replaces else "no", sep="\t", flush=True)
sys.exit(int(failed))
PY
