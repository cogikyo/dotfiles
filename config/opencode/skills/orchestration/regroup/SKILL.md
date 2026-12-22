---
name: regroup
description: Use when the user invokes /regroup, asks to regroup or refocus, or asks for a multi-step reset combining compaction, session review, recommended, questions, and a workflow revision when the plan changes.
---

# Regroup

Regroup resets a long session around the user's thesis: compact, audit the session against the user's words, settle open choices with independent questions, then revise the workflow only when the plan changes.
Each phase defers to the skill or tool that owns it, so their rules apply here unchanged.
`/regroup` approves the lane cleanup, the compaction, and the read-only audit; spin-offs and changes to the goal wait for the user's answers.
The approved workflow keeps its progress and running lanes throughout.
Ready-step reminders never override the checkpoint, the audit or an unresolved scope decision; continue approved work that no open question affects.
A focus argument narrows Findings and Open as it does for `recommended`.

## Order

On the server's **Park release** cue, load `recommended` if needed and go straight to Phase 2 without compacting.
For a valid `phase: apply` marker, run only its **Park release** checks before Phase 4 instead.

Otherwise run the phases in order, with the first turn ending at compaction and the wake resuming at Phase 2.

- **Skip compaction** when the session just compacted or the user says so, such as "no compact" or "already compacted".
  - Run Phase 1 without the standing-file write and compaction, then continue to Phase 2 in the same turn.
- **Flip the order** when the user asks to review or answer questions first, such as "review first" or "questions first".
  - Run Phase 1 without the standing-file write and compaction, then Phases 2 and 3.
  - After the user answers, write the marker with `phase: apply`, then compact.
  - On wake, go straight to Phase 4 without repeating the audit or its questions.

## Marker

The standing file's `## Regroup` section tells a post-compaction wake where to resume:

- **`phase: audit`:** the audit is pending; resume at Phase 2.
- **`phase: apply`:** the answers are in; resume at Phase 4.
  - Record any changed draft plan with steering and spin-offs applied. It isn't running yet.
  - When it is too long, record the user's answers and the message ID of the last applied `workflow` call, `propose` or `change`.
  - On wake, read that call's plan with `sessions` and apply the answers to rebuild the draft.
- Record the originating request, focus, and order overrides in either phase.

Ignore a stale marker when a later user request superseded its request, a newer plan or change already applied it, or the workflow ended.

## Phase 1: Prep and compact

1. Load `clear-lanes` and close finished or stale lanes.
   - Keep running or still-needed lanes, and note active writes or stalls for Phase 3.
2. Update `~/.local/state/opencode/standing/<session ID>.md` under COLLAB.md's **Standing file** rules.
   - Add the marker with `phase: audit`.
3. Call `compact({ requested: true })` and end the turn.

## Phase 2: Grounded audit

On wake, run the audit before restating anything.
On **Park release**, use `recommended`'s parallel scouts and **Verification gate**, adding past concerns to the same `scout/session` brief.
Otherwise launch one-shot `scout/session` bounded to this session ID and ask for both checks:

- **Checkpoint verification:** with a current checkpoint, pass its **Boundary**, **Standing**, and **Mail** sections.
  - Ask for the four checks under `recommended`'s **Checkpoint verification**.
  - Without a checkpoint, brief the scout from live session history, standing notes, and open mail.
- **Past concerns:** each concern, bug, question, or requirement in the user's messages across the session, classified as one of:
  - **Addressed**, with the evidence that shows it.
  - **Unaddressed or dropped.**
  - **Side concern** that distracts from the thesis, as a spin-off candidate.

Outside **Park release**, read live `git status` yourself if there's no checkpoint.
In that ordinary audit, add one-shot `scout/code` after a compaction with a Ship plan, as `recommended` does.
Otherwise add it only when repo, worktree, or dirty-tree state is tangled or drifted past what the checkpoint's **Git** section or live status settles.
Wait for these read-only scouts before Phase 3 or calling `questions`, so the user gets one grounded restatement.
If a launch is refused, a scout ends without a report, or `lanes` still shows it running about 15 minutes after launch, run that scout's checks yourself with `sessions` and Git.

## Phase 3: Restate and ask

Use `recommended` (load it now if needed) to restate from the audit.
Skip its regroup handoff and any recovery checks the audit covered.

- Rebuild **Thesis** from the user's own words.
- List every unaddressed past concern under **Findings** or **Open**, so none is dropped silently.
- Give each open lane a verdict of **resume**, **start fresh**, or **close**.
  - Judge from its result, remaining task, running state, and context size.
  - Reconcile running children before replacing or closing them, and give fresh children full briefs.
- Raise spin-off candidates under **Open** and on separate cards only when the audit found a side concern.
  - Offer spin off, keep here, or drop or park; ask nothing about spin-offs when none exist.
- Use `questions` for unresolved choices only. Leave workflow consent to Phase 4.

Use `questions` with `approval: true` and `wait: true` for any change to his goal, and for any spin-off unless you're an Owner or PM.
Settle other open choices under COLLAB.md's **Boundaries**.

## Phase 4: Act on answers

On a `phase: apply` wake, first check the checkpoint's latest user words and **Mail** for holds or steering sent during compaction; when nothing changed, skip a second audit and its questions.
With a running Ship plan, still launch `recommended`'s two scouts and pass its **Verification gate** first.

1. Load `spinoff` for each approved spin-off and remove that concern from this session's scope and workflow.
   - On a resumed `phase: apply`, first check recent sessions with `sessions` and reuse any spin-off this regroup already created.
2. Close lanes with a **close** verdict through `lanes_close`.
3. When the answers change the plan, follow **Change a running plan** in the `workflow` skill.
   - With no workflow stored, propose one for the remaining work, unless it's Focus work, which needs none.
   - When the plan is unchanged, continue its approved steps.
   - When nothing remains and a workflow is stored, call `workflow({ end: true })`; with none stored, make no workflow call.
4. Once a new plan is approved, or right away when none was proposed, remove the marker from the standing file.
   - The write moves the checkpoint's **Mail since** cutoff, so also record any promises or holds made since the audit.
5. Continue the work.
