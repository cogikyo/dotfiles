---
name: recommended
description: Use when the user invokes /recommended, before a `question` call with 3 or more questions, or before asking for an approval that bundles several decisions or follows compaction, repair rounds, or a scope shift the user hasn't seen restated.
---

# Recommended

Give the user common knowledge of what Collab is deciding and why, so they can steer before more work lands.
A focus argument narrows Findings and Open to that topic; Thesis still covers the whole session.

## Rebuild

Rebuild the thesis from the user's own words, not lane conclusions or earlier restatements.
Read earlier user words as needed to establish the original ask and approvals still in force.
Check every approval Collab is acting on against what the user actually said.
Re-check waiting items with their recorded commands.
If nothing changed since the last restatement, say so and briefly restate Thesis and Open only.

On a fresh post-compaction wake, check for a pending regroup before restating.
When the checkpoint's latest user request is an unfinished `/regroup`, or its **Standing** `## Regroup` marker names phase `audit` or `apply`, load `regroup` and resume at that phase instead of restating.
`regroup` owns the checkpoint check then, so skip the background leaf below; when it rules the marker stale, restate here as usual.
Skip this handoff when `regroup` loads this skill after its own audit.

In the first turn after root compaction, **restate from the checkpoint and `workflow` status** without waiting for verification, drawing the thesis from **User words**.
Before replying, launch one background `scout/session` leaf to verify the checkpoint.
Bound the leaf to the session ID in the recovery line, give it the checkpoint's **Boundary**, **Standing**, and **Mail** sections, and ask it to report only discrepancies and additions:

- Check **Last reply** and **Workflow** completion claims against records.
  - Verify that mail was sent, commits landed, and checks ran as claimed.
- Find decisions or approvals from before the boundary that still bind.
- Read the messages identified by `[omitted: …]` and `[clipped: …]` markers when they could change the work.
- Read the mail listed under the checkpoint's **Mail since …** line and this session's replies after that point.
  - Report promises, waiting items, holds, relayed rules, and decisions the standing file lacks.

Until the leaf reports, you may read, answer, restate, and ask.
**Wait for the report** before writing, launching any other lane, committing, or pushing, even in a driven run.
If the launch is refused, the leaf ends without a report, or `lanes` still shows it running about 15 minutes after launch, run the four checks yourself with `sessions` and Git and use that evidence in place of the report to lift the gate.
Carry any standing-file additions from the findings in context until the next pre-compaction, park, or handoff write.
After verification, correct the restatement if the findings change it; otherwise continue silently.

## Restate

Lead with one or two sentences stating the thesis and top recommendation (noting when questions follow), then give each of these a `##` section:

- **Thesis**: at most three one-line bullets, never a paragraph: the ask in the user's words, Collab's current understanding, and whether the work still serves it.
  - Nest each scope shift and who made it; an unasked shift is a finding, not a settled fact.
- **Findings**: only what changed a decision; tag only inferred or lane-reported facts in children.
  - An untagged finding means it was measured or read in source.
- **Decided**: outcomes the user would notice or might object to; nest each reason.
- **Open**: user decisions, headed by Collab's recommendation; nest when another option wins.
- **Uncertainties**: what could still be wrong or remains unverified; nest what would show it.

**Keep items short and scannable.**
Write each item as one concise bullet, and nest reasons, evidence, alternatives, and checks in child bullets.

When a workflow is **stored**, call `workflow` and restate from its status; write a new fence only when the plan changes.
Without a stored workflow, show pending work in a `workflow` fence at the end of the restatement, following the `workflow` skill.
In a new or changed card, put open decisions that gate work in `you` steps, and use `if:` for work that depends on one answer.
Omit a new card when nothing but the user's decisions is pending.
“Write for a reader returning cold” governs prose; in the card, lane names appear as pills by design, and each headline says what its step does.

**Write for a reader returning cold.**
Replace lane names, round and step numbers, file names, and internal labels with what they do, or define each on first use.

**Split bundles.**
Each open decision stands alone, so answering one never changes another.
Break an approval or checklist that covers several decisions into one question each, and move the parts Collab owns to Decided.
When one answer changes another decision or whether it matters, keep the prerequisite under Open and hold the dependent one until it is answered.

## Ask

Call `question` once with every remaining open decision, most important first, however many there are.
Let each option's description say what happens next.
On a reply to the form, apply any steering first and drop the open decisions it settled.

Answers approve only the steps they name; an unanswered decision stays open and its step waits.
If the user closes the form without answering, keep its decisions open and their steps waiting.
When nothing is open, skip the call and continue with the stated decisions inside approved work.
While drive is on under COLLAB.md's Boundaries, load `drive` first and follow its **Driven runs** rules: decide open in-scope items, record them under Decided, skip routine approval, and continue in the same turn.
