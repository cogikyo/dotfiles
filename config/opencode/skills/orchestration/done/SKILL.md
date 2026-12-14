---
name: done
description: Use on /done, an explicit close request, or when COLLAB.md's Finishing rules call for a close offer.
---

# Done

Collab prepares the session, then asks the user how to finish.
Every `done` trigger, including a proactive offer, pre-approves the comment pass and retro assessment but never closure.
Git operations follow Collab's `Git` rules.

## Comments

When this session changed code, send `build/scribe` a comment-only audit of exactly those changed hunks.
Fix or delete stale comments; add one only where a reader would otherwise form a wrong belief.
Skip when no code changed or a scribe pass already ran after the last edit.

## Commit

Load `commit` and commit this session's reviewed work.
Ask one question with the `question` tool only when ownership of a path or hunk is unclear.
Leave other sessions' work dirty and skip when nothing is left.
Push where COLLAB.md needs no yes; report unpushed commits.

## Finished

Judge in-session, without subagents, using the Qualify bar in `../../improve/retro/SKILL.md` over this session and its children.
Drop candidates this session already fixed.
Name qualifying candidates and explain that closing defers them to `/improve` with `ISSUES`.
When none qualify, say so in one line.

Recheck **Finishing** in `COLLAB.md` before a proactive offer.
On `/done` or an explicit request, warn about blockers before asking: active user or dependency holds, uncommitted work, open lanes, pending decisions, or unaddressed retro findings.
Warn that closing removes landed worktrees and branches, stops processes in session scratch, and deletes that scratch.
It also closes finished lanes, turns drive off, and tags this session.

Ask the user directly with one single-choice `question` headed `Finished`, even under drive.
Recommend the close state that fits the outcome, or **Keep open** if closing looks mistaken.

- **Close as Done** (`closed`): the work landed.
- **Close as Research** (`research`): the result is findings rather than changes.
- **Close as Archived** (`archived`): the session was shelved and nothing landed.
- **Keep open**: stop here.
- **Retro first**: load `retro` and run live mode with its own confirmation and approval steps.
  - Commit approved changes under **Commit**, then return to the state choice when the retro finishes.

When the form queues, end the turn with the full reply and wait for the user's selection.
Only a clear **Close as** answer to this form authorizes the remaining steps for the selected state.
On **Keep open**, dismissal, withdrawal, failure, or no clear answer, leave the session open without cleanup, lane closure, `drive_off`, or tagging.
Follow **Finishing** in `COLLAB.md` for when to start `done` again.

## Knowledge base

Mail COGIKYO SCRIBE any cogikyo decisions or facts this session has not already sent, following `cogikyo`; skip when there are none.

## Cleanup

For each worktree this session tree created or worked in, skip any another open session is working in and follow `../../git/worktrees/SKILL.md`'s finished-task guard.
Run `../../git/worktrees/landed.sh <worktree>`; on exit 0, remove the worktree and delete its branch under that skill; on exit 1, keep it and report the unique paths; on exit 2, keep it and report the refusal.

Run [cleanup.sql](cleanup.sql) unchanged through `tools.opencode.sessions` inside `execute` with `query: "sql"`, `?1` = root session ID and `?2` = now − 3 days in epoch milliseconds.
Select existing `/tmp/opencode/<name>` paths with `shared = 0`; keep `shared = 1` paths and any of unclear ownership without asking (`REFUSALS` hides sessions from the shared check).
Keep `/tmp/opencode` itself.
Keep any `/tmp/opencode` path that `grep -r` finds cited in `/home/cullyn/cogikyo/docs/`, including the containing directory selected for deletion.
Record count and size, then stop processes whose working directory or arguments point into the selected paths.
Delete selected `/tmp/opencode/<name>` directories with `rm -rf -- /tmp/opencode/<name>`.
Write each selected path literally, without trailing slashes; do not build a path array or pass deletion targets through a loop.

## Close

Load `clear-lanes` and close finished lanes under its judgment.
Call `drive_off` even when drive looks off.

## Tags

Call `tools.opencode.session_tag` through `execute`, omitting `sessionID`.
Pass the user's selected `state` and all applicable `flags` in lowercase.
Use `[]` when none apply; `flags` replaces current flags except `REFUSALS`, and omitting it keeps existing ones.

Add each flag that applies:

- `FIX`: the work repaired a bug or regression.
- `ISSUES`: retro candidates were deferred or friction remains unresolved.
- `REVIEWME`: landed work deserves a later look, such as a risky or unreviewed change.
- `TODO`: follow-up work remains.
- `REFUSALS`: the session's content made a model stop or refuse; this excludes its history from agents' session-history queries.

## Report

Report commit OIDs, pushes sent and commits left unpushed for approval, retro outcome and deferred candidates, worktrees removed and kept with unique paths or refusal reasons, scratch paths removed (count and size), paths kept as shared or unclear, dirty state left, and the tag written.
