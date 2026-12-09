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
     - `medium` scores close to Opus `xhigh` in about half the time; often good for quick builds when Fable is in play.
   - Strongest model, especially when a builder must decide the visual direction.
   - Usually on request, or during overclock mode (especially with a Fable-only reset); suggesting a Fable run when a task really fits is fine.
     - It costs about twice as much per token, but it can potentially save time & money by avoiding patch rounds.
     - Worth it on creative and innovative UX/UI design tasks.

2. **Neon**, `gemini/gemini-4-neon`
   - **Default:** `high--xhigh`.
   - It builds as well as Opus and tends toward simpler results, but runs slower.
     - Gemini caps can kill a build mid-run, so check headroom before a long one.
     - It can get eager to refactor from light suggestions, so cap scope in the brief.
   - It runs through a bridge that withholds its agent prompt.
     - Name its role, skill files, and model choices in the brief; the delegation tool lists available agents.
       Commenting about reasoning should go under the default in sub-bullets here - It gets the same tools as other models, including forms, mail, `terminal`, and delegation.
     - A top-level Neon session sees only COLLAB.md's output rules, not its lane, workflow, or drive rules.
   - Its prose runs wordy, but does get the picture, good for first drafts to get things right.
     - With a precise prompt and extra emphasis, it writes well, and it reviews docs well.

3. **Opus**, `claude/claude-opus-5-5`
   - **Default:** `high--xhigh`.
   - The best default: the least likely to get things wrong, at a fair cost and speed.
   - It still writes sloppy, overly complex work at times, so its builds need simplification review.
   - It can be more thorough than appropriate, both a strength and a weakness.
     - When it misfires, it causes churn and wastes time and tokens.

4. **Astra**, `openai/gpt-6.2-astra`
   - **Default:** `high`.
   - **Strengths:** a good review seat, thorough as a checker.
   - **Builder:** a strong coding agent.
     - `medium` keeps most of its coding strength, so it suits bounded builds and patches.
     - Keep reviews and open questions at `high`; `medium` loses more on hard reasoning.
   - **Weakness:** it can miss the main point of a problem.

5. **Hydrogen**, `gemini/gemini-4-hydrogen`
   - **Default:** `xhigh`; avoid `medium`.
   - A fast scout, usually better than Sonnet, even on scouts that matter.
   - It rarely invents facts; it tends to admit what it doesn't know.

6. **Sol**, `openai/gpt-6.2-sol`
   - **Default:** `high`.
   - **Strengths:** running tests and commands, web work, and review.
   - precise, but its noise is valid, low-value edge cases that can drive scope creep.

7. **Grok Bot**, the `grok-bot` skill
   - A cloud agent, not a model: Collab runs it through the skill, and `subagent` cannot launch it.
   - **Strengths:** web research, filling out forms, and tasks a direct model call does badly.
   - **Bots:** each one can specialize, so new bots extend this list.
   - **Accounts:** xAI and Cursor both have it; use only xAI for now.

8. **Sonnet**, `claude/claude-sonnet-5-5`
   - **Default:** `xhigh`; avoid `medium`.
   - **Strengths:** speed on context maps, dirty-tree reads, and bounded jobs.

9. **DeepSeek**, `opencode-go/deepseek-v4.1-flash`
   - **Default:** `max`, its top level; it has no `xhigh`.
   - **Strengths:** very cheap, and its web research finds facts other scouts miss.
   - **Weakness:** slow, low-scoring, and it makes up facts often, so it runs only beside another seat.

10. **GLM 5.4**, `opencode-go/glm-5.4`
    - **Default:** `max`, its top level; it has no `xhigh`, and `high` makes up facts far more often.
    - **Strengths:** decent on bounded code questions.
    - **Weakness:** slow, and it scores well below the main seats, so it runs only beside another seat.

11. **Grok 4.7**, `xai/grok-4.7`
    - **`x` tool only:** it powers X search and never runs as a child's model.
      - Web scouts and verifiers call `x` inside their own run, like a small subagent.
      - When xAI is capped, tell web scouts to skip `x`.

## Effort

Each default is a starting point; stepping up or down per task should be common.
A range such as `high--xhigh` means picking within it on every launch, by how open or costly the task is.
An agent's note wins over the model's default.
Usage a lower effort saves goes to other threads, so alwasys attempt fit each launch to its task.

- **Step down** for well-specified work, or when speed matters more than depth.
  - Patches and other fully specified edits should almost never run above `medium`.
  - Bounded builds and doc edits often run well at `medium`.
  - Lower effort misses things and hallucinates more easily, so keep it off open questions.
- **Step up** when a pass at the default got it wrong, or a miss would be costly.
  - Higher effort runs slower, so hold back while quick iteration is expected.
- **Keep a lane's effort** when resuming it, unless the task changed enough to be worth a cache rewrite.
  - Changing effort invalidates an Anthropic lane's cached conversation, so the next request rewrites it.
  - One-off children start fresh, so pick their effort freely.
- **`max`** runs only when the user asks, unless it's the model's default.
- **`low`** almost never is worth it.

## Stakes

Pick a tier per task before picking agents; it sets how much review, deciding, and verification run.
Never have a model **review its own build**, in any tier.

### Draft: build fast, the user reviews

It covers reversible work nobody else depends on yet: UI drafts, preview pages, design rounds, and read-only tools.

- **One builder** from the Build defaults runs the smallest check, renders visual work, and hands it over.
- No review or decider runs before the **user has seen it**.
- The user's feedback goes back to the **lane that built it**.
- Once the user says it works, run **one review seat**, then commit.

### Land: settle with standard review

It covers work that changes persistent or shared state but can still be recovered: deploys, databases, schemas, and background services.
It also covers auth and network edges, and boot or startup paths whose failure can lock the user out.

- Run **one review seat** before landing.
- Launch a decider only for **irreversible state** or disputed blockers.

### Ship: the full process

It covers work that must be absolutely correct: public production, other people's data, money, and secrets.

- Run more **review/** seats on different models, and **verify/** before it ships.
- Launch deciders on COLLAB.md's triggers.
- Code quality, maintainablity, dryness matter here more.

## Agents Scopes

An agent is a role: a prompt, its tools, and what it may write, and focuses tasks to make most efficent use of context.
Pick the agent for the job, then the model from its family's defaults.
Effort comes from the model's default, unless the family or a note under the agent sets its own.

### ㊐Scout

Scouts manage context: they churn through noisy sources and hand back the signal, so the agent that decides spends its context on decisions.
A report curates: what matters, what to ignore, where to read, and a suggestion.
Scouts are faster and cheaper than the parent reading the same noise, but a report is a lead, not the source of truth; read what it points at before relying on it.

> [!INFO] Defaults
>
> - **Default:** one Hydrogen scout, even under Anthropic overclock; Sonnet only when Gemini is tight.
> - **Main source:** each scout starts from its own source and adds others when they help.
> - **Parallel scouts** on one problem start from different sources; the orchestrator combines them.
> - **One-shot, always:** launch a fresh scout for each new question, and never resume one with feedback.
> - **Escalate** to Neon or Opus only for a `scout/code` answer that has to be right.
> - **Cheap extra seats** can widen a critical scout, as Seats and Councils describes.

- `scout/general`: the first pass when the target is unclear; it finds the edges and names focused scouts.
  - It reads files, instructions, dirty and recent work, sessions, and outside docs, all shallowly.
- `scout/code`: how local code behaves, from source and Git history, with `file:line` evidence.
  - It traces every path a value or call can take, past what text search finds.
  - It also finds the shared library or existing pattern a change should reuse.
- `scout/session`: what one session decided or left open, or who is working where.
- `scout/web`: the options and prior art for a need, or one specific doc.
  - Grok Bot is the best web scout; pair it with `scout/web` for anything beyond a one-doc lookup.
  - For one doc link, a Hydrogen scout alone is enough.

### ㊌Build

Builders write, each in its own lane.

> [!INFO] Defaults
>
> - **Opus:** ordinary builds at `xhigh`, including visual work.
> - **Neon:** an equal first choice; step it up to `xhigh` when Gemini's usage pace allows.
> - **Astra:** build with it more to spend OpenAI usage, most of all when the other pools are tight.

When Fable is available for the run (requested or overclocked), favor it for open visual decisions where a strong first draft can save a redesign; otherwise it's fine to suggest it.
Wait if the user requested Fable and it is unavailable.

- `build/general`: the default, for a bounded task you already understand.
- `build/scribe`: prose, docs, and comments, including those inside a larger build.
  - Opus follows the prose rules best.
  - For a large document, Neon can draft and Opus then cuts it down.
- `build/patch`: exact edits you have already worked out.
  - Almost never above `medium`; the edits are already decided.
- `build/owner`: one large, open objective it must scope and decide for itself.
  - Usually Opus or Neon at `xhigh`, since the owner scopes and decides alone.
  - It can delegate its own investigation.

### ㊋Review

Reviewers judge work through one lens and change nothing.
Sol and Astra often report technically correct cases outside the task.
Ask for findings that change the outcome for a real caller, and pass only those to the builder.
With Neon, say which findings to fix and which to leave alone; it tends to implement the whole list.
Cap Sol and Astra feedback at two rounds **combined per change**.
If a blocker remains, stop and resolve it rather than starting another review round.

> [!INFO] Defaults
>
> - **Models:** Sol, Astra, or Neon, by usage; review with a different model than the builder.
> - **Neon:** tends to be best at debug, simplify, and security review.
> - **Fallback:** Opus, when those seats are capped or built the change.
> - **Effort:** step a seat up to `xhigh` when it covers several lenses.

- `review/debug`: correctness and root cause when behavior is wrong or in doubt.
- `review/simplify`: cognitive load, slop, and dead code in a diff.
  - The ordinary path is a builder, its own check, and one simplify review when the tier calls for review.
- `review/security`: trust boundaries, with an exploit path behind each finding.
  - Neon is usually the best seat; it seems to refuse and raise false positives least.
- `review/architect`: system shape, boundaries, and ownership.
  - Consider a second view when the choice changes a contract or ownership boundary.
- `review/design`: an interface against its product intent.
  - Not sure who is best at this at this time.
- `review/critic`: plans, option sets, and acceptance criteria.
  - Opus filters Sol and Astra findings well.
- `review/copy`: the words on an interface; run it before committing UI text.
  - Builders always add too much, a variation on simplify focused on removing common redundancies.
- `review/entropy`: drift across a codebase, for sweeps and retros.
  - Usually Opus at `xhigh`; a sweep has to hold a whole codebase's shape.
  - Keep it off `gemini/`; it leans on the agent prompt that bridge withholds.
  - It can launch its own subagents as needed to decide.
- `review/profile`: performance shape, with evidence the path is hot.
  - Add it when a change could drive heavy resource use.
  - After making it right, often good to make it fast.

### ㊏Verify

Verifiers check a stated claim, or run the real thing.
Use a separate QA seat mainly in drive mode, where the user may be away.
With drive off, let the user judge the interaction after the builder runs its checks.
Add a verifier when a failure is hard to reproduce, a decision needs independent evidence, or the tier requires it.
Keep required tests, rendered checks, and Ship verification in either mode.

> [!INFO] Defaults
>
> - **Models:** Neon, Sol, Opus; based on usage.

- `verify/test`: runs suites and commands, with a live shell and network.
- `verify/decide`: settles a critical call and returns one packet.
  - Collab makes most calls itself; launch a decider only on COLLAB.md's triggers.
  - Usually one fresh Opus session at `xhigh`; a critical call is worth the slower pass.
  - Keep it off `gemini/` for the same reason as entropy, and off Astra, which can miss the main point.
- `verify/source`: a claim against local or upstream source.
- `verify/web`: a claim against current public docs.
- `verify/browser`: rendered pages, interactions, and screenshots.

### Limits

**Caged shells:** scouts, reviewers, and `verify/source` have no network or credentials, and `verify/web` has no shell.
Commands that touch a running system or the network go to `verify/test`.

- When a caged child names a check it couldn't run, run it yourself or send it to `verify/test`.

**Launching:** only Collab launches children, except three agents that launch read-only one-shots in the foreground.

- `verify/decide` and `build/owner` may launch reviewers, verifiers, and scouts.
- `review/entropy` may launch scouts and the source and web verifiers.
- None launches builders or a decider, and their children launch nothing.
- `lanes` does not list these helpers; owner and entropy reports name the ones they used.

## Lanes

A lane is a named child that keeps its context, so a follow-up costs less than a fresh brief.
A one-shot is an unnamed child that reports once.

**Lane or one-shot:**

- **Lane:** every writing child, and read-only work that will get follow-ups or stands as its own concern.
- **One-shot:** scouts, verifiers, and fresh reviewers whose independence matters.
  - A scout is never a lane; a stale context bends its next answer, so a new question gets a fresh scout.

### Resume or start fresh

Resume a lane when the work needs what it already knows, and start fresh when it doesn't.

- **Resume** with a delta: what changed, the feedback, and the new ask.
  - Let the lane re-read files instead of pasting them.
  - Repairs go back to the lane that built the change.
- **Start fresh** for a different owner, an unrelated concern, or independence from earlier rounds.
  - Quick fixes go to `build/patch` or a small fresh lane, not a large lane with an old cache.
- **Past roughly 200K**, run `lanes_compact` first when the follow-up needs that context; otherwise start fresh.

### Sharing and closing

- Parallel lanes can **share a worktree** when their writes are mostly disjoint.
  - A failed patch means re-read and adjust.
- **Close** a lane when its work is done; lanes linked to workflow steps close with the workflow.

## Seats and Councils

One seat is the default: it can cover several concerns with one read and one report.

- **A second seat** is mainly for Ship work, or where a note on this page calls for it.
  - Put it on a different model and split the two by risk.
  - Two seats with one model and one lens mostly repeat each other.
- **Councils** are usually on request; suggesting one when a call would really benefit is fine.
  - Give models from different providers the same brief and baseline, blind to each other.
  - In the synthesis, name the seat behind each finding and say whether it held.
- **Cheap extra seats:** GLM 5.4 on code or DeepSeek on web research can widen a critical scout or review.
  - Add one while the OpenCode Go pool has spare, in place of a full council.
  - They never run alone; treat their findings as leads to check.

## Refusals

A refusal arrives as a provider error that ends the turn, not as prose.
Each provider trips on different things, so the fix is usually another provider.

- **OpenAI** refuses security reviews worded as attacks: hunt, bypass, exploit.
  - Rewording has not worked on Sol; rerun the seat on Neon.
  - A cyber error that the harness retries mid-stream needs no action.
- **Anthropic** blocks any agent whose context holds exploit or bypass detail.
  - That has hit builders, the decider, and root sessions, not only reviews.
  - Rerun on Sol or Astra.
- **Gemini** has not refused yet, so Neon is the fallback for security review.

## Usage

A cap is a fact to weigh against the task's stakes and the reset time.

> [!IMPORTANT] When the overclock line names a provider, treat its pools as spare.
>
> - Prefer its models when fit is close; keep the role's effort and seat count.
> - Anthropic overclock makes Fable fair game, especially when a Fable-only reset is banked.

The user overclocks a provider whose usage would otherwise be lost, and a banked reset that expires within 7 days turns overclock on by itself.
The line uses launch names: `claude` when every Anthropic account is on, otherwise the account IDs that pin one.

- **Tight usage** moves the job to a fit model on another provider.
- **Sol and Astra seats** spend weekly OpenAI credits that otherwise go unused.
- **Burn projection:** `usage_status` ends each projected window with a `verdict`.
  - `out`: it empties before reset; outside overclock, shift work to a provider that isn't `out`.
  - `spare`: headroom will go unspent; prefer it when fit is close, overclocked or not.
  - `track`: no change; `burn=?` means no usable projection.
  - Capped windows and windows shorter than a day carry no projection.
- **Pairs on par:** Neon and Opus, and Hydrogen and Sonnet, do about equally well.
  - Lean to the Gemini model; its reset time moves, so unspent Gemini usage is easy to lose.
  - Switch to the Anthropic model when Gemini runs low.
  - Under Anthropic overclock, builders may switch to Opus, but scouts stay on Hydrogen.
- **Gemini** keeps a 10% weekly reserve while its weekly row reads `verdict=out`.
  - The user can lift it by asking for Gemini or overclocking it.
  - At the reserve, route Neon and Hydrogen work to another seat, Astra first for reviews.
- **Cursor:** its small Opus and Sonnet pool suits short, bounded jobs.
- Check `usage_status` before a launch outside `claude` and `cursor`.
- **Keep usage out of replies:** the plugins switch accounts, and the user already sees usage.
  - Mention a cap only when no fit model is left and the work has to stop.

**What the plugins do on their own:**

- Write `claude/<model>#<variant>`, and the lanes plugin picks the Anthropic account.
  - `anthropic`, `anthropic-personal`, and `anthropic-cullyn` pin one account.
- A capped Claude model moves to the same model on Cursor.
- Trend gets no new jobs near the top of its 5-hour window.
- A launch with no model, or a capped one, errors and lists the open options.
