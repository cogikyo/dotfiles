# Routing

## Precedence

**The user's picks** of model, effort, or account override this page.
Pass `fallback: []` to `subagent` for a user pick, even when the pick is on a workflow card.
Otherwise `model` and the `step` card name preferences, in that order, for a new child.
Omit `model` on follow-ups to keep the lane's actual seat.

## Models

Roughly ordered by the user's current trust and preference, which changes often.
Each model's first line sets its default effort; Effort and Agents say when to leave it.

1. **Opus**, `claude/claude-opus-5-6`
   - **Default:** `high--xhigh`, and `xhigh` when Opus orchestrates.
     - With headroom, try `max` for hard, tool-heavy builds or UI work from a visual reference.
   - Our strongest model and first choice to orchestrate and for hard builds.
   - Dependable across a wide range of tasks, with a good balance of speed and cost.
   - It can overcomplicate a solution.
   - It can be more thorough than appropriate, both a strength and a weakness.
     - When it misfires, it causes churn and wastes time and tokens.
   - Some cryptography, number theory, and pretraining requests fall back to Opus 5.5.

2. **Astra**, `openai/gpt-6.3-astra`
   - **Default:** `high` for delegated work, `xhigh` when Astra orchestrates.
     - Use `medium` for well-specified patches or docs that reconcile multiple sources.
     - Try `low` for short, well-defined prose edits.
   - Especially good at design and at problems other models struggle to solve.
   - It can overcomplicate reviews and give up too early on a fix.

3. **Neon**, `agy/gemini-4-neon`
   - **Default:** `high--xhigh`.
   - Our best troubleshooter, especially for crashes, slowdowns, and stubborn bugs.
   - It builds as well as Opus and tends toward simpler results, though it runs slower.
     - Gemini caps can kill a build mid-run, so check headroom before a long one.
     - It can get eager to refactor from light suggestions, so cap scope in the brief.
   - It runs through a bridge that forwards its agent prompt and instructions.
     - It gets OpenCode's tools, including forms, mail, `terminal`, delegation, and Code Mode `execute`.
     - OpenCode runs those calls as for Opus, with the same hooks and permissions.
     - Its own file and shell tools skip some of that handling.
       - Its edits skip the formatter, so name the format command in its brief.
       - Its reads skip nearby `AGENTS.md` files, so name the local ones in its brief.
       - A declined call ends its turn as completed, so check what it finished.
     - The bridge is still new, so tools and delegation may misbehave for a while.
       - Report each problem right away so the bridge gets fixed.
   - Its prose runs wordy, but does get the picture, good for first drafts to get things right.
     - With a precise prompt and extra emphasis, it writes well, and it reviews docs well.

4. **Fable**, `claude/claude-fable-5-2`
   - **Default:** `high`.
     - `medium` often suits quick builds. `xhigh` rarely earns the extra time and cost.
   - Consider it for UI design when Astra usage is tight.
   - Otherwise, use it only on request or to spend Anthropic credit quickly during overclock.
     - A banked Fable-only reset is the usual reason.

5. **Helium**, `agy/gemini-helium`
   - **Default:** `xhigh`.
   - A fast scout for bounded factual questions.
   - It runs through Neon's bridge, with the same tool gaps.

6. **Grok Bot**, the `grok-bot` skill
   - A cloud agent, not a model: Collab runs it through the skill, and `subagent` cannot launch it.
   - **Strengths:** web research, filling out forms, and tasks a direct model call does badly.
   - **Bots:** each one can specialize, so new bots extend this list.
   - **Accounts:** xAI and Cursor both have it, but use only xAI for now.

7. **Sonnet**, `claude/claude-sonnet-5-6`
   - **Default:** `xhigh`; avoid `medium`.
   - Use it only in the cases listed under Scout.

8. **Grok 4.7**, `cursor/grok-4.7` or `xai/grok-4.7`
   - **Default:** `high`. Use it directly only on councils.
   - For X search, web scouts and verifiers call `x` instead of running on Grok.
     - When xAI is capped, tell web scouts to skip `x`.

## Effort

Each default is a starting point, and stepping up or down per task should be common.
A range such as `high--xhigh` means picking per launch, by how open or costly the task is.
An agent's note wins over the model's default.
Usage a lower effort saves goes to other threads, so always try to fit each launch to its task.

- **Step down** for well-specified work, or when speed matters more than depth.
  - Patches and other fully specified edits should almost never run above `medium`.
  - Keep `medium` for doc edits that reconcile multiple sources.
  - Lower effort misses things and hallucinates more easily, so keep it off open questions.
- **Step up** when a pass at the default got it wrong, or a miss would be costly.
  - Higher effort runs slower, so hold back while quick iteration is expected.
- **Keep a lane's effort** on resume, unless the task changed enough to be worth a cache rewrite.
  - Changing effort invalidates an Anthropic lane's cache, so the next request rewrites it.
  - One-off children start fresh, so pick their effort freely.
- Use **`max`** only on request or where the model's entry recommends it.
- **`low`** rarely pays, except on Astra for short, well-defined prose edits.

## Stakes

Pick 1:1, Draft, Land, or Ship before picking agents, since it sets how much process the work gets.

- Open every workflow summary with `Draft · `, `Land · ` or `Ship · `, and say what could go wrong.
- Check the stakes again before the work reaches anyone new or starts having real effects.

In workflows, put effort into the build and its checks before adding optional reviews.
Add a pass only for a concrete risk the required reviews and checks won't cover.

Never have a model **review its own build**, at any stakes.
After the builder settles, check `lanes` before choosing or resuming a reviewer.
Exclude every builder model in `model` and `used`, including earlier models before a quota switch.
Pass `fallback: []` for a builder standing in for review, since its role permits routine switches.

### 1:1: in the seat together

The user steers each round, often on an experiment.

- Make the change, show it, and take the next note.
- Edit directly or keep one builder, and skip the workflow, reviews, and decider.
- Run only the check that shows it works.
- It sets only the **pace**.
  - Before risky work goes live, run its Land or Ship checks, even with the user watching.

### Draft: make it work

It has to work, but it doesn't have to be perfect, and it will likely be simplified later.
Nobody depends on it yet: UI drafts, preview pages, design rounds, and read-only tools.

- **One builder** runs the smallest check and renders visual work before handoff.
- No review or design decider runs before the **user has seen it**.
- The user's feedback goes back to the **lane that built it**.
- Once the user wants to keep it, run **one review seat**, mostly to simplify it.
  - Run another round only if the user asks or the first finds a blocker.
- A private deploy for the user's feedback stays in Draft, including on Lab.
  - Commit and push first if the authorized deployment requires it.
  - Keep all required checks, safeguards, and push approvals.
  - Deployment approval alone doesn't authorize a sensitive push.
  - Auth and schema changes still follow Land or Ship.

### Land: unlikely to break anything

A mistake here is easy to notice, contain, and undo.
Most work that goes live belongs here, especially when little depends on it:
routine deploys, databases, schemas, background services, and auth or network edges.

- Run **one review seat** before landing.

### Ship: hard to take back

A mistake here could cost money, expose secrets, damage other people's data, or be hard to reverse.
It also covers deploys that are hard to stop once they fail, and boot or sign-in changes that could lock the user out.

- Run **two review seats** on different models, and **verify/** before it ships.
- Code quality, maintainability, and dryness matter more here.

## Agents Scopes

An agent is a role: a prompt, its tools, and what it may write.
Focused roles make the most efficient use of context.
Pick the agent for the job, then the model from its family's defaults.
Effort comes from the model's default, unless the family or a note under the agent sets its own.

Give Opus the most important builds, especially when the approach is still open.
When usage allows, delegate well-defined work to Astra and Neon to spread the load.

When Astra gets stuck on a technical problem, give Neon the failure and what Astra tried.
If Neon built the change, it can diagnose and fix it, but another model reviews it.

### ㊐Scout

Scouts manage context: they churn through noisy sources and hand back the signal.
A report curates what matters, what to ignore, where to read, and a suggestion.
It's a fast, cheap lead, not the source of truth, so read what it points at before relying on it.

> [!INFO] Defaults
>
> - **Ordinary scouts:** prefer Helium, even under Anthropic overclock.
>   - Use Sonnet only when Helium is unavailable.
> - **Main source:** each scout starts from its own source and adds others when they help.
> - **Parallel scouts** on one problem start from different sources.
> - **One-shot, always:** a fresh scout per question, never resumed with feedback.
> - **Escalate** to Neon or Opus only for a `scout/code` answer that has to be right.
> - **Extra seats** can widen a critical scout, as Seats and Councils describes.
> - **Brief:** one factual question, its bounds, required evidence, and a stopping point.

- `scout/general`: the first pass when the target is unclear.
  - It finds the edges and names focused scouts.
  - It skims files, instructions, dirty and recent work, sessions, and outside docs.
- `scout/code`: how local code behaves, from source and Git history, with `file:line` evidence.
  - It traces every path a value or call can take, past what text search finds.
  - It also finds the shared library or existing pattern a change should reuse.
  - Also use it for context-heavy Git archaeology and routine shell or multi-file sweeps.
- `scout/session`: what one session decided or left open, or who is working where.
  - **Routine Park, role and title checks:** prefer Sonnet, then Helium.
    - If neither is available, use an eligible open-source model approved for these checks.
    - Pick each model explicitly with `fallback: []` to prevent automatic model switches.
    - For Park, ask whether to regroup first, which park kind fits, and what to carry forward.
    - The scout advises only. The main session checks consent and takes any action.
- `scout/web`: the options and prior art for a need, or one specific doc.
  - Beyond a one-doc lookup, pair it with Grok Bot, the best web scout.
  - For doc/direct links, a sub agent scout is often enough.

### ㊌Build

Builders write in their own lanes: shell, network, and edits.
Its brief points it at that agent's prompt for the lens, and says whether it may write.
Building depends most on context, so the orchestrator picks per task from these defaults.

> [!INFO] Defaults
>
> - **Any eligible model** can build, and the agent below sets the effort.
> - **Opus:** first choice for `build/owner`, difficult builds, and visual direction.
>   - Often use `xhigh` for substantial builds with a clear scope.
> - **Neon:** first choice to fix bugs and performance problems. Also strong at design.
> - **Astra:** a strong choice for open design questions.

When Astra delegates a fix to Opus, pass the observed failure and how to check the fix.
Leave out speculative changes from the review.
Return unfinished approved fixes to the owning build lane with the remaining work and check.

If the user requested Fable and it's unavailable, wait.

- `build/general`: the default, for a bounded task you already understand, usually at `high`.
  - General can stand in for a scout, reviewer, or verifier that needs repo writes.
- `build/scribe`: prose, docs, and comments, even inside a larger build.
  - Astra at `low` is worth trying for quick edits. Its brevity and clarity stand out.
  - Opus at `medium` is still a strong choice for longer drafts.
  - For a large document, Neon can draft and Opus then cuts it down.
  - Usually run an audit pass before committing changed comments or docs.
- `build/patch`: exact edits you have already worked out, at `medium`.
- `build/owner`: one large, open objective it must scope and decide for itself, at `xhigh`.
  - It adapts as it goes, with one-shot scouts and reviews along the way.
    - That fits work too unsettled to plan as a workflow up front.

### ㊋Review

Reviewers judge work and change nothing.
`review/general` reviews most changes alone, and names a focused review when a change needs depth.
Ask for findings that change the outcome for a real caller, and pass only those on.
Tell Neon which findings to fix and which to skip, or it implements the whole list.
After a repair, recheck seats whose inputs or assumptions changed, keeping required seats intact.

> [!INFO] Defaults
>
> - **Models:** never use the model that built the change.
> - **Neon:** first choice for general review, simplification, profiling, and root cause analysis.
> - **Opus:** a strong choice for well-defined reviews.
> - **Astra:** prefer a specific design question over a broad search for blockers.
> - **Effort:** step a seat up to `xhigh` on a large or risky change.

For routine reviews, check `lanes` and pass the independent Ctrl+M model IDs in `fallback`, without providers or variants.
Exclude every builder model, the other seats, and any models the review must be independent of.
If the evidence is incomplete or no independent alternative remains, pass `fallback: []`.
Omitting `fallback` on a new reviewer also locks its seat.

- `review/general`: the default for a change: bugs, cuts, and wasted work in one read.
  - Its report names the focused reviews it wants.
  - Launch them all in Ship; in Draft and Land, only for a trust boundary or an unproven blocker.
- `review/issue`: the root cause of a known problem, through a hypothesis loop.
  - It launches scouts and verifiers, including `verify/test` to reproduce.
  - Prefer Neon at `xhigh` to weigh competing hypotheses.
- `review/plan`: a design, plan, or contract before it's built.
  - It judges ownership, coupling, module trees, and how the plan fails.
  - Consider a second view when the choice changes a contract or ownership boundary.
- `review/critic`: a second pass over other reviews, on a model none of them used.
  - Run it when several focused reviews return on one change, and on plan and entropy reports.
  - It reads the user's words, tries to falsify each finding, cuts noise, and names holes.
  - Pass it the parent session ID and the review session IDs.
- `review/simplify`: deep cuts, from dead code and slop to UI words and clutter.
  - Run it on UI changes (in Draft, once the user wants to keep it), since builders usually add too much.
  - Pass the user's task, fixed constraints, and before/after renders.
  - Don't ask it to confirm the proposed layout.
- `review/profile`: making correct code faster, with workload evidence or a simpler fast form.
  - Neon is the usual seat; Opus tends to miss here.
  - After making it right, often good to make it fast.
- `review/security`: trust boundaries, with a credible exploit path behind each finding.
  - Neon is usually the best seat, and seems to refuse and raise false positives least.
  - See Refusals when Neon built the change or Gemini caps.
- `review/entropy`: a rethink of an existing mess, rather than per-change review.
  - Rare: on request, or when the orchestrator sees a simpler overall shape worth the work.
  - It runs on the strongest model available, at `xhigh`.
  - It can launch `scout/*`, `verify/general`, and `verify/source` one-shots for evidence.
- Docs, prompts, and comments go to `build/scribe` in audit mode.

### ㊏Verify

Verifiers check a stated claim, or run the real thing.
A separate QA seat is mainly for drive mode, when the user may be away.
With drive off, the user judges the interaction after the builder's own checks.
Add one when a failure is hard to reproduce, a call needs independent evidence, or the stakes call for it.
Use one before implementation when an open external claim decides the design.
Keep required tests, rendered checks, and Ship verification in either mode.

> [!INFO] Defaults
>
> - **Models:** Astra, Neon, or Opus, by usage.

- `verify/general`: the default when the right check isn't clear: source, docs, or a run.
  - It has a live shell, network, and web tools, and its edit tools reach only its scratch path.
- `verify/test`: test suites, plus temporary tests that isolate a regression outside the repository.
  - Astra is the usual seat.
  - Rerun a check only after the tree changed, and name the failure or repair it rechecks.
  - Send commands with side effects to a builder or Collab, and renders to `verify/browser`.
- `verify/decide`: settles a critical call and returns one packet.
  - Collab makes most calls itself, and launches one only on COLLAB.md's triggers.
  - Usually one fresh Opus session at `xhigh`, worth the slower pass on a hard call.
  - Usually one per change, sending repair rechecks back to the reviewer that raised the finding.
  - Launch another only when that recheck is disputed.
- `verify/source`: a claim against local or upstream source, cloning with `src get` as needed.
- `verify/browser`: rendered pages, interactions, and screenshots.
  - Name Firefox or Chromium in the brief.

### Limits

**Shell limits:** `scout/web` and `verify/browser` have no shell.
Scouts, reviewers, and verifiers edit only under `/tmp/opencode/` (decide edits nothing).
Native reads stay off hidden secrets.

- When a child names a check it shouldn't run, run it yourself or send it to `verify/general`.
  - Send it to a builder when it also needs repo writes.

**Launching:** only Collab launches children, except four agents that launch one-shot helpers.

- `verify/decide` and `build/owner` may launch reviewers, verifiers, and scouts.
- `review/entropy` may launch scouts and the general and source verifiers.
- `review/issue` may launch scouts and the general, source, and test verifiers.
- None launches builders or a decider, and their children launch nothing.
- `lanes` does not list these helpers, so these agents' reports name the ones they used.
- Their helpers run in the background and wake them on return.
  - While they wait, Collab gets a `running` notice with their interim text.

## Lanes

A lane is a named child that keeps its context, so a follow-up costs less than a fresh brief.
A one-shot is an unnamed child that reports once.

**Lane or one-shot:**

- **Lane:** every writing child, plus read-only work with follow-ups or its own concern.
  - That includes a review seat, so its recheck after a repair tests its own findings.
- **One-shot:** scouts, verifiers, `review/critic`, and other reviewers whose independence matters.
  - A scout is never a lane, since stale context bends its next answer.

### Resume or start fresh

Resume a lane when the work needs what it already knows, and start fresh when it doesn't.

- **Resume** with a delta: what changed, the feedback, and the new ask.
  - Let the lane re-read files instead of pasting them.
  - Repairs go back to the lane that built the change.
- **Start fresh** for a different owner, an unrelated concern, or independence from earlier rounds.
  - Quick fixes go to `build/patch` or a small fresh lane, not a large lane with an old cache.
- **Mind a lane's size** before resuming it, since a big lane often does better as a fresh one.
  - Past roughly 200K, prefer a fresh lane with a brief over compacting the old one.
- **Quota switches** keep the lane, its context, and its workflow step.
  - The card does not switch a resumed lane back.
  - Steer a running lane without changing its agent, model, or fallback.
  - Lanes on the retired `gemini/` provider can't resume, so close them and brief a fresh `agy/` lane.

### Sharing and closing

- Parallel lanes can **share a worktree** when their writes are mostly disjoint.
  - A failed patch means re-read and adjust.
- **Close** a lane when its work is done.
  - Lanes linked to workflow steps close with the workflow.

## Seats and Councils

One seat is the default: it can cover several concerns with one read and one report.

- **Read-only fanouts** usually stop at three leaves per question unless asked for a sweep.
- **A second seat** is mainly for Ship work, or where a note on this page calls for it.
  - Put it on a different model and split the two by risk.
  - Two seats with one model and one lens mostly repeat each other.
- **Councils** usually run on request.
  - Suggesting one is fine when a call would really benefit.
  - Give models from different providers the same brief and baseline, blind to each other.
  - Pass `fallback: []` for each seat so a cap cannot merge their choices.
  - Include Grok 4.7 often when there's room for another perspective.
    - Prefer Cursor when its `C` pool has spare capacity, otherwise use xAI if available.
    - The two providers offer the same model, so give Grok one seat.
  - When the UI direction is open, consider using `x` to find fresh design examples.
    - Bring them to the council as suggestions, not requirements.
  - In the synthesis, name the seat behind each finding and say whether it held.
  - Keep material dissent, and pass the seats to the decider as picks on a critical call.
- **OpenCode Go, free and local models:** use them as extra scouts or reviewers.
  - Add them alongside the usual seats, including in councils and workflow steps.
  - The only solo role is the open-source fallback for Park, role and title checks above.
  - Choose from available models within each route's approved scope. Use Go only with spare capacity.
  - Recommend a specialty only when `/improve` repeatedly shows an advantage on that task.
  - Never use pay-per-use Zen, even as a fallback.
  - **Free routes:** only for non-sensitive work in non-sensitive repos.
    - Stick to councils unless Cullyn approved the route for other scouting or review work.
    - Show Cullyn each new `provider/model`'s training and retention terms and get his approval.
    - Require a launcher cooldown check for that route. Check `usage_status` before launch.
    - Skip it on cooldown or if you can't check. Neither the model list nor Go usage proves capacity.
    - Pass `fallback: []`. Don't retry a limited seat or replace it with a paid one.

## Refusals

A refusal arrives as a provider error that ends the turn, not as prose.
Each provider trips on different things, so the fix is usually another provider.

- **OpenAI** refuses security reviews worded as attacks: hunt, bypass, exploit.
  - Rewording has not worked, so rerun the seat on Neon.
  - A cyber error that the harness retries mid-stream needs no action.
- **Anthropic** blocks any agent whose context holds exploit or bypass detail.
  - That has hit builders, the decider, and root sessions, not only reviews.
  - Rerun on Astra.
- **Gemini** has not refused yet, so Neon is the fallback for security review.

## Usage

A cap is a fact to weigh against the task's stakes and the reset time.

> [!IMPORTANT] When the overclock line names a provider, treat its pools as spare.
>
> - Prefer its models when fit is close, at the role's usual effort and seat count.

Only Cullyn turns overclock on or off.
Banked resets and quota windows never change it.
The line uses launch names: `claude` for every Anthropic account, or the IDs that pin one.

- **Tight usage** moves the job to a fit model on another provider.
- **Astra** is the only enabled OpenAI model.
- **Burn projection:** `usage_status` ends each projected window with a `verdict`.
  - `out`: it empties before reset, so shift work to a provider that isn't, unless overclocked.
  - `spare`: headroom will go unspent, so prefer it when fit is close, overclocked or not.
  - `track`: no change, and `burn=?` means no usable projection.
  - Capped windows and windows shorter than a day carry no projection.
- **On par:** Neon and Opus do about equally well.
  - Lean on Gemini (`agy/`) to save Anthropic headroom when it's tight.
  - Under Anthropic overclock, favor Opus for builds and scoped reviews. Keep the scout defaults.
- **Gemini:** hold back the last 10% of its weekly `W` window while that row reads `verdict=out`.
  - Past 90% used, route Neon and Helium work to another seat.
  - Automatic routing checks the cap, not the reserve.
  - The user can lift it by asking for Gemini.
- **Cursor:** the launcher checks `C` (Auto) for Grok and `O` for Opus and Sonnet.
  - The small `O` pool suits short, bounded jobs.
- Check `usage_status` before a launch outside `claude` and `cursor`.
- **Keep usage out of replies:** the plugins switch accounts, and the user already sees usage.
  - Mention a cap only when no fit model is left and the work has to stop.

**What the plugins do on their own:**

- Write `claude/<model>#<variant>`, and the lanes plugin picks the Anthropic account.
  - A direct `anthropic`, `anthropic-personal`, or `anthropic-cullyn` pick locks the lane's route.
  - The HTTP hook can still move a request. If the user forbids that, stop before launching.
- For a capped routine seat, the plugins try the same Claude model on Cursor after account failover.
  - Cursor keeps the variant if it has it.
  - Next comes the Ctrl+M queue: Opus, Astra, then Neon, at `xhigh`.
  - `fallback` narrows that queue without reordering it, and `[]` locks the seat.
- This applies to launches, idle resumes, and confirmed limits before a step emits text or tools.
  - If it stops, check the lane's work before continuing only what remains.
  - Never replay a partial step, duplicate a writer, or park a child.
- New sessions and lanes prefer eligible overclocked accounts, then the account furthest behind weekly pace.
  - Changes in pace never move an existing session.
- Claude Trend takes no new lanes at 90% of its 5-hour window.
- OpenAI Trend takes no new requests at 99% in any window.
  - Requests in flight stop at 100% or an earlier billing signal.
- A new child needs a model or a card. A cap with no safe alternative returns to the parent.

### Session models

A top-level session with a role runs on that role's default model, which its mode entry names.
That default takes precedence over the model preferences above.
After a cap moves the session, the plugin restores the default once that provider has usage again, unless the user picked the model.
Child lanes keep their resume rules under Lanes.

- **Effort:** leave it alone when the user picked it.
  - Lower unpinned effort only for a sustained mail-only stretch.
  - Restore it when substantive work arrives, and mention either change.
  - Suggest lower effort when usage is tight, without describing the quota.
- **Models:** suggest another model through `questions` when you keep missing or the user is frustrated.
  - Astra goes to Opus, and Opus goes to Astra or Neon.
  - Never switch away from your default on your own.
