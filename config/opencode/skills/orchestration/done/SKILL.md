---
name: done
description: Use when Done needs guidance on cleanup, blockers or flags. Routine offers use the done tool directly.
---

# Done

Follow **Finishing** in `COLLAB.md`. Only the user can choose to close.

## Before the offer

For code changes without a final comment pass, send `build/scribe` a comment-only audit of the changed hunks.
Commit reviewed work and push under **Git**. Leave unrelated work alone.
Send any outstanding knowledge-base facts under `cogikyo`.
Active jobs, running lanes or pending input block the offer. Explain the blocker even on an explicit request.

Skip resource checks when none are known.
For worktrees outside automatic cleanup, follow `worktrees`' normal finished-task, ownership and removal rules before offering.
Report unique paths or refusals and any unpushed commits.
On a closing choice the plugin rechecks eligible worktrees and local branches before removal.
It detaches an unchanged artifact binding without deleting the artifact.

## Scratch

Done neither stops scratch processes nor deletes scratch.
Report known leftovers. Never infer cleanup consent from an offer, dismissal or close choice.
Only for separately authorized cleanup of known session paths:

1. Check sharing with [cleanup.sql](cleanup.sql) unchanged via `tools.opencode.sessions` in `execute` (`query: "sql"`, root ID, then three days ago in epoch ms).
2. Keep shared, missing or uncertain matches. `REFUSALS` hides sessions from the check.
   Keep `/tmp/opencode` and any directory containing paths cited in `/home/cullyn/cogikyo/docs/` (check with `grep -r`).
3. Record count and size. Stop only authorized processes whose working directory or arguments point into selected paths.
4. Use `rm -rf -- /tmp/opencode/<name>` with one literal owned path per command, no trailing slash, array or loop.
   Report removals and what remains.

## Tags

Recommend Done for landed work, Research for findings or Archive for shelved work.
Use Double-check for uncertainty about completion.
Pass `flags: []` or add applicable flags once:

- `fix`: repaired a bug or regression.
- `reviewme`: landed work merits review.
- `todo`: task follow-up remains.
- `issues`: name unresolved, reusable process problems in `summary` for `/improve`.
  Use only existing context: user corrections, repeated misses or costly failures.
  Skip fixed issues. Never load or delegate a retro for Done.

Done preserves all existing flags but cannot add `refusals`.
If session content caused a model to stop or refuse, use `tools.opencode.session_tag` with `add: ["refusals"]` on this root before offering.
This hides the session and its descendants from agent history queries.
