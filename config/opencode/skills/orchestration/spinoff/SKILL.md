---
name: spinoff
description: Use when suggesting or opening a separate top-level session for work with its own objective, owner, or lifecycle, including during /regroup.
---

# Spinoff

A spin-off moves a concern into its own top-level session, which runs unattended until the user opens it.

## Delegate or spin off

- **Delegate (`subagent`)** when the work serves this session's objective and returns here.
  - Run bounded research that feeds an existing workflow as a child step there, including in a PM's workflow.
  - Follow `ROUTING.md` for lanes, one-shots, and permitted helpers.
  - Size, helper use, or edits across repos or worktrees alone do not warrant a spin-off.
- **Spin off (`session_create`)** when the work needs its own objective, owner, or lifecycle.

> [!IMPORTANT] Only Owners and PMs open a session without the user's yes.
>
> Every other session asks first, in Focus or not.

Pass `requested: true` only when Cullyn asked for or approved the session itself here, including during `/regroup`.
Never infer his approval.

The one exception is an Owner or PM handing off a small job he explicitly requested in any chat.
Use the limit in **Boundaries** in `COLLAB.md`.
Read the request and later messages to check it still stands.
Quote it with its message or card ID in the brief and tell him which session took it.

Without `requested: true`, the new session only reads and plans until he starts its plan, and it can't open others.

## Prepare

- **Directory:** pick the target directory and check its `git status`.
  - When both sessions would edit the same checkout, propose a separate worktree or a read-only start.
- **Title:** use a concise Title Case title, never all caps unless the user asked to pin it.
- **Model:** omit `model` so the session follows its role's default, unless the user asked for another or the job needs one.
  - An agent's pick is temporary even when the user asked for it.
  - To pin, he picks on Lab or changes the model or effort in the terminal.
- **Turn:** pass `prompt` to start read-only by default: scout, load `recommended`, then propose a workflow.
  - Grant execution only with `requested: true`, for work Cullyn pre-approved or the small job above.
    All plan rules, holds and approvals still apply.
  - Omit `prompt` only when the user asked to leave the session idle.

## Brief

The new session sees none of this conversation, so the prompt carries everything it needs:

- **Origin:** `Spun off from <parent title> (<parent session ID>).`
  - Add one sentence the new session can give Cullyn: who asked for the work, what prompted it and what he'll get.
  - Don't credit your own ideas to him.
- **Goal:** the user's own words, quoted with their message or card IDs where available, with hedges kept as hedges.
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
   - Pass `role` at creation so the first prompt uses its default and loads the right role file.
   - Most are `contributor` with `term: "task"`.
2. Remove the concern from this session's scope and workflow.
   - Drop it from the standing file too, keeping only a pointer when this session waits on it.
3. Tell the user the session ID, title, directory, whether a turn started, and what stayed here versus what moved.
