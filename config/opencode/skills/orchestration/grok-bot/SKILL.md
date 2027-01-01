---
name: grok-bot
description: Use for web research beyond looking up one doc (options, prior art, comparisons, news, what people say), for forms and browser tasks that suit a cloud agent, or when the user names Grok Bot or one of its bots.
---

# Grok Bot

Grok Bot is xAI/Cursor's desktop agent app (local recipe `packages/grok-bot-bin/`).
Its bots are persistent cloud agents with their own computer, browser-use tools, connectors, and routines that OpenCode lacks.
There is no public API.
`bot.ts` drives the running desktop app over the Chrome DevTools Protocol (CDP).

## Pools

Two app instances run under different accounts, and `bot.ts` calls each one a pool:

- **`trend`** on port 9222 is Cullyn's Trend Cursor team seat and his primary pool.
- **`x`** on port 9223 is his personal X account.

`pools` marks a closed port `down` and a silent one `unresponsive`, which usually means a frozen window.
Each bot lives on one pool.
`ask` without `--pool` picks among the live pools that have the bot: it drops any at or above 95% weekly usage or whose usage call failed, then takes the one whose usage resets soonest.
Pools with no reset time sort last, and ties go to `trend`.
Both accounts bill on-demand past their allowance, and on-demand spend is never allowed, so the floor applies to every `ask`, pinned or not.

`read` and `file` use the one live pool that has the bot; pass `--pool` when both have it, and note that `ask` prints its choice to stderr.
`--pool trend|x` before the command pins a pool and fails if that pool is down or unresponsive.

## App

Each instance must run with its debugging port enabled.
The tracked entries `share/applications/grok-bot.desktop` and `grok-bot-x.desktop` pass `--remote-debugging-port`.
Starting `grok-bot` from a terminal skips these flags.
If an app runs without its port, ask the user before quitting it, because this requires a restart.
To start a down pool manually, run `hyprd grok-bot open <pool>`; `roster`, `read`, `ask`, and `file` open `x` (or a pinned down pool) automatically without stealing focus.
hyprd isolates `x` on the named workspace `grok-bot-x`, while `trend` stays on workspace 1; `hyprd grok-bot [x|trend]` switches to that pool's workspace.
The `grok-bot-bin` package patches the app so bots stay awake while their window is unfocused.
For personal (`x`) cloud bots, use normal `ask` even while the desktop is locked; it checks the chat connection and cloud work instead of waiting for the bot's computer.
Other bots still refuse a box as away when the screen is locked, the machine is suspended, or the running window isn't the patched build (`pacman -Q grok-bot-bin` shows pkgrel 3 or later, and the window restarted after install).

## Commands

```bash
bun ~/.config/opencode/skills/orchestration/grok-bot/bot.ts [--pool trend|x] <command>
```

- `pools` prints each pool's port, state, weekly usage, and account, then the pool `ask` would pick.
- `pools --json` prints usage, on-demand spend and banked resets per pool for the usage plugin; keep its field names stable.
- `roster` lists bot names and titles from every live pool, tagged with the pool.
- `read <bot> [count]` reads the recent transcript, with 20 entries by default.
- `ask <bot> <prompt | -> [timeout-seconds]` sends a prompt and streams replies until the app reports no active run or background task and the transcript settles; start with an idle bot and send nothing else to it meanwhile.
- `file <bot> <attachment-name>` writes raw attachment text to stdout; redirect it to a file.

For `ask`, `-` reads the prompt from stdin and supports multi-line prompts via a heredoc.
The default timeout is 1200 seconds; timing out does not cancel the run.
Exit code 1 with a message ending in "nothing was sent" means you can ask again.
Exit code 2 means the bot is still working; check later with `read`.
Exit code 3 means the prompt may have gone out; do not resend, and run the `read` command the script prints.

Bot names match without regard to case, spaces, or punctuation; an exact name beats a prefix, and a prefix must name one bot across both pools.
Run `roster` for the current list.
On `trend`, Bob (Tech) owns the homelab docs and Wan Shi (Info) keeps the shared knowledge base.
Do not hardcode other names.

## Brief and safety

- Say in each prompt that it comes from Cullyn's OpenCode agent.
- Ask for read-only work unless the user asked for changes.
- Ask bots to return long output as an attachment and fetch it with `file`.
- Never approve or dismiss an approval card, secret request, or purchase through the script or CDP.
- To buy something, have the bot fill the cart and report the total without paying, then offer a `buy` card with `publish`.
  Cullyn must approve that card first and still approve the purchase in the app.
- Create bots and routines only on `x`, and only as needed.
- Never create, edit, or delete a bot on `trend`; asking its existing bots is fine.

Approvals stay with the user in the app.
`ask` prints approval requests to stderr.
`ask` switches the chat the user sees in that app; `read` and `file` leave it alone.
`ask` refuses to overwrite an unsent draft in the prompt field, and before inserting anything it refuses while a dialog is open in the app, since that dialog can trap the app's own handlers; ask the user to close it.

## Research

Tendril is a regular research seat on `x`.
Cullyn's direction is to use only xAI for now, so pin `--pool x` on every research ask.
He plans to retire the Trend-side bots and keep the same bots on both accounts; until then, do not send research to `trend`.

- **Ask:** run `--pool x ask tendril -` with the question on stdin and a brief that follows the rules above.
  - Ask for a short summary message plus the full report as a markdown attachment.
- **Fetch:** run `--pool x file tendril <attachment-name>` with the name from the reply, and redirect it to a file.
- **One question per bot:** a run takes 5–10 minutes, and a bot works one question at a time.
  - For parallel questions, create more research bots on `x` and run one `ask` per bot.
    - The runs take turns sending, then each follows its own bot.
- **Fanout:** when the answer matters, also send the question to a `scout/web` child, then compare their sources.

## Judge

Treat bot replies as claims to check against live evidence, like any other untrusted report.
The script reads app internals, so an app update can break it; report the error instead of improvising another control path.
