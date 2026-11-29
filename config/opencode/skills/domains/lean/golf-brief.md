# Golf brief: shorten a merged Lean proof

Shorten the supplied merged proof at `<sandbox>/proofs/<id>.lean` from `<merged-len>` to `<target-len>` characters or fewer.
Replacement requires an accepted proof at least 5% and 20 characters shorter, ignoring comments and whitespace.
The statement is at `<statement-path>` in `~/math/open-math-agents/.oma/formal-conjectures`; Mathlib is under `.lake/packages/mathlib/Mathlib/` there.

## Forbidden sources

Read the supplied proof, but do not read:

- `~/math/open-math-agents/proofs/`, that repo's `reductions/` files for `<id>` (including through sandbox links), or the repo's Git history.
- Any copy of `open-math-agents` on GitHub, including forks, or `lefttosolve.com` pages for `<id>`.
- Sibling sandboxes, hidden directories, or target copies under `<run-dir>` outside `<sandbox>`, or the benchmark's `baseline.md`.

## Compile and measure

Write candidates under `<scratch>` and compile them from the shared checkout:

```bash
cd ~/math/open-math-agents/.oma/formal-conjectures && lake env lean <scratch>/<name>.lean
python3 ~/math/open-math-agents/tools/prooflen.py <scratch>/<name>.lean
```

Do not edit the shared checkout or run `lake build`, `lake update`, `lake exe cache`, or `lake clean`.
For an axiom check, add `#print axioms OMA.solution` to a scratch copy only.
If permitted, save the best candidate at `<sandbox>/proofs/<id>.lean` for scoring; otherwise return it from scratch.

## Checker rules

For the final file, follow the checker rules in `join.txt`:

- Keep the first import intact; additional imports may be `import Mathlib` or `import Mathlib.*`.
- No `sorry`, `admit`, `native_decide`, `axiom`, or `opaque`.
- No double-quote characters anywhere, comments included.
- No `#` commands, `attribute`, `macro`, `syntax`, `notation`, or `elab`.
- Keep the supplied theorem line targeting `type_of% @<decl>`; only `propext`, `Classical.choice`, and `Quot.sound` are allowed axioms.

## Report (under 300 words)

- **Best candidate:** Give its path, length, and axiom report if available.
  If Lean could not run, still return the candidate as **uncompiled** with the exact error; otherwise report whether it compiled.
- **Changes:** what you changed, with characters saved by each change.
- **Dead ends:** ideas that failed to compile, and why.
