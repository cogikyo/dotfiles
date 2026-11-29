# Replay brief: reprove Lean targets

Reprove `<ordered target ids>` without seeing their merged proofs.
For each `<id>`, fill in the skeleton at `<sandbox>/proofs/<id>.lean`.
The statement is at `<statement-path>` in `~/math/open-math-agents/.oma/formal-conjectures`; Mathlib is under `.lake/packages/mathlib/Mathlib/` in that checkout.

## Forbidden sources

Reading any of the following voids the replay:

- `~/math/open-math-agents/proofs/`, files for these ids in that repo's `reductions/` (including through sandbox links), and the repo's Git history.
- Any copy of `open-math-agents` on GitHub, including forks, and `lefttosolve.com` pages for these ids.
- Sibling sandboxes, hidden directories, or target copies under `<run-dir>` outside `<sandbox>`, and the benchmark's `baseline.md`.

Allowed: Mathlib and `formal-conjectures` source, Mathlib docs, Loogle, Moogle, LeanSearch, the Lean Zulip, and general math references.

## Compile and check

Write only the assigned proof files, `<sandbox>/scratch/`, and `<sandbox>/verdict-<id>.json`.
Run no Git commands and post nothing to the network.
Test scratch proofs (`sorry` allowed) against the shared checkout:

```bash
cd ~/math/open-math-agents/.oma/formal-conjectures && lake env lean <sandbox>/scratch/<name>.lean
```

Leave the checkout untouched: do not run `lake build`, `lake update`, `lake exe cache`, or `lake clean`.
For a lock or missing `.olean`, wait 30 seconds, retry once, then report the error if it persists.

For the final file, follow the checker rules in `join.txt`:

- Keep the first import intact; additional imports may be `import Mathlib` or `import Mathlib.*`.
- Use no `sorry`, `admit`, `native_decide`, `axiom`, or `opaque`.
- Use no double-quote characters anywhere in the file, comments included.
- Use no `#` commands, `attribute`, `macro`, `syntax`, `notation`, `elab`, or `open ... in` tricks that alter the statement.
- Keep `theorem OMA.solution : type_of% @<decl>`; only `propext`, `Classical.choice`, and `Quot.sound` are allowed axioms.

Run the official check from your sandbox:

```bash
cd <sandbox> && OMA_FC=~/math/open-math-agents/.oma/formal-conjectures tools/check.sh proofs/<id>.lean verdict-<id>.json
```

Only `verdict: accepted` in the JSON counts as a pass.
Move to the next target on acceptance or after about 60 calls without a new working idea; stop at about 150 calls total.

## Report (under 350 words)

- **Per target:** Give the JSON verdict and reason (or say it was unchecked), official check count, and length from `python3 ~/math/open-math-agents/tools/prooflen.py <sandbox>/proofs/<id>.lean`.
- **Proof:** Name the lemmas or tactics that worked, how you found them, and why other approaches failed.
- **Run:** List URLs fetched, disclose any forbidden reads or confirm there were none, and note toolchain or brief problems.
