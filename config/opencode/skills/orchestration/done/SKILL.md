---
name: done
description: Use when the user selects Cleanup or Done needs guidance on blockers or flags. Routine offers use the done tool directly.
---

# Done

Follow **Finishing** in `COLLAB.md`. Only the user can choose to close.

## Before the offer

Commit reviewed work and push under **Git**. Leave unrelated work alone.
Send any outstanding knowledge-base facts under `cogikyo`.
Active jobs, running lanes, compaction or pending input block the offer. Explain the blocker even on an explicit request.
Done doesn't check delivery, so settle or name unlanded work yourself first.

Follow **Local cleanup** and **Finishing** in `COLLAB.md`, plus **Scratch** below for scratch summaries.
Keep each required `Cleanup:` preview line verbatim on its own line for unmerged branches or worktrees, and name any unpushed commits.
Closing detaches an unchanged artifact binding without deleting the artifact.

## After a selection

Done, Research, Retro and Archive close without another turn in this session.
Continue working, Esc and cancellation dismiss silently without starting a turn.
Offer again only on request or, unless you're a Maintainer, after materially updated work finishes.
If new input or a reload withdraws the offer, wait for a new request.

- **Double-check:** scout for unfinished work against the original ask, then offer again if ready.
- **Retro:** the server starts a fresh Collab in `~/dotfiles` after closing this session.
  - If `REFUSALS` hides this session, it stays open and no review starts.
  - The new Collab follows `retro`, asks its own questions and offers its own Done.
- **Cleanup:** follow `worktrees` and **Scratch** below for the approved list only.
  Leave changed or blocked items intact and report them under **Local cleanup**.
  Unreleased tracked copies still block a closing recommendation. Defer merged copies or arrange a handoff.
  Missing delivery approvals still block closing.

If Cleanup finishes without blockers, call `done` with `recommend: "closed"` before ending that same uninterrupted turn.
Use `todo` for remaining task follow-up. Report what you removed and what you safely left.
Only a verified Cleanup selection allows this call to close at successful idle without another offer.
Don't carry consent across other work, user input, mail, compaction or idle.
Tell the user if the tool queues another form instead. Never close via `session_tag`.

## Scratch

Before listing scratch in the preview, check it against **Local cleanup**:

1. Run `~/.config/opencode/plugins/done/scratch.ts <root ID>` to check sharing among sessions active in the last three days.
   After a timeout, rerun the check. Each run resumes where the last one left off.
   Keep the scratch after three timeouts or any other failure.
2. Keep shared, missing or uncertain matches. `REFUSALS` hides sessions from the check.
   Keep `/tmp/opencode` and any directory containing paths cited in `/home/cullyn/cogikyo/docs/` (check with `grep -r`).
3. Record count, size and purpose, and check which of your processes still use the selected paths.
   In the final cleanup paragraph of `summary`, summarize routine scratch by count, size and purpose (remove vs keep) instead of raw `/tmp/opencode` folder names; name only unique or unreproducible items.

After **Cleanup**, repeat the sharing check and stop only the listed processes still using those paths.
Use `rm -rf -- /tmp/opencode/<name>` with one literal owned path per command, no trailing slash, array or loop.
Report removals and what remains.

## Tags

Choose Cleanup or Done under **Finishing** in `COLLAB.md`.
Recommend Research for findings, Archive for shelved work or Double-check for uncertainty about completion.
For **Continue working** (`keep`), follow **Done requests** under **Finishing**.
Pass `flags: []` or add applicable flags once:

- `fix`: repaired a bug or regression.
- `reviewme`: landed work merits review.
- `todo`: task follow-up remains.
- `issues`: name unresolved, reusable process problems in `summary` for `/improve`.
  Use only existing context: user corrections, repeated misses or costly failures.
  Skip fixed issues. Use this flag to suggest a retro, never `recommend: "retro"`.
  Run or delegate a retro only on request.

Done preserves all existing flags but cannot add `refusals`.
If session content caused a model to stop or refuse, use `tools.opencode.session_tag` with `add: ["refusals"]` on this root before offering.
This hides the session and its descendants from agent history queries.
