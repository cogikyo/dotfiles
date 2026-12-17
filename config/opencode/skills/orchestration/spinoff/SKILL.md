---
name: spinoff
description: Use when offering or creating a separate top-level session for work with its own objective, owner, or lifecycle, including during /regroup.
---

# Spinoff

A spin-off moves a concern into its own top-level session, which runs unattended until the user opens it.

## Delegate or spin off

- **Delegate (`subagent`)** when the work serves this session's objective and returns here.
  - Run bounded research that feeds an existing workflow as a child step there, including in a PM's workflow.
  - Follow `ROUTING.md` for lanes, one-shots, and permitted helpers.
  - Size, helper use, or edits across repos or worktrees alone do not warrant a spin-off.
- **Offer a spin-off (`session_create`)** when the work needs its own objective, owner, or lifecycle.

> [!IMPORTANT] Each new top-level session needs the user's explicit yes, even under Drive.
>
> A direct request or approval in this conversation counts, including a yes to the spin-off in a `/regroup` form.

## Prepare

- **Directory:** pick the target directory and check its `git status`.
  - When both sessions would edit the same checkout, propose a separate worktree or a read-only start.
- **Title:** use a concise Title Case title, never all caps unless the user asked to pin it.
- **Model:** omit `model` to keep this session's model, unless the user asked for another.
- **Turn:** pass `prompt` to start read-only: scout, load `recommended`, then propose.
  - Have the designated session get approval through `question` before edits unless the user already approved the work.
  - Grant execution only when the user pre-approved it for the spun-off task.
  - Omit `prompt` only when the user asked to leave the session idle.

## Brief

The new session sees none of this conversation, so the prompt carries everything it needs:

- **Origin:** `Spun off from <parent title> (<parent session ID>).`
- **Goal:** the user's own words, quoted where available, with hedges kept as hedges.
  - Name the agreed final outcome and the evidence needed to verify it.
- **Context:** file paths, commits, branches or worktrees, and findings so far.
- **Exclusions:** what stays with the parent, including dirty paths not to touch.
  - If you restrict changes to other sessions, metadata, or user data, explicitly allow the spin-off's own `done` steps.
- **Authority:** what may proceed now and who routes any next approval.
  - For a temporary hold, name the dependency, what it blocks, and what releases it.
- **Coupling:** whether the parent depends on the result.
  - When coupled, tell the new session to `mail` back when the result is ready.
  - When independent, say no mail back is needed.

A research report completes the assignment only when the report itself is the agreed outcome.
Tell the spin-off to send any required final handoff, then follow **Finishing** in `COLLAB.md` to offer closure in its own session without waiting for the parent to finish.

Honor explicit user holds and ongoing responsibilities.
Don't withhold the offer just because follow-up is possible.

## Create and clean up

1. Call `tools.opencode.session_create` inside `execute`; never use `opencode api`.
2. Remove the concern from this session's scope and workflow.
   - Drop it from the standing file too, keeping only a pointer when this session waits on it.
3. Report the session ID, title, directory, whether a turn started, and what stayed here versus what moved.
