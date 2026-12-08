# Routing

## Precedence

- **The user's picks** of model, effort, or account override this page.
- **Model order:** an explicit `model`, then the `step` card's model.

## Models

Roughly ordered by the user's current trust and preference, which changes often.
A model without an effort note follows the defaults under Effort.

1. **Fable**, `claude/claude-fable-5-2`
   - It builds important design and UX work, and takes over tasks other models struggle with.
     - It tends plans the toughest problems well, has best taste often.
   - Seat it for deciding, entropy, or select reviews only when asked or with usage to burn.
   - It costs about twice as much per token, runs slower, and can be less thorough (in a good way).
   - Its effort levels sit one step above Opus's.
     - Fable `high` roughly matches Opus `xhigh`, and `medium` matches `high`.
     - SOMETIMES Fable one level down is cheaper, better, and faster on a task than Opus.
   - Fable `xhigh` is the strongest seat here; save it for the toughest calls.

2. **Neon**, `gemini/gemini-4-neon`
   - It builds as well as Opus and tends toward simpler results, but runs slower.
     - It may do better on harder work.
     - Its first rounds carry about as many serious bugs and need repair as often after review.
     - Gemini caps can kill a build mid-run, so check headroom before a long one.
     - It can get eager to refactor, so cap scope in the brief.
   - Its review findings hold up as often as Sol's, but Sol catches more.
     - It does best at debug, simplify, and security review.
   - It runs through a bridge that withholds its agent prompt.
     - Name its role, skill files, and model choices in the brief; the delegation tool lists available agents.
     - Keep entropy and decide off `gemini/`, since they lean on their agent prompts.
   - It can delegate through `subagent` and the `lanes` tools, but has no forms, mail, or `terminal`.
   - Its prose runs wordy, so Opus stays the prose and docs default.
     - With a precise prompt and extra emphasis, it writes well, and it reviews docs well.

3. **Opus**, `claude/claude-opus-5-5`
   - The best default: the least likely to get things wrong, at a fair cost and speed.
   - It still writes sloppy, overly complex work at times, so its builds need review.
   - It can be more thorough than appropriate, both a strength and a weakness.
     - When it misfires, it causes churn and wastes time and tokens.
     - Other times that thoroughness is critical; the line is hard to judge, and Fable can help.

4. **Sol**, `openai/gpt-6.2-sol`
   - **Strengths:** running tests and commands, web work, and review.
     - Great for quicker basic reviews to catch big things, making sure adheres to standards.
   - **Findings:** precise, but its noise is valid, low-value edge cases.
     - Ask it for blocking issues; unchecked, it drives scope creep in the builder.
     - I.e., can get lost in the weeds easily, on things that don't matter at the time.

5. **Astra**, `openai/gpt-6.2-astra`
   - **Strengths:** a good review seat, thorough as a checker or on councils.
   - **Builder:** a strong coding agent; build with it more to spend OpenAI usage.
   - **Weakness:** it can miss the main point of a problem.
     - It decides critical calls less reliably than Fable.

6. **Grok Bot**, the `grok-bot` skill
   - A cloud agent, not a model: Collab runs it through the skill, and `subagent` cannot launch it.
   - **Strengths:** web research, filling out forms, and tasks a direct model call does badly.
   - **Bots:** each one can specialize, so new bots extend this list.
   - **Accounts:** xAI and Cursor both have it; use only xAI for now.

7. **Hydrogen**, `gemini/gemini-4-hydrogen`
   - A fast scout, as good as Sonnet or better, even on scouts that matter.

8. **Sonnet**, `claude/claude-sonnet-5-5`
   - **Strengths:** speed on context maps, dirty-tree reads, and bounded jobs.
   - **Effort:** avoid `medium`.

9. **DeepSeek**, `opencode-go/deepseek-v4.1-flash`
   - **Strengths:** cheap web research that finds facts other council seats miss.
     - Alone it runs slow and mid-pack, so seat it beside others.

10. **GLM 5.4**, `opencode-go/glm-5.4#high`
    - Use it for bounded code scouts.

11. **Grok 4.7**, `xai/grok-4.7`
    - **`x` tool only:** it powers X search and never runs as a child's model.
      - Web scouts and verifiers call `x` inside their own run, like a small subagent.
      - When xAI is capped, tell web scouts to skip `x`.

## Effort

Pick effort per task from speed, stakes, and usage headroom.

- **`medium`**: fully specified work when speed and cost matter.
  - It misses things and hallucinates more easily.
- **`high`**: the default; it makes fewer mistakes than `medium`.
  - It can miss things at this level, so step up when that matters.
- **`xhigh`**: often the better choice, on any agent, scouts included.
  - Use it freely when the week has usage to spare, such as near a weekly reset.
  - A bug resisting fixes also calls for it.
  - It can slow things down, so be wary when more iteration is expected.
- **`max`**: generally only when the user asks.
  - Long unattended workflows with plenty of weekly headroom may tastefully weave in a few.

## Stakes

Pick a tier per task before picking agents; it sets how much review, deciding, and verification run.
Never have a model **review its own build**, in any tier.

### Draft: build fast, the user reviews

It covers reversible internal work: UI drafts, preview or lab pages, design rounds, and read-only tools.

- **One builder** from the Build defaults runs the smallest check, renders visual work, and hands it over.
- No review or decider runs before the **user has seen it**.
- The user's feedback goes back to the **lane that built it**.
- Once the user says it works, run **one review seat**, then commit.

### Land: settle with one review

It covers internal stateful work: kiln or cogictl deploys, databases, schemas, and daemons.
It also covers auth, Tailscale, and Cloudflare edges, and dotfiles boot, lock, and startup.

- Run **one review seat** before landing, with no councils.
- Launch a decider only for **irreversible state** or disputed blockers.

### Ship: the full process

It covers work that must be absolutely correct: LeadPier, public production, stored user data, and secrets.

- Run **extra review seats**, and councils where this page calls for them.
- Launch deciders on COLLAB.md's triggers, and **verify** before it ships.

### Picking a tier

- Set the **floor** from facts; judgment can only raise it.
  - `~/LeadPier` or a sensitive AGENTS.md means Ship.
  - Deploy, database, and auth paths mean Land or higher.
- The user can **name a tier**, and it overrides the floor.

## Agents

An agent is a role: a prompt, its tools, and what it may write.
Pick the agent for the job, then the model and effort from its family's defaults.
A note under an agent overrides those defaults.

### Scout

Scouts answer an open question and change nothing, which keeps noisy results out of the parent's context.

> [!INFO] Defaults
>
> - **Models:** Neon or Opus for depth; Hydrogen or Sonnet for speed.
> - **Spread usage:** DeepSeek and GLM 5.4 make good cheap seats.
> - **Effort:** `high`; `xhigh` is fine when usage allows.

- `scout/session`: what happened in one session, or across concurrent ones.
- `scout/code`: how local code behaves, and who reads or writes what.
- `scout/web`: the options and prior art for a need; breadth over verdicts.
  - Council it: DeepSeek, Sol, Opus, and Sonnet each find sources the others miss.
  - Grok Bot is by far the best web scout; Collab runs it beside the council through its skill.
- `scout/dirty`: uncommitted work and what other sessions are touching.
- `scout/library`: whether a helper or dependency already does the job.
- `scout/context`: a first map of an unfamiliar area; skip it when the files are known.

### Build

Builders write, each in its own lane.

> [!INFO] Defaults
>
> - **Models:** Fable for substantive visual direction; otherwise Neon, Opus, or Astra, by usage.
> - **Effort:** `high`.

Use `claude/claude-fable-5-2#high` for the seat that decides the look of a new or redesigned surface, including open choices about layout, palette, motion, or brand.
An open-ended correction when the user dislikes the look takes the same route.
Keep the ordinary route for exact tweaks, ports that preserve the look, and implementation of a settled design.
A requested comparison overrides this route.
If no Fable seat is usable, name the substitute and why before proceeding; wait when the user specifically asked for Fable.

- `build/general`: the default, for a bounded task you already understand.
- `build/scribe`: prose, docs, and comments, including those inside a larger build.
  - Opus follows the prose rules best.
  - For a large document, Neon can draft and Opus then cuts it down.
- `build/patch`: exact edits you have already worked out.
  - `medium` is usually enough.
- `build/owner`: one large, open objective it must scope and decide for itself.
  - Almost always `xhigh`.
  - Give more runs to Neon for time being when headroom allows, I want to see how it does.

### Review

Reviewers judge work through one lens and change nothing.
Hand their findings to the builder as claims to weigh: it fixes what holds and may decline the rest with a reason.

> [!INFO] Defaults
>
> - **Models:** Sol, Astra, or Neon, by usage; review with a different model than the builder.
> - **Fallback:** Opus, when those seats are capped or built the change.
> - **Effort:** `high`, or one seat at `xhigh` covering several lenses.

- `review/debug`: correctness and root cause; the default code review.
- `review/simplify`: cognitive load, slop, and dead code in a diff.
  - Often run after getting things working, often worth doing Council on larger change sets.
- `review/security`: trust boundaries, with an exploit path behind each finding.
  - Each model refuses and get false positives, Neon seems least likely at this time.
- `review/architect`: system shape, boundaries, and ownership.
  - Council it almost always; the design has to make sense to more than one model.
- `review/design`: an interface against its product intent.
  - Not sure who is best at this at this time.
- `review/critic`: plans, option sets, and acceptance criteria.
  - Opus filters Sol and Astra findings well.
- `review/copy`: the words on an interface; run it before committing UI text.
  - Builders always add too much, a variation on simplify focused on removing common redundancies.
- `review/entropy`: drift across a codebase, for sweeps and retros.
  - Opus `xhigh`; Fable when the user asks or Anthropic has usage to burn.
  - It can launch its own subagents as needed to decide.
- `review/profile`: performance shape, with evidence the path is hot.
  - Add it when a change could drive heavy resource use.
  - After making it right, often good to make it fast.

### Verify

Verifiers check a stated claim, or run the real thing.

> [!INFO] Defaults
>
> - **Models:** Neon, Sol, Opus; based on usage.
> - **Effort:** `high`.

- `verify/test`: runs suites and commands, with a live shell and network.
- `verify/decide`: settles a critical call and returns one packet.
  - Collab makes most calls itself; launch a decider only on COLLAB.md's triggers.
  - Opus `xhigh` by default.
  - Fable `high` sparingly: very critical calls while the user is away, such as deploys or migrations.
  - **Council:** try Astra here too, and compare the packets to learn who decides best.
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

One strong seat at `xhigh` can cover several concerns with one read and one report.
Separate seats pay off when models catch different things or a miss costs a lot.

- **One seat** suits small fixes, concerns that share code, and tight quotas.
- **More seats** suit security, production, and design verdicts, and web research.
- **Lenses:** split seats by risk, or repeat one lens across models to compare them.
- **Duplicates:** two seats with one model and one lens mostly repeat each other.

**Why run a council:**

A council gives models from different providers the same brief, blind to each other.

- **Diversity:** one model reinforces its own blind spots; another breaks the rut.
- **Spare usage:** with quota and time to spare, an extra seat costs little; run it.
- **Comparison:** each council shows which model did better on that kind of work.
  - Trust in a model is how rarely it gets things wrong, weighed with cost and taste.
  - Design and copy need this most.

**Keep the record comparable:**

- Give every seat the same brief and baseline.
- In the synthesis, name the seat behind each finding and say whether it held.
  - A later sweep can then score each model without anyone logging by hand.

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
> - Its seats run `xhigh` by default, and `max` is fine on long unattended runs.
> - Run full councils, and use Fable on hard calls when an Anthropic account is named.
> - Prefer its models when fit is close.

The user overclocks a provider whose usage would otherwise be lost, and a banked reset that expires within 7 days turns overclock on by itself.
The line uses launch names: `claude` when every Anthropic account is on, otherwise the account IDs that pin one.

- **Spare usage**, such as near a weekly reset, buys `xhigh` and extra council seats.
- **Tight usage** means one strong seat, or the same job on another provider.
- **Sol and Astra seats** spend weekly OpenAI credits that otherwise go unused.
- **Burn projection:** `usage_status` ends each projected window with a `verdict`.
  - `out`: it empties before reset; outside overclock, shift work to a provider that isn't `out`.
  - `spare`: headroom will go unspent; prefer it when fit is close, overclocked or not.
  - `track`: no change; `burn=?` means no usable projection.
  - Capped windows and windows shorter than a day carry no projection.
- **Pairs on par:** Neon and Opus, and Hydrogen and Sonnet, do about equally well.
  - Lean to the Gemini model while Gemini has headroom; its pool is smaller.
  - Switch to the Anthropic model when Gemini runs low or Anthropic is overclocked.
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
