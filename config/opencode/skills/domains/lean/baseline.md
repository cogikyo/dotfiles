# Lean benchmark baseline

Reference scores and routing evidence for comparing replay and golf runs.

Run date: 2026-11-28.

| Target                                         | Seat           | Verdict  | Prooflen | Merged |  Change | Replaces |
| ---------------------------------------------- | -------------- | -------- | -------: | -----: | ------: | -------- |
| `Erdos151.erdos_151.variants.cliqueFree_three` | `replay-astra` | accepted |      795 |    395 | +101.3% | no       |
| `Erdos151.erdos_151.variants.cliqueFree_three` | `replay-neon`  | accepted |      862 |    395 | +118.2% | no       |
| `Erdos652.erdos_652.variants.product`          | `replay-astra` | accepted |     1516 |   1560 |   -2.8% | no       |
| `Erdos652.erdos_652.variants.product`          | `replay-neon`  | accepted |     4503 |   1560 | +188.7% | no       |
| `Erdos716.erdos_716`                           | `golf-astra`   | accepted |     2701 |   3974 |  -32.0% | yes      |
| `Erdos716.erdos_716`                           | `golf-neon`    | accepted |     1632 |   3974 |  -58.9% | yes      |

`score.sh` compares each proof to its merged version; replacement requires an accepted proof at least 5% and 20 characters shorter.
The cutoff was 1482 for #652 and 3775 for #716.
Collab rechecked the accepted replay and golf proofs with `tools/check.sh` and found no forbidden reads in either replay transcript.

## Evidence by role

- **Literature:** Neon `scout/web` and Noether traced Erdős #142 H2 to Theorem 1.1 of an unrefereed `openai/math` preprint; neither found a matching Lean proof.
- **Prover (Astra):** `replay-astra` (`build/general`, `high`) passed both targets in 20 tool calls, using `eq_of_dist_eq_of_dist_eq_of_finrank_eq_two` on #652.
  One official check was recorded for #151; the count for #652 was not recorded.
- **Prover (Neon):** `replay-neon` (`build/general`, `high`) passed both targets in 42 calls: 862 characters and two checks on #151, then a 4503-character coordinate proof and one check on #652.
- **Structural golf:** Caged Astra `high` (`review/architect`) cut #716 from 3974 to 2701 characters (32%) with `FarFromTriangleFree.lt_one`, `.le_card_cliqueFinset`, and one pair-incidence predicate.
- **Tactic golf:** A Gemini bridge hook conflict refused every `run_command` for caged Neon (`review/simplify` and `scout/web`), blocking its caged #716 attempt.
  Uncaged Neon `high` (`golf-neon`, `build/general`) used `grind`, `rify` with `nlinarith`, and inline constructors for the accepted 1632-character proof.
- **Event reduction:** On the Erdős #142 H2 step, the checker accepted Astra `xhigh`'s `build/general` split: `main` proved the target by finite iteration from two hypotheses.
  Sol `xhigh` and Neon `high`, independent `review/debug` seats, each found a root-only witness for H1's existential `cell` predicate: the target alone supplied the claimed density increment.
  Neon also found that H2, the polynomial budget, was a 42-line arithmetic helper.
  Astra `xhigh` (`verify/decide`) chose release; Collab posted a `DEAD END:` note, released the lease, and submitted nothing.
  The kernel checked the implication; the reviewers caught the disguised restatement of the target in H1.

## Checks for the next run

- Change the replay brief and compare Neon's #652 proof length with 4503 (Neon) and 1516 (Astra).
- Try Neon's tactics on Astra's #716 proof structure and check whether the result beats 1632.
- Test `lake env lean` from a Neon `review/simplify` seat before routing Lean work there; `scout/web` has no shell.
- Watch for stale “background tasks are failed” errors on Grok Bot's `x` pool; restarting the `x` app cleared them in this run.
  On `bot.ts` exit 3 (“selected chat changed”), use `read` instead of resending.
