---
name: done
description: Use when the user selects Cleanup or Done needs guidance on blockers or flags. Routine offers use the done tool directly.
---

# Done

Follow **Finishing** in `COLLAB.md`. Only the user can choose to close.

## Before the offer

For code changes without a final comment pass, send `build/scribe` a comment-only audit of the changed hunks.
Commit reviewed work and push under **Git**. Leave unrelated work alone.
Send any outstanding knowledge-base facts under `cogikyo`.
Active jobs, running lanes, compaction or pending input block the offer. Explain the blocker even on an explicit request.
Done doesn't check delivery, so settle or name unlanded work yourself first.

Skip resource checks when none are known.
For worktrees outside automatic cleanup, follow `worktrees`' normal finished-task, ownership and removal rules before offering.
Report unique paths or refusals and any unpushed commits.
After a closing choice the plugin removes eligible worktrees and local branches that pass a fresh check, and leaves the rest in place.
It detaches an unchanged artifact binding without deleting the artifact.

## After a selection

Done, Research, Retro and Archive close without another turn in this session.
Continue working, Esc and cancellation dismiss silently without starting a turn.
Offer again only on request or after materially updated work finishes.
If new input or a reload withdraws the offer, wait for a new request.

- **Double-check:** scout for unfinished work against the original ask, then offer again if ready.
- **Retro:** the server starts a fresh Collab in `~/dotfiles` after closing this session.
  - If `REFUSALS` hides this session, it stays open and no review starts.
  - The new Collab follows `retro`, asks its own questions and offers its own Done.
- **Cleanup:** remove only this session's verified leftovers under **Scratch** and `worktrees`.
  - Include only eligible processes, worktrees and local branches. Preserve unrelated work.
  - Ask instead of closing if approval is missing, a sensitive push needs consent or dirty or unlanded work is at risk.

If Cleanup finishes without blockers, call `done` with `recommend: "closed"` before ending that same uninterrupted turn.
Use `todo` for remaining task follow-up. Report what you removed and what you safely left.
Only a verified Cleanup selection allows this call to close at successful idle without another offer.
Don't carry consent across other work, user input, mail, compaction or idle.
Tell the user if the tool queues another form instead. Never close via `session_tag`.

## Scratch

Report known leftovers. An offer, recommendation, dismissal or immediate close grants no scratch permissions.
The user's **Cleanup** selection authorizes only verified, exclusive session scratch and its processes.
Otherwise require separate authorization before these steps:

1. Check sharing with [cleanup.sql](cleanup.sql) unchanged, from this skill's folder in the shell. It can take a minute.
   `opencode-db - <root ID> "$(date -d '3 days ago' +%s%3N)" < cleanup.sql`
2. Keep shared, missing or uncertain matches. `REFUSALS` hides sessions from the check.
   Keep `/tmp/opencode` and any directory containing paths cited in `/home/cullyn/cogikyo/docs/` (check with `grep -r`).
3. Record count and size. Stop only authorized processes whose working directory or arguments point into selected paths.
4. Use `rm -rf -- /tmp/opencode/<name>` with one literal owned path per command, no trailing slash, array or loop.
   Report removals and what remains.

## Tags

Recommend Cleanup when finished work leaves scratch that nobody else needs, which is the usual case.
Recommend Done when there's no scratch or another session may still need it, and say in `summary` what stays and for whom.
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
