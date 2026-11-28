# Routing

## Precedence and Accounts

- **The user's picks** of model, effort, or account override this page.
- **Model order:** an explicit `model`, then the `step` card's model.
- **Accounts:** write `claude/<model>#<variant>` so the plugin picks the account.
  - `anthropic`, `anthropic-personal`, and `anthropic-cullyn` pin one account.

## Models

Roughly ordered by the user's current trust and preference, which changes often.
A model without an effort note follows the defaults under Effort.

1. **Opus**, `claude/claude-opus-5-5`
   - The best default: the least likely to get things wrong, at a fair cost and speed.
   - It still writes sloppy work at times, so its builds need review.
   - It can be more thorough than appropriate, both a strength and a weakness.
     - When it misfires, it causes churn and wastes time and tokens.
     - Other times that thoroughness is critical; the line is hard to judge, and Fable can help.

2. **Fable**, `claude/claude-fable-5-2`
   - Stronger than Opus on the hardest decisions and broad, open-ended reviews.
   - It costs about twice as much per token, runs slower, and can be less thorough.
   - Its effort levels sit one step above Opus's.
     - Fable `high` roughly matches Opus `xhigh`, and `medium` matches `high`.
     - Sometimes Fable one level down is cheaper, better, and faster on a task than Opus.
   - Fable `xhigh` is the strongest seat here; save it for the toughest calls.

3. **Neon**, `gemini/gemini-4-neon`
   - Unsettled: its reviews have found real bugs, but its prose can run wordy, maybe?
   - It does best at debug, simplify, and security review. Could it build well?
   - It runs through a bridge at this time that withholds two things:
     - It gets no agent prompt, so name its role and skill files in the brief.
     - It gets no delegation tools, so keep owner, entropy, and decide off `gemini/`.

4. **Sol**, `openai/gpt-6.2-sol`
   - **Strengths:** running tests and commands, web work, and review.
   - **Findings:** its reviews catch a lot but run noisy; verify ones only Sol raised.

5. **Astra**, `openai/gpt-6.2-astra`
   - **Strengths:** thorough as a checker or an extra seat on review councils.
   - **Weakness:** it can miss the main point of a problem.
     - It decides critical calls less reliably than Fable.

6. **Grok Bot**, the `grok-bot` skill
   - A cloud agent, not a model: Collab runs it through the skill, and `subagent` cannot launch it.
   - **Strengths:** web research, filling out forms, and tasks a direct model call does badly.
   - **Bots:** each one can specialize, so new bots extend this list.
   - **Accounts:** xAI and Cursor both have it; use only xAI for now.

7. **Sonnet**, `claude/claude-sonnet-5-5`
   - **Strengths:** speed on context maps, dirty-tree reads, and bounded jobs.
   - **Effort:** avoid `medium`.

8. **Hydrogen**, `gemini/gemini-4-hydrogen`
   - Fast but shallow in review, with no good read on it yet beyond simple scouts.
   - It could be better, but could be slower.
   - Use it on council scouts, so comparisons can be collected.

9. **DeepSeek**, `opencode-go/deepseek-v4.1-flash`
   - **Strengths:** web research that finds facts other seats miss, at cents a seat.

10. **GLM 5.3**, `opencode-go/glm-5.3`
    - **Weaknesses:** it leans on vendor docs in web research, and builds poorly.
    - **Effort:** pass `#high`, since it defaults to `max`.

11. **Grok 4.7**, `xai/grok-4.7`
    - **`x` tool:** it runs X search; when xAI is capped, tell web scouts to skip it.

## Agents

An agent is a role: a prompt, its tools, and what it may write.
Pick the agent for the job, then the model and effort for that agent.
An agent without a note here generally follows the Effort defaults.

**Scout** agents answer an open question and change nothing.

- `scout/session`: what happened in one session, or across concurrent ones.
- `scout/code`: how local code behaves, and who reads or writes what.
- `scout/web`: the options and prior art for a need; breadth over verdicts.
- `scout/dirty`: uncommitted work and what other sessions are touching; Sonnet is fast enough.
- `scout/library`: whether a helper or dependency already does the job.
  - Run it before a build adds a helper, a parser, or a tool.
- `scout/context`: a first map of an unfamiliar area; skip it when the files are known.
  - Cheap and fast is better here; it can map noisy areas first, which saves context for other scouts.

**Build** agents write, each in its own lane.

- `build/general`: the default, for a bounded task you already understand.
- `build/scribe`: prose, docs, and comments, including those inside a larger build.
- `build/patch`: exact edits you have already worked out; `medium` is usually enough.
- `build/owner`: one large, open objective it must scope and decide for itself; almost always `xhigh`.

**Review** agents judge work through one lens and change nothing.

- `review/debug`: correctness and root cause; the default code review.
- `review/simplify`: cognitive load, slop, and dead code in a diff.
- `review/security`: trust boundaries, with an exploit path behind each finding.
- `review/architect`: system shape, boundaries, and ownership.
- `review/design`: an interface against its product intent.
- `review/critic`: plans, option sets, and acceptance criteria.
- `review/copy`: the words on an interface; run it before committing UI text.
- `review/entropy`: drift across a codebase, for sweeps and retros; usually `xhigh`.
- `review/profile`: performance shape, with evidence the path is hot.

**Verify** agents check a stated claim, or run the real thing.

- `verify/test`: runs suites and commands, with a live shell and network.
- `verify/decide`: settles a critical call and returns one packet.
  - Generally Fable, or Opus `xhigh`.
  - **Council:** try Astra here too, and compare the packets to learn who decides best.
- `verify/source`: a claim against local or upstream source.
- `verify/web`: a claim against current public docs.
- `verify/browser`: rendered pages, interactions, and screenshots.

Scouts, reviewers, and `verify/source` run a caged shell with no network or credentials, and `verify/web` has no shell, so live commands go to `verify/test`.

Only Collab launches children, except three agents that may launch read-only one-shots in the foreground.

- `verify/decide` and `build/owner` may launch reviewers, verifiers, and scouts.
- `review/entropy` may launch scouts and the source and web verifiers.
- None launches builders or a decider, and their children launch nothing.
- `lanes` does not list these helpers; owner and entropy reports name the ones they used.

## Lanes

A lane is a named child that keeps its context, so a follow-up costs less than a fresh brief.

- **Lane:** every writing child, and read-only work that will get follow-ups or stands as its own concern.
- **One-shot:** scouts, verifiers, and fresh reviewers whose independence matters.
- **Resume** a lane when the work needs what it already knows.
  - Check its size in `lanes` first; past roughly 200K, prefer a fresh lane.
  - When the follow-up needs that context, run `lanes_compact` and then resume.
- **Fresh lane:** a different owner, an unrelated concern, or independence from earlier rounds.
- **Quick fixes** go to `build/patch` or a small fresh lane, not a large lane with an old cache.
- **Parallel lanes** can share one worktree when their writes are mostly disjoint.
  - A failed patch means re-read and adjust.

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
  - Long unattended workflows with plenty of usage may tastefully weave in a few.

## Seats and Councils

One strong seat at `xhigh` can cover several concerns with one read and one report.
Separate seats pay off when models catch different things or a miss costs a lot.

- **One seat** suits small fixes, concerns that share code, and tight quotas.
- **More seats** suit security, production, and design verdicts, and web research.
- **Lenses:** split seats by risk, or repeat one lens across models to compare them.
- **Duplicates:** two seats with one model and one lens mostly repeat each other.
- **Sol and Astra seats** spend weekly OpenAI credits that otherwise go unused.

**Why run a council:**

A council gives models from different providers the same brief, blind to each other.

- **Diversity:** one model reinforces its own blind spots; another breaks the rut.
- **Spare usage:** with quota and time to spare, an extra seat costs little; run it.
- **Comparison:** each council shows which model did better on that kind of work.
  - Trust in a model is how rarely it gets things wrong, weighed with cost and taste.
  - Design leans Fable for now; copy has no settled pick, so council both when usage allows.

**Keep the record comparable:**

- Give every seat the same brief and baseline.
- In the synthesis, name the seat behind each finding and say whether it held.
  - A later sweep can then score each model without anyone logging by hand.

**What each model catches:**

- **Security:** Neon and Sol each found leaks the other missed.
- **Review:** Neon has found real bugs that Sol missed.
- **Opus** filters Sol and Astra findings well, as a critic or a verdict seat.
- **Web:** DeepSeek, Sol, Opus, and Sonnet each found sources the others missed.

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

- **Caps are facts to weigh** against the task's stakes and the reset time.
- Check `usage_status` before a launch outside `claude` and `cursor`.
- **Trend** gets no new jobs near the top of its 5-hour window; the plugin enforces it.
- **Cursor:** its small Opus and Sonnet pool suits short, bounded jobs.
- **Keep usage out of replies:** the plugins switch accounts, and the user already sees usage.
  - Mention a cap only when no fit model is left and the work has to stop.

## Plugin automation

- **On its own,** the lanes plugin picks the Anthropic account for `claude/` models.
  - It moves a capped Claude model to the same model on Cursor.
  - Its launch notes show the pool's headroom and reset time.
- **The caller** chooses the model and effort.
  - A launch without a model errors and points to this page.
  - A capped model errors and lists the open options, so the caller picks again.
