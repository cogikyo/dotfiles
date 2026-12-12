---
name: spinoff
description: Use when moving an independent, distracting, or mixed concern out of this session into its own top-level session (standalone or from /regroup), instead of keeping it in a delegate lane.
---

# Spinoff

A spin-off moves a concern into its own top-level session, which runs unattended until the user opens it.

## Lane or spin-off

- **Delegate lane (`subagent`):** the work serves this session's thesis and its result returns here.
  - Use a named lane for work you own and want to resume, unless it needs edits in another repo.
- **Spin-off (`session_create`):** the concern has its own thesis, lifecycle, repo, or worktree.
  - Also spin off a concern that distracts from or bloats this session.

> [!IMPORTANT] Create a session only on the user's explicit yes, except for cross-repo edits.
>
> A direct request or a yes in a `/regroup` form counts; drive does not waive it.
> Exception: when work needs edits in another repository, spin off a session in that repository without asking so its `AGENTS.md` and local docs load.

## Prepare

- **Directory:** pick the target directory and check its `git status`.
  - When both sessions would edit the same checkout, propose a separate worktree or a read-only start.
- **Title:** use a concise Title Case title, never all caps unless the user asked to pin it.
- **Model:** omit `model` to keep this session's model, unless the user asked for another.
- **Turn:** pass `prompt` to start a propose-first, read-only turn: scout, `recommended`, then `question` before any edit.
  - Grant execution only when the user pre-approved it for the spun-off task.
  - Omit `prompt` only when the user asked to leave the session idle.

## Brief

The new session sees none of this conversation, so the prompt carries everything it needs:

- **Origin:** `Spun off from <parent title> (<parent session ID>).`
- **Goal:** the user's own words, quoted where available, with hedges kept as hedges.
- **Context:** file paths, commits, branches or worktrees, and findings so far.
- **Exclusions:** what stays with the parent, including dirty paths not to touch.
  - If you restrict changes to other sessions, metadata, or user data, explicitly allow the spin-off's own `done` steps.
- **Authority:** propose-first, or the pre-approved scope.
- **Coupling:** whether the parent depends on the result.
  - When coupled, tell the new session to `mail` back when the result is ready.
  - When independent, say no mail back is needed.

A spin-off owns its closeout even when the parent depends on its result.
Tell it to send any required final handoff, then follow **Finishing** in `COLLAB.md` for automatic `done` without waiting for the parent to finish.

Honor explicit user holds and ongoing responsibilities.
Don't add blanket bans on closing or keep a session open for possible follow-up.
For a temporary hold, name the dependency, what it blocks, and what releases the hold.

## Create and clean up

1. Call `tools.opencode.session_create` inside `execute`; never use `opencode api`.
2. Remove the concern from this session's scope and workflow.
   - Drop it from the standing file too, keeping only a pointer when this session waits on it.
3. Report the session ID, title, directory, whether a turn started, and what stayed here versus what moved.
