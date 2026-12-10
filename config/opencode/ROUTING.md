# Routing

## Precedence

**The user's picks** of model, effort, or account override this page.
**Model order:** an explicit `model`, then the `step` card's model.

## Models

Roughly ordered by the user's current trust and preference, which changes often.
Each model's first line sets its default effort; Effort and Agents say when to leave it.

1. **Fable**, `claude/claude-fable-5-2`
   - **Default:** `high`.
     - `xhigh` rarely pays: it barely beats `high` for much more time and cost.
     - `medium` scores close to Opus `xhigh` in about half the time.
       - It often suits quick builds when Fable is in play.
   - Strongest model, especially when a builder must decide the visual direction.
   - Usually on request, or in overclock mode, especially with a Fable-only reset.
     - Suggesting a Fable run when a task really fits is fine.
     - Twice the cost per token, but it may save time and money by avoiding patch rounds.
     - Worth it on creative and innovative UX/UI design tasks.

2. **Neon**, `agy/gemini-4-neon`
   - **Default:** `high--xhigh`.
   - Top-tier model across building, review, and hard calls, so lean on it heavily.
   - It builds as well as Opus and tends toward simpler results, though it runs slower.
     - Gemini caps can kill a build mid-run, so check headroom before a long one.
     - It can get eager to refactor from light suggestions, so cap scope in the brief.
   - It runs through a bridge that forwards its agent prompt and instructions.
     - It gets OpenCode's tools, including forms, mail, `terminal`, delegation, and Code Mode `execute`.
     - The bridge runs its tools itself, so some OpenCode tool handling skips them.
       - Its edits skip the formatter, so name the format command in its brief.
       - Its reads skip nearby `AGENTS.md` files, so name the local ones in its brief.
       - A declined permission ends its turn as completed, so check what it finished.
       - As a root session, it queues no compaction when a workflow ends.
       - Its `approve` calls show no waiting card, though the phone prompt still appears.
       - Its sent mail is missing from its mail ledger, so checkpoints list answered asks as owed.
     - The bridge is still new, so tools and delegation may misbehave for a while.
       - Report each problem right away so the bridge gets fixed.
   - Its prose runs wordy, but does get the picture, good for first drafts to get things right.
     - With a precise prompt and extra emphasis, it writes well, and it reviews docs well.

3. **Opus**, `claude/claude-opus-5-5`
   - **Default:** `high--xhigh`.
   - The best default: the least likely to get things wrong, at a fair cost and speed.
   - It still writes sloppy, overly complex work at times.
     - Its builds need simplification review.
   - It can be more thorough than appropriate, both a strength and a weakness.
     - When it misfires, it causes churn and wastes time and tokens.

4. **Astra**, `openai/gpt-6.2-astra`
   - **Default:** `high`.
     - `medium` keeps most of its coding strength, so it suits bounded builds and patches.
     - Keep reviews and open questions at `high`, since `medium` loses more on hard reasoning.
   - **Strengths:** a good review seat, thorough as a checker.
   - **Builder:** a strong coding agent.
   - **Weakness:** it can miss the main point of a problem.

5. **Hydrogen**, `agy/gemini-4-hydrogen`
   - **Default:** `xhigh`; avoid `medium`.
   - A fast scout, usually better than Sonnet, even on scouts that matter.
   - It rarely invents facts, and tends to admit what it doesn't know.
   - It runs through Neon's bridge, with the same tool gaps.

6. **Sol**, `openai/gpt-6.2-sol`
   - **Default:** `high`.
   - **Strengths:** running tests and commands, web work, and review.
   - Precise, but its noise is valid, low-value edge cases that can drive scope creep.

7. **Grok Bot**, the `grok-bot` skill
   - A cloud agent, not a model: Collab runs it through the skill, and `subagent` cannot launch it.
   - **Strengths:** web research, filling out forms, and tasks a direct model call does badly.
   - **Bots:** each one can specialize, so new bots extend this list.
   - **Accounts:** xAI and Cursor both have it, but use only xAI for now.

8. **Sonnet**, `claude/claude-sonnet-5-5`
   - **Default:** `xhigh`; avoid `medium`.
   - **Strengths:** speed on context maps, dirty-tree reads, and bounded jobs.

9. **DeepSeek**, `opencode-go/deepseek-v4.1-flash`
   - **Default:** `max`, its top level, since it has no `xhigh`.
   - **Strengths:** very cheap, and its web research finds facts other scouts miss.
   - **Weakness:** slow, low-scoring, and it makes up facts often.
     - It runs only beside another seat.

10. **GLM 5.4**, `opencode-go/glm-5.4`
    - **Default:** `max`, its top level, since it has no `xhigh`.
      - At `high` it makes up facts far more often.
    - **Strengths:** decent on bounded code questions.
    - **Weakness:** slow, and it scores well below the main seats.
      - It runs only beside another seat.

11. **Grok 4.7**, `xai/grok-4.7`
    - **`x` tool only:** it powers X search and never runs as a child's model.
      - Web scouts and verifiers call `x` inside their own run, like a small subagent.
      - When xAI is capped, tell web scouts to skip `x`.

## Effort

Each default is a starting point, and stepping up or down per task should be common.
A range such as `high--xhigh` means picking per launch, by how open or costly the task is.
An agent's note wins over the model's default.
Usage a lower effort saves goes to other threads, so always try to fit each launch to its task.

- **Step down** for well-specified work, or when speed matters more than depth.
  - Patches and other fully specified edits should almost never run above `medium`.
  - Doc edits often run well at `medium`.
  - Lower effort misses things and hallucinates more easily, so keep it off open questions.
- **Step up** when a pass at the default got it wrong, or a miss would be costly.
  - Higher effort runs slower, so hold back while quick iteration is expected.
- **Keep a lane's effort** on resume, unless the task changed enough to be worth a cache rewrite.
  - Changing effort invalidates an Anthropic lane's cache, so the next request rewrites it.
  - One-off children start fresh, so pick their effort freely.
- **`max`** runs only when the user asks, unless it's the model's default.
- **`low`** almost never is worth it.

## Stakes

Pick a tier per task before picking agents.
It sets how much review and verification run.
Never have a model **review its own build**, in any tier.

### Draft: build fast, the user reviews

It covers reversible work nobody else depends on yet:
UI drafts, preview pages, design rounds, and read-only tools.

- **One builder** runs the smallest check, renders visual work, and hands it over.
- No review or decider runs before the **user has seen it**.
- The user's feedback goes back to the **lane that built it**.
- Once the user says it works, run **one review seat**, then commit.
  - Run another round only if the user asks or the first finds a blocker.

### Land: settle with standard review

It covers recoverable changes to persistent or shared state:
deploys, databases, schemas, and background services.
It also covers auth and network edges, and boot or startup paths that can lock the user out.

- Run **one review seat** before landing.

### Ship: the full process

It covers work that must be absolutely correct:
public production, other people's data, money, and secrets.

- Run more **review/** seats on different models, and **verify/** before it ships.
- Code quality, maintainability, and dryness matter more here.

## Agents Scopes

An agent is a role: a prompt, its tools, and what it may write.
Focused roles make the most efficient use of context.
Pick the agent for the job, then the model from its family's defaults.
Effort comes from the model's default, unless the family or a note under the agent sets its own.

### ㊐Scout

Scouts manage context: they churn through noisy sources and hand back the signal.
A report curates what matters, what to ignore, where to read, and a suggestion.
It's a fast, cheap lead, not the source of truth, so read what it points at before relying on it.

> [!INFO] Defaults
>
> - **Default:** Hydrogen, even under Anthropic overclock, or Sonnet if Gemini caps.
> - **Main source:** each scout starts from its own source and adds others when they help.
> - **Parallel scouts** on one problem start from different sources.
> - **One-shot, always:** a fresh scout per question, never resumed with feedback.
> - **Escalate** to Neon or Opus only for a `scout/code` answer that has to be right.
> - **Cheap extra seats** can widen a critical scout, as Seats and Councils describes.
> - **Brief:** one factual question, its bounds, required evidence, and a stopping point.

- `scout/general`: the first pass when the target is unclear.
  - It finds the edges and names focused scouts.
  - It skims files, instructions, dirty and recent work, sessions, and outside docs.
- `scout/code`: how local code behaves, from source and Git history, with `file:line` evidence.
  - It traces every path a value or call can take, past what text search finds.
  - It also finds the shared library or existing pattern a change should reuse.
  - Also use it for context-heavy Git archaeology and routine shell or multi-file sweeps.
- `scout/session`: what one session decided or left open, or who is working where.
- `scout/web`: the options and prior art for a need, or one specific doc.
  - Beyond a one-doc lookup, pair it with Grok Bot, the best web scout.
  - For doc/direct links, a sub agent scout is often enough.

### ㊌Build

Builders write in their own lanes: shell, network, and edits.
Its brief points it at that agent's prompt for the lens, and says whether it may write.
Building depends most on context, so the orchestrator picks per task from these defaults.

> [!INFO] Defaults
>
> - **Any model** can build, and the agent below sets the effort.
> - **Neon:** the usual first choice, most often correct and efficient, but slower and a bit ugly.
> - **Opus:** usually the cleanest code, but it can do too much and miss the efficient path.
> - **Astra:** working, cost-efficient code for well-specified builds, though not the best overall.
>   - It may overbuild, a hunch from its reviews not yet seen in its builds.

When Fable is requested or overclocked, favor it for open visual decisions.
A strong first draft can save a redesign, so suggesting it otherwise is fine.
If the user requested Fable and it's unavailable, wait.

- `build/general`: the default, for a bounded task you already understand, at `high`.
  - General can stand in for a scout, reviewer, or verifier that needs repo writes.
- `build/scribe`: prose, docs, and comments, even inside a larger build, often at `medium`.
  - Opus follows the prose rules best.
  - For a large document, Neon can draft and Opus then cuts it down.
  - Usually run an audit pass before committing changed comments or docs.
- `build/patch`: exact edits you have already worked out, at `medium`.
- `build/owner`: one large, open objective it must scope and decide for itself, at `xhigh`.
  - It adapts as it goes, with one-shot scouts and reviews along the way.
    - That fits work too unsettled to plan as a workflow up front.

### ㊋Review

Reviewers judge work and change nothing.
`review/general` reviews most changes alone, and names a focused review when a change needs depth.
Sol and Astra often report technically correct cases outside the task.
Ask for findings that change the outcome for a real caller, and pass only those on.
Tell Neon which findings to fix and which to skip, or it implements the whole list.
Cap Sol and Astra feedback at two rounds **combined per change**.

> [!INFO] Defaults
>
> - **Models:** Sol, Astra, or Neon by usage, never the model that built the change.
> - **Neon:** tends to be best at general, simplify, profile, and security review.
> - **Fallback:** Opus, when those seats are capped or built the change.
> - **Effort:** step a seat up to `xhigh` on a large or risky change.

- `review/general`: the default for a change: bugs, cuts, and wasted work in one read.
  - Its report names the focused reviews it wants.
  - Launch them all in Ship; in Draft and Land, only for a trust boundary or an unproven blocker.
- `review/issue`: the root cause of a known problem, through a hypothesis loop.
  - It launches scouts and verifiers, including `verify/test` to reproduce.
  - Usually Neon or Opus at `xhigh`, since it has to hold competing hypotheses.
- `review/plan`: a design, plan, or contract before it's built.
  - It judges ownership, coupling, module trees, and how the plan fails.
  - Consider a second view when the choice changes a contract or ownership boundary.
- `review/critic`: a second pass over other reviews, on a model none of them used.
  - Run it when several focused reviews return on one change, and on plan and entropy reports.
  - It reads the user's words, tries to falsify each finding, cuts noise, and names holes.
  - Pass it the parent session ID and the review session IDs.
- `review/simplify`: deep cuts, from dead code and slop to UI words and clutter.
  - Run it on UI changes (in Draft, after the user sees it), since builders usually add too much.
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
Add one when a failure is hard to reproduce, a call needs independent evidence, or the tier asks.
Use one before implementation when an open external claim decides the design.
Keep required tests, rendered checks, and Ship verification in either mode.

> [!INFO] Defaults
>
> - **Models:** Neon, Sol, or Opus, by usage.

- `verify/general`: the default when the right check isn't clear: source, docs, or a run.
  - It has a live shell, network, and web tools, and its edit tools reach only its scratch path.
- `verify/test`: test suites, plus temporary tests that isolate a regression outside the repository.
  - Sol is the usual seat, at `medium` for named commands and `high` when it picks the check.
  - Rerun a check only after the tree changed, and name the failure or repair it rechecks.
  - Send commands with side effects to a builder or Collab, and renders to `verify/browser`.
- `verify/decide`: settles a critical call and returns one packet.
  - Collab makes most calls itself, and launches one only on COLLAB.md's triggers.
  - Usually one fresh Opus session at `xhigh`, worth the slower pass on a hard call.
  - Keep it off Astra, which can miss the main point.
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
- **Lanes keep their provider and account** on resume.
  - To move a lane, close it and start a fresh one.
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
  - In the synthesis, name the seat behind each finding and say whether it held.
  - Keep material dissent, and pass the seats to the decider as picks on a critical call.
- **Cheap extra seats:** GLM 5.4 on code or DeepSeek on web can widen a critical scout or review.
  - Add one while the OpenCode Go pool has spare, in place of a full council.
  - They never run alone, so treat their findings as leads to check.

## Refusals

A refusal arrives as a provider error that ends the turn, not as prose.
Each provider trips on different things, so the fix is usually another provider.

- **OpenAI** refuses security reviews worded as attacks: hunt, bypass, exploit.
  - Rewording has not worked on Sol, so rerun the seat on Neon.
  - A cyber error that the harness retries mid-stream needs no action.
- **Anthropic** blocks any agent whose context holds exploit or bypass detail.
  - That has hit builders, the decider, and root sessions, not only reviews.
  - Rerun on Sol or Astra.
- **Gemini** has not refused yet, so Neon is the fallback for security review.

## Usage

A cap is a fact to weigh against the task's stakes and the reset time.

> [!IMPORTANT] When the overclock line names a provider, treat its pools as spare.
>
> - Prefer its models when fit is close, at the role's usual effort and seat count.
> - Anthropic overclock makes Fable fair game, especially when a Fable-only reset is banked.

The user overclocks a provider whose usage would otherwise be lost.
A banked reset expiring within 7 days turns overclock on by itself.
The line uses launch names: `claude` for every Anthropic account, or the IDs that pin one.

- **Tight usage** moves the job to a fit model on another provider.
- **Sol and Astra seats** spend weekly OpenAI credits that otherwise go unused.
- **Burn projection:** `usage_status` ends each projected window with a `verdict`.
  - `out`: it empties before reset, so shift work to a provider that isn't, unless overclocked.
  - `spare`: headroom will go unspent, so prefer it when fit is close, overclocked or not.
  - `track`: no change, and `burn=?` means no usable projection.
  - Capped windows and windows shorter than a day carry no projection.
- **Pairs on par:** Neon and Opus, and Hydrogen and Sonnet, do about equally well.
  - Lean heavily on Gemini (`agy/`) to save Anthropic headroom.
  - Under Anthropic overclock, builders may switch to Opus, but scouts stay on Hydrogen.
- **Gemini:** hold back the last 10% of its weekly `W` window while that row reads `verdict=out`.
  - Past 90% used, route Neon and Hydrogen work to another seat, Astra first for reviews.
  - Nothing enforces the reserve: a launch fails only once a Gemini window caps.
  - The user can lift it by asking for Gemini.
- **Cursor:** its small Opus and Sonnet pool suits short, bounded jobs.
- Check `usage_status` before a launch outside `claude` and `cursor`.
- **Keep usage out of replies:** the plugins switch accounts, and the user already sees usage.
  - Mention a cap only when no fit model is left and the work has to stop.

**What the plugins do on their own:**

- Write `claude/<model>#<variant>`, and the lanes plugin picks the Anthropic account.
  - `anthropic`, `anthropic-personal`, and `anthropic-cullyn` pin one account, with no usage check.
- A new `claude/` launch on a capped model moves to the same model on Cursor, without its variant.
  - Fable has no Cursor seat, so a capped Fable launch errors instead.
  - A resume never moves, and a capped lane's resume errors until you start fresh.
- Trend gets no new jobs near the top of its 5-hour window.
- A launch with no model errors; a capped one errors and lists pools with headroom.
