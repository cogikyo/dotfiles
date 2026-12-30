---
name: workflow
description: Use to write, run or change a workflow plan, including any work with parallel lanes, conditions, joins, or bounded repair, and launches of two or more children other than scouts. One builder then one reviewer on a small job Cullyn requested doesn't trigger a plan on its own.
---

# Workflow plan

## Declare the work

Every workflow plan has a title, then a required summary of one to three sentences.
Open the summary with `Draft · `, `Land · ` or `Ship · ` and what could go wrong; the tool refuses a summary without that opening.
Pick the word from **Stakes** in `/home/cullyn/dotfiles/config/opencode/collab/ROUTING.md`.
Then say what the work achieves and why it matters to the user; never restate the title or describe scope, constraints, shape, or step interactions.
The transcript wraps the summary; the approval view wraps the entire proposal.
Blank lines are ignored; the renderer supplies the graph and styling.
It flags invalid declarations inline, including unknown keys or step numbers, duplicate numbers, and missing child models.
Start each step at column zero as `number owner: headline`, with a unique positive integer, normally in order.
Write **every headline**, including the workflow heading, as **`Title: context`**.
Use a **Title Case** title of **2–4 words** and at most **20 display cells**; the renderer emphasizes it.
The tool refuses colon-less headlines over 20 cells.
Keep the workflow heading's context, its tagline, to at most **32 display cells**; the tool refuses a longer one.
Keep checklist items under about 70 characters, with no trailing periods.
Before offering a plan, check model availability, branch or worktree state, and active deploys or locks as relevant.
Put checks that must wait in the first step, before the work that depends on them.
Pass the whole plan as the **`propose` string** of a lone `workflow` call and end the turn.
Add `ready: true` when the plan can start. Otherwise **Double-check** comes first.
With `ready: true`, add `recommend: "focus"` to recommend **Lock in** when Cullyn wants to steer decisions.
Omit it to recommend the normal start.
The string starts at the title line and needs no fence markers; the tool never reads a plan from reply text.
Only the root session can propose.
Only Cullyn starts a plan, even for read-only work, with [a clear yes in chat](#a-yes-in-chat) or either start on its card.
**Build it** (Draft), **Land it** or **Ship it** starts normally. So does a chat yes, whatever you recommended.
**Lock in** (terminal) or **Collab** (Lab) starts the same plan in Focus for that run.
Keep the same seats, reviews and Go choices.
Either start ends an Owner's discussion mode.
Only Cullyn can leave Focus during it, with `/focus` or `<leader>z`.
Decisions you brought to him stay his, even after Focus ends.
Do not bundle a proposal with `question`, `questions` or `done`.
**Double-check** authorizes no start: recheck relevant repo, deploy and model state, then pass a fresh full plan as the `propose` string of a lone `workflow` call.
Run the plan in the approval notice, including the provider, model and effort Cullyn picked on Start.
Don't rewrite it to apply his picks.
If an edited start fails, report the reason and all his picks. A new attempt needs a fresh card.
For Feedback or older requests to edit models, apply the requested changes to a new full plan and propose again.
Explain any unavailable choice instead of substituting a model or effort.
**Delay** grants nothing and leaves chat open with an optional reason; do not repeat immediately or set a timer, and reassess on a later useful turn before proposing again.
**Dismiss** or Esc leaves the same review in **Waiting**. Don't offer a duplicate.
Chat can close the card, but a clear yes still starts its plan.
One yes starts one plan once. Never treat a technical withdrawal or blocked start as a refusal.
After the approval notice, recheck relevant live state if needed and check `workflow({})` before dispatch.

- **Owners:** `self` for Collab's work, `gate` only for Collab's own decisions, and `you` for user actions and approvals.
- **Children:** use `role/scope lane provider/model#variant` or `role/scope provider/model#variant` as the owner.
  - Roles are `build`, `review`, `scout`, and `verify`; scope is the agent name after the slash.
  - Name an optional lane in bare kebab-case without brackets, such as `preset-tests`; omit it for a one-shot child.
  - Omit `#variant` for default effort.
  - Launch and resume with `step` and the exact agent and lane. The card pins the model and effort without fallback.
- **Details:** indent each line by two spaces under its step.
  - Use `- text` for what the step does; builder checklists name the files or behavior they change.
  - Warn builders about likely failures in their step. Mark guesses so they don't read as requirements.
  - Use `done: text` only for specific acceptance beside a checklist, never as the only detail line; omit generic verdicts.
  - Use `after: 1 2` for dependencies; omission defaults to the previous step.
  - Give **parallel steps explicit `after:`** dependencies, or `after: none` for independent roots.
  - Joins wait for all predecessors; `if: condition` steps form an exclusive alternative and are required only when selected.
  - Give a step an `if:` when you may need to skip it.
  - Use `repair: 1 max 2` on a gate for bounded repair, or `repair: 1 2 max 2` for parallel lanes that each resume only when they have findings.
  - Repair targets must be **upstream** of their gate.
- **Ships:** list only pushes, deploys and posts needing his yes, one per line under their step (eight per plan max).
  - `push: [go|ask] <repo path> <remote> <branch>[ force]`
  - `deploy: [go|ask] <action> <repo path> <environment>`, or `~/dotfiles master (OpenCode plugins)` as the whole target.
  - `post: <one line of JSON>` with the fields a `publish` post takes, or a few plain words when the text isn't written yet.
  - `go` suggests approving it when the plan starts, and `ask` or no word leaves it for a card. Only Cullyn decides, with its switch or [in chat](#a-yes-in-chat).
  - Posts, and pushes and deploys for a sensitive repo, start as Ask me whatever the line says.
    So does a deploy whose repo has no readable `origin`.
  - A force push or a post without its text always asks, so write a post in full when you want it approved with the plan.
  - Name one exact destination. Leave root commands out, since they never qualify.

Gate and review checklists name concrete risks, invariants, and failure modes to look for in evidence, never the inputs they read.
Approvals, commits, and Collab bookkeeping are headline-only; omit checklists, `done:`, and `if:` for conditions already implied by Collab's process.
Repair routing, limits, reruns, and evidence invalidation are process mechanics, not step prose.

## A yes in chat

`workflow({ yes: "<his exact words>" })` starts the last plan you offered, as you offered it, even if his message closed its card.
Quote his newest words since the offer.
On editable cards, Feedback in either client always requests changes and sends no local picks.
Only a newer message in chat can start that plan.
On older cards, words on the card without a model change can still count.

- **A clear yes** tells you to run that plan as it stands.
  - Praise, a question, "great, but…" or a yes to something else isn't one. If it isn't clear, leave the plan unstarted.
- **A yes that asks for a change** gets the changed plan on a new card.
  - Only if he says to run it anyway, start it, then call `change` in the same turn with that message's ID as `said`.
  - Words typed beside a model he changed on the card can't start it.
- **Every push, deploy and post asks later**, unless the same message says the change can go live.
  - Then add `ship: true`, which starts the plan's `go` lines as Go.
  - Posts, force pushes and anything in a sensitive repo still ask.
- **Propose again** if he stopped, dismissed or delayed the plan, or asked for a double-check.
  - Do the same if you took it back or the running plan has changed since. A plan you replaced can't start.
- **Tell him** in your next message which words you took as his yes. He can still stop the plan.

## Ship from a plan

- When a step with a Go item is ready, call `publish` with that exact effect. It runs without a card.
- If any item in the set has no matching Go, he reviews the whole set, so offer Go items apart from the rest.
- A Go works once, even if its effect fails. Never retry it. Offer it again for a card.
- These turn unused Go items back to Ask me:
  - Changing the item, its step or any step before it.
    - A push keeps its Go when only the number of repair rounds a gate allows changes.
  - Skipping a review, verify, gate or `you` step before it.
- Ending, stopping or proposing the plan again cancels every one.

## Split the work

Start from the final outcome and work backward through its real dependencies.

1. Split the work into coherent scopes that deserve their own lane or one-shot.
2. Freeze the interfaces that let scopes run in parallel, and put shared changes in an earlier foundation step or a later integration step.
3. Name each step's write scope, checks, and repair limit.

Shared files such as schemas, registries, lockfiles, and generated outputs usually want one owner or a serial order.
Stop and report when two scopes turn out to need the same design change.

## Process judgment

Size each workflow to the headroom `workflow` reports.
Judge the actual work: wide, cheap steps can fit where a few deep sequential steps cannot.
End each workflow at a commit, compaction into the next workflow, a `you` gate, or done.

Use `you` only when Cullyn has a specific decision to make or action to take.
Before assigning `you`, test the exact outcome or action against his holds and against **Boundaries** in `COLLAB.md`.
Assign covered checks, locks, sequencing, routine delivery or deployment, and verification to `self`, keeping delegated work on its actual lane.
Put a `verify/decide` step before an approval boundary nothing covers yet, or a `you` step in Focus.
Keep each distinct approval separate through its dedicated gate under **Asking** in `COLLAB.md`, using `questions` only when none applies.
Honor prohibitions, deferrals, and holds by omitting the barred action or stopping before it instead of creating a `you` step or re-ask.
Say what runs on its own. Giving it a ship line turns it into a card.

At each phase boundary, including after a commit and before ending the workflow, check for ready `you` steps and other open decisions.
Follow **Asking** in `COLLAB.md` for each outstanding decision, including confirmation that Cullyn reviewed finished work.
Use a separate `questions` card with `wait: true` and `approval: true` for each ready user decision without a dedicated gate.
Name what to review, where to find it, and what the answer decides.
An answer covers only the decision asked about. Check what remains on that step and the others.
Check chat first and return to the same open card only if work still needs the answer.
Honor declines, deferrals, chat choices, and manual handoffs without asking again.

Continue independent approved steps even while another lane runs.
Check returned results before marking steps done.
If only a work dependency remains, use the `park` skill now and preserve explicit peer holds.
Owners, PMs and Maintainers can stand by only between assignments, never on a blocked step.
When the request is complete and nothing needs Cullyn, end the workflow and follow Collab's **Finishing** rules.

Keep ordinary workflows small; add design, review, or verification steps only when they change the result.
A proposal shows its checks, destructive intent, dependencies, parallel steps, and repair limits.
For a wave of an approved workflow, list its step numbers instead of re-rendering.

Keep cheap checks inside their owning step, avoid splitting one assignment by file, and check parallel write scopes for overlap.
A gate marks only Collab's routing, acceptance, or repair-versus-return decision; routine report receipt needs none.
Name each repair's owner and invalidated evidence in Collab's repair brief, not the card; record its limit through `repair: … max K`.
Tie dependency guarantees to source locations and the exact version in use.
Denied permission and missing approval return a blocker unless an approved permitted route remains.

## Repair

Mark the rejecting gate failed and call `workflow({ repair: [n…] })` for its repair targets before relaunching them.
This spends the gate's repair round and reopens the targets and all downstream steps, whose evidence must be renewed.
After a small repair to Land work, the builder's before-and-after check and your read of the diff can close a `review/` step that already ran.
Run it again for Ship work, a redesign or a conflicted rebase.
When the rounds run out, `verify/decide` picks what happens next, or Cullyn in Focus.
After a yes to more rounds, raise the gate's `max` with `workflow({ change })`.

Hold dependent work until the Git boundary it needs is finished, so later lanes use the committed baseline.

## Change a running plan

`workflow({ change: "<whole plan>", said: "msg_…" })` replaces the running plan at once, keeping finished steps and running lanes.
It shows Cullyn a one-line diff and never opens a review.
**Protected steps** are `review/`, `verify/`, `gate` and `you` steps with no `if:`.

- **Leave out `said`** outside Focus when the change keeps the goal, the stake and every check, such as swapping a capped seat or adding repair rounds `verify/decide` approved.
- **Pass `said`** with the ID of his message asking for the change, sent in this session after the plan started. The `yes` that started it counts only for `change` in that same turn. These need it:
  - Replacing or dropping his pick of provider, model or effort. This needs a message after Start.
    - Keep his picks in later proposals too, even at a cap. Wait or ask him to replace one.
  - Lowering the stake, from Ship to Land to Draft.
  - Removing, skipping or loosening a protected step, or ending the plan before each one is done.
    - Its headline, `done:` lines, checklist items and place in the order all stay. Adding checklist items is fine.
  - Adding a step the checks don't cover, as described below.
  - Any change while Focus is on.
  - Skipping any step without an `if:` in a Focus plan, or ending one with unfinished steps.
- **Propose again** for a new title or goal, a higher stake, or when no plan is running.
  - For a new title, first end the running plan with `workflow({ end: true })` in its own call.
  - Judge by the work: steps that drift from the goal or belong to a higher stake count, even if the title and stake word stay the same.

**Cover new work** by wiring its `after:` so it can't go around the checks.

- A `review/` or `verify/` step has to wait for the new step, directly or through other steps.
  - Use one already in the plan, or add one. It can't have an `if:`.
  - In a plan with neither, a `gate` or `you` step that was already there counts. A new one never does.
- A new `self` step for release or cleanup can wait for every protected step instead, but a new `build/` step can't.
- New `scout/`, `review/`, `verify/`, `gate` and `you` steps are exempt, and so is any step in a plan with no protected steps.
- If the tool refuses a new step, fix its `after:` yourself instead of asking him.

**A finished step keeps its mark** only while its headline, details and owner stay word for word the same.
Renumbering or moving it is fine.

- A finished `review/`, `verify/`, `gate` or `you` step also reopens when any step before it is added, changed or reopened.
  - Run it again on the new work, or ask Cullyn again for a `you` step.
- If you reworded a work step after finishing it, mark it done again when its result still holds.
- A step is ready, and can be marked done, only once every step before it is done or skipped. Skip the `if:` steps you didn't pick.

**Only add to a running lane's step.**
Keep its role, scope, lane name and checklist items as they are, and put new items at the end.
You can reword its headline, but tell the lane.

**Skip a step instead of dropping it** when a check waits for it and the work doesn't need it.

**Give a swapped step a new lane name** when its lane already ran, because that lane can't resume on another seat.

The tool can't tell what his message meant, so never cite one that didn't ask for the change.
**Not now** on a Publish card isn't `said`: hold that step and leave the plan as it is.
Of the Publish answers, only one that asks for changes counts.
Never move a review to a model that built the work; if none is left, hold the review.
