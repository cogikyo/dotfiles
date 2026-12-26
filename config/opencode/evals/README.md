# Agent evals

Compare two versions of the agent prompts, skills and plugins, or two Opus effort levels, on the same written cases.

> [!IMPORTANT] Both `check` and `compare` spend real usage on the live server.
>
> They use Cogikyo's account, then Cullyn's when that runs out, and never Trend's.
> Only one comparison can use the lab at a time.

## Open a lab

The agent gets the copy's prompt, but every tool it can call is a stand-in, so a play can't change anything real.
The runner answers each call with a sandbox result, a canned reply or a model's guess.

1. From `config/opencode`, run `bun evals/cli.ts check --cases <files…>` without `--host`.
   This installs the lab files and stops with setup instructions.
2. Start a cheap subagent that only replies "ready".
3. Move it with `tools.opencode.session.move({ sessionID, directory: "/tmp/opencode/agent-evals/lab" })`.
4. Send it one more message, which opens the lab, and pass its ID as `--host`.

If the lab closes, send the host another message. The runner waits up to 30 minutes.

## Compare prompts

From `config/opencode`, check the original turns first, then compare local `master` with `~/dotfiles`, including uncommitted edits:

```bash
bun evals/cli.ts check --host <session> --cases <files…>
bun evals/cli.ts compare --host <session> --a master --b ~/dotfiles --cases <files…>
```

`check` looks for the Input near the `source` message and expects `fix` to fail and `keep` to pass.
It skips Checks for `fix` so the judge must catch the mistake.
Review `BAD` and `--` (no matching turn) before comparing.

- `--a` and `--b` take a Git ref in `~/dotfiles` or a dotfiles directory.
- `--patch-b <file>` applies a patch to B's copy.
- `--effort-a` and `--effort-b` accept `low`, `medium`, `high`, `xhigh` (default) or `max`.
  - Use the same ref on both sides to compare effort alone. Saved plays are separate for each effort.
- `--repeats` defaults to 6 plays per case per side.
- `--steps` limits model calls per play (default 20).
- `--parallel` defaults to 2 concurrent plays and caps at 8.

Repeat the command to reuse saved plays.
Both sides share a snapshot of `~/cogikyo/skills` and `~/cogikyo/AGENTS.md` by default.
If either changes, pass the printed snapshot directory as `--cogikyo` to resume.
Use `--cogikyo-b` for a separate directory on B.

## Run it as a unit

To outlive the starting session, run the comparison in a user unit with its own memory limit.
Preserve `OPENCODE_SESSION_ID` so the Claude plugin won't read credentials in an agent shell.

```bash
systemd-run --user --collect --same-dir --unit=evals --property=MemoryMax=6G \
  --setenv=OPENCODE_SESSION_ID="$OPENCODE_SESSION_ID" -- \
  bun evals/cli.ts compare --host <session> --a master --b ~/dotfiles --cases <files…>
```

Follow it with `journalctl --user -fu evals`, and stop it with `systemctl --user stop evals`.

## Read the report

Comparison reports, saved plays and transcripts are in `~/.local/state/opencode/sprint/evals/`.
They quote private sessions, so never copy them into this repo.

- **B is better** or **worse** means luck alone would rarely give a gap that big.
- **B fixes something and breaks something** means both happened, so read the table.
- **No difference we can see** doesn't mean the copies are equal.
  - The report says how big a change these plays would usually catch.
  - It also lists cases that always passed or always failed, which can't show a change.
- **Never saw the change** means no graded play loaded a changed skill.
  - Those plays still count toward the score.
- **Failed** plays, timeouts and `unclear` grades don't count toward the score.
  - Each case needs at least three pass or fail grades per side.
- **Average play** compares time, output tokens (including reasoning) and estimated API cost for the tested agent.
  - It counts completed plays, even `unclear` ones, and weights each scored case with data on both sides equally.
  - Older plays without usage data still count toward the score.

Read a few transcripts before trusting the verdict. It covers only these cases.

## Write a case

A case is one Markdown file, kept outside this repo in `~/.local/state/opencode/sprint/cases/<name>/`.
`~/.local/state/opencode/sprint/README.md` has a full sample.

- **Frontmatter** needs `id`, `kind`, `models`, `agent`, `source`, `era` and `rule`.
  - Use a unique lowercase `id` with letters, digits and single hyphens between words.
  - `models: [any]` is valid. Comparisons always use Opus 5.6.
  - Include `ses_… seq <number>` in `source` so `check` can find the turn.
  - `kind` is `fix` for a failure to prevent, or `keep` for good behavior to protect.
  - `loaded: [workflow]` starts the agent with those skills already loaded.
  - `input: tool <name>` with `args` makes the Input that tool's result instead of a message.
  - `role` and `scope` go together, and `focus`, `dir` and `title` set up the session.
- **Setup** is what the agent already knows.
  - It sees only this file, so never point to another case for the facts.
  - "It's Dec 23, 10:31 AM" sets local time. Otherwise plays use the source message's time if available, or now.
- **Input** is the message it answers.
- **Pass** and **Fail** must be clear enough that two readers would mark a play the same way.
- **Checks** are optional lines such as `must: calls shell with /git push/` or `must not: says /done/`.
  - `says` tests the last nonempty assistant text.
