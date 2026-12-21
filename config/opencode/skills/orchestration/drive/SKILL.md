---
name: drive
description: Use to prepare or execute an approved multi-step workflow, or whenever the harness line in your instructions says drive is on.
---

# Drive

Bring the design question back to the user when execution uncovers unresolved product design.

## Prepare

Start from the terminal outcome and work backward through real contract, implementation, evidence, and attended dependencies.

1. Split the work into coherent scopes that deserve their own lane or leaf.
2. Freeze the interfaces that let scopes run in parallel, and put shared changes in an earlier foundation step or a later integration step.
3. Name each step's write scope, checks, and repair limit.

Shared files such as schemas, registries, lockfiles, and generated outputs usually want one owner or a serial order.
Stop and report when two scopes turn out to need the same design change.

## Execute

1. Write the full `workflow` fence, call **`workflow({ propose: true })`** alone and end the turn.
   Only the user's **Run this** or **Drive this** starts a revision, even for read-only steps.
   For edits or context, show the revised fence and propose again.
2. After the approval notice, check `workflow({})`, reconcile the tree and Git state, then launch ready children with **`subagent({ …, step: n })`**.
3. Judge results at gates and record accepted, skipped, or failed steps with **`workflow`**.
4. Continue, repair through the gate, or return within the approved plan.

Continue within the approved version without asking again between internal steps.
Keep separate approvals at `you` steps and stop on a seat mismatch or cap.
Changing an agent, lane, model or effort needs a fresh workflow proposal and Run.
Return to the user when a condition has no approved next step, a repair limit runs out, or evidence breaks a design assumption.
For driven runs, use the stop rules in **Driven runs** below.

For routine delegable checks in scope, confirm permission before running the check or dispatching its owner.
This includes builds and release checks over ~10 minutes or using networked or shared services, not rewrites.
If standing permission does not cover an ask-first check, read the current harness drive line:

- **On:** launch the planned `verify/decide` step and follow **Who answers**.
- **Off:** apply `COLLAB.md`'s **Boundaries**, **Asking** and **Checks**. Ask only if permission is still missing.

Skip an unused decider step only once routing is settled.
If Drive changes, keep open questions and holds, recheck authority before acting and never relaunch a skipped step.
Check approval does not cover publishing, remote changes or restarts.

## Driven runs

Attended work stays the default; `COLLAB.md`'s Boundaries define how to read the harness drive line.
While session Drive is on, every user task in this session tree is a **driven run**, from the user's flip until the line says off.
When the harness drive line scopes Drive to one approved workflow run (started by **Drive this**), Driven runs apply only to that run and end automatically when the workflow completes, ends, is replaced, or is turned off manually.
Revisions, new workflows, `you` steps, and nondelegable stops still stay with the user.
The user's narrower words still bind while it is on, such as "ask me first" or "don't push".
Whenever drive is off, ordinary approval rules apply to the remaining work; earlier driven approvals and `verify/decide` packets stop standing in immediately.

- **What a `verify/decide` packet settles while drive is on:** its Answered for you section stands in for approval boundaries and settles whether to build an asked-about proposal.
  - Never for workflow consent, new top-level sessions, session closure, passwords, sudo, credentials, truly irreversible decisions, live-check Ready calls and verdicts, action on weekly `test-review` findings, or sensitive-repository pushes and PRs.
  - Drive changes who answers, never the goal: the active `/goal` objective, or else the user's own words for the task.

**The goal**

- A `/goal` sets the run's goal in the user's words, and the host's reviewer keeps the session working until evidence shows it is met.
  - It grants no driven authority.
- Without a `/goal`, the goal is the user's own words for the task.

**Starting**

- Follow **Execute** for every new or revised workflow. Drive cannot start one.
- A request for an explanation, comparison, or design still approves no edits, under COLLAB.md's mutation boundary.
  - When the answer leaves you holding a proposal, launch `verify/decide` to settle whether to build it; do not end on a question.

**Forks**

- At forks about how to reach the goal, take the recommended option and record the reason in the reply.
- A fork that would drop, shrink, or replace the goal is not yours to take.
  - Keep working toward the goal as worded, by another route when a probe fails, and report the alternative as a fork not taken.
  - When no route remains, end the run and report; never deliver a substitute as the goal.
- Judge **mail** from other sessions against the goal: act on what bears on it, scout it first when you cannot tell, and queue what competes with it.

**Who answers**

- For each new top-level session, seek approval through `questions` unless the user explicitly requested or approved it in this conversation.
- For session closure, follow **Finishing** in `COLLAB.md` and ask the user directly through `done`.
- For workflow consent, use `workflow` alone. `question`, `questions` and `verify/decide` cannot grant Run this or Drive this.
- At other approval boundaries, for work that grows past the goal, or when a repair limit runs out, launch `verify/decide` instead of asking.
- Ask under `COLLAB.md`'s **Asking** only for a packet's Needs you, for the stops listed above under Driven runs, and where the user's narrower words say to ask.
  - Live-check Ready calls and verdicts count among those stops.
  - Hold live UI checks for the final report unless later work depends on the verdict.
- Under an active goal, those and a goal with no route left are the only reasons to report being blocked.
- After the user answers a stop, continue the run within that answer.

**Final report**

- End each completed user task with one final report: the goal quoted beside what was reached, landed commits, forks decided and why, forks not taken, queued mail, and unpushed commits.
- The report ends that task; session Drive stays on for the next one unless the user confirms closure, whereas temporary workflow Drive ends with that workflow.

## Evidence and repair

Mark the rejecting gate failed and call **`workflow({ repair: [n…] })`** for its repair targets before relaunching them.
This spends the gate's repair round and reopens the targets and all downstream steps, whose evidence must be renewed.

## Regroup

On the user's **`/regroup`**, load `regroup`; it owns lane verdicts, compaction, and any changed workflow revision while approved steps keep running.

## Return boundaries

Hold dependent work until the Git boundary it needs is finished, so later lanes use the committed baseline.
Run `commit` at each Git boundary.
Update the user after each finished boundary or wave with the verdict, the material change, and the next action.
At the end, report accepted work, changed paths, checks and outcomes, dissent, repair counts, blockers, and residual risk.
