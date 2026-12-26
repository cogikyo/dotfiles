# OpenCode V2 plugins

This guide covers the local plugins for OpenCode V2.
OpenCode discovers immediate plugin directories and loads their server and TUI entrypoints from source.
`opencode.json` owns agents and permissions; `cli.json` owns terminal settings and built-in plugin exclusions.
The sidebar shows the artifact row under the title, then usage, lanes, Mail, Workflow, then browser, with Markdown Context below them; claims that share a placement render in plugin directory-name order.
Run `bun run check` from `config/opencode` for type, lint, and format checks.
For renderer checks, `uv run plugins/capture.py SESSION [--dir DIR] [--seconds N] [--keys TEXT] [--size COLSxROWS] [--out FILE]` captures a real TUI screen in a pty; offscreen fixtures can miss host render nodes.
`dctl update bun` installs plugin dependencies from `config/opencode/bun.lock` with `bun install --frozen-lockfile --ignore-scripts`.
Setup's `extra-bun` item does the same when a locked package for this platform is missing from `node_modules` or has the wrong version.
Saves apply live: the TUI watches plugin sources, discovery directories, and `cli.json`, and the server watches its plugin modules.
After removing or renaming an export another plugin imports, check `opencode.log` for `not found in module`; long-running TUIs can keep failing to load the plugin until `/reload`.
Plugin types under-declare the host; some extra fields, such as `titleView` on `dialog.select` options, still reach the native component at runtime.
The server runs one copy of each plugin per loaded location, and a copy's `ctx.event.subscribe` can receive other locations' session events, so a handler that acts on a session should first check that `event.location` matches `ctx.location`.
Pass `types` to every `ctx.event.subscribe`, naming each event the handler reads; without it, every copy re-checks a running script's whole call list on each update, which can use up the server's memory.
Execution and inbox events can omit `event.location`; `compact/server.ts` handles those with state that is safe to update in any copy.

Sidebar, retitle, focus, and artifact keep named slash and palette commands in `mode: "global"` layers so they remain available during autocomplete.
Their four leader binds use separate base-mode inline layers, so they do not fire in dialogs and have no shortcut hints in the palette.

## Lanes

`lanes/server.ts` extends native `subagent` with a reusable `lane` name, and `lanes/pick.ts` resolves each launch's model.
Inputs are `agent`, `description`, `prompt`, and optional `model`, `fallback`, `sessionID`, `lane`, and `step`.
Models use `provider/model#variant`; without `#variant`, the model's default applies.
For a workflow step, use the approved agent and lane and omit `model` and `fallback`.
The card pins provider, model and effort on launch and every resume, including a follow-up by lane or session ID alone.
A mismatch stops dispatch, as does a cap once no Claude account can take the lane.
Changing seats needs a revised [workflow](#workflow) and fresh approval.
The `claude` provider names the Anthropic account pool; account selection within it keeps the approved model and effort.
Without a variant, each account applies its own default effort, so a Fable lane can change effort when it moves.

Outside workflows, a new child needs an explicit listed `model` and variant if specified.
With neither a model nor a step, the error points to `ROUTING.md`, which guides the choice; the plugin does not read it.
An unlinked resume defaults to the session's actual model, else its latest reply's, else a launch model outside the `claude` pool.
With none, the resume fails.

For a new session or child, OpenAI and Claude rank eligible accounts with fresh weekly readings by **weekly pace**.
Overclocked accounts come first, then the largest gap in percentage points: the share of the week elapsed minus the share used.
`usage/pace.ts` needs only the weekly usage and reset time, so it works from the start of the window without a burn projection.
Later turns, tool calls and resumes keep the account unless it needs failover.

Before a launch or idle resume, `lanes/pick.ts` checks the usage cache for Claude accounts, Cursor, Gemini, xAI, OpenAI, and OpenCode Go.
OpenAI stays open if the [guard](#openai-guard) finds room on either Cogikyo or Trend, including live readings newer than the cache.
For a protected login, the picker requires a reading less than two minutes old with no stop signal and every window below the admission limit: 99% for Trend, 100% for Cogikyo.
The request guard checks usage again before sending if its shorter interval has elapsed.
An unprotected login with unknown usage counts as open.
The picker reports headroom to the admission limit for the ranked login, or notes when it relies on unknown usage.
For other providers, a fresh window at 100% caps the pool until reset; missing, stale, or unusable usage counts as open and adds a note.
Cursor's `composer-*`, `grok-*`, `auto`, and `default` use its `C` window, and other models use `O`.
Gemini checks its 5-hour `H` and weekly `W` windows, and xAI checks its credit window `W` and monthly window `M`.
Free routes (`opencode/deepseek-v4.1-flash-free` and `opencode-go/subq-savant-1.4-free`) check their own cooldown in `usage/free.ts` instead of the paid OpenCode Go plan and never fall back to a paid model.
The launch note shows the tightest window's headroom and reset time.

The `claude` pool picks an Anthropic account from usage caches and live cap marks.
A usage-cap 429 marks an account capped until its reset, and a stale or unusable cache never caps one.
It treats Trend's 5-hour window as full at 90%, so headroom notes count to 90%; request failover keeps 100%.
An idle resume keeps the current account while open.
On a cap, every Claude lane tries another account that lists the same model and effort.
If none is open, unrestricted lanes try the same model on Cursor, keeping the variant if available.
Next they try the [quota recovery](#quota-recovery) queue.
The tool reports a substitution or returns an error when no permitted pick remains.
For an unrestricted new launch, that error lists other pools with headroom.
A running child takes steering input without a model override.

`fallback` restricts the queue by model ID, without changing its order.
Pass `[]` for user picks and councils to block Cursor and other models; a full Claude account can still hand the lane to another.
Linked steps always use `[]`.
A direct `anthropic*` account sets where the lane starts and acts as `[]`, so the lane moves only to another Claude account, and only on a cap.
A resume that names a different account keeps the current one.
The [HTTP account hook](anthropic/README.md#usage-caps-and-failover) handles request failover separately.
The wrapper stores allowed IDs in `laneFallback` in child metadata before the first prompt.
Unknown or retired model IDs in a saved `laneFallback` are dropped while keeping the rest in order; an empty or all-retired list stays empty and never widens into the default queue.
Resumes can narrow this list. A temporary session pin suspends fallback without changing the list.
Reviewers need explicit alternatives and recorded builder history.
It excludes models that `build/` agents used in the parent or its direct children, including earlier models in the same lane.
The caller must check the initial seat and any independence constraints outside that history.

Background children return immediately and send completion, cancellation, or error to the parent's inbox.

A `verify/decide` call gets a `<decide-context>` block appended to its prompt, after any step checklist; other agents' prompts are unchanged.
The block holds the parent session ID, the parent's `/goal` (status, rounds, and objective, or `none`), its repo directory, toplevel, linked worktree, and branch, the stored workflow status, and the turn starters.
Turn starters are the user and synthetic messages since the parent's last idle or compaction, clipped to 180 characters, keeping the first 4 and last 8.
Each field gets 3 seconds (Git calls 2); a field that times out or fails reads `unavailable: <reason>`, and the call still runs.

The `lanes` tool lists tracked direct children in immutable session ID order; `subagent` reuses a lane name to steer or resume an open one.
It defaults to open children (including unnamed, idle, error, and interrupted ones) and currently linked workflow children even when closed, tagging linked rows with `(step N)`.
When closed children are omitted, it prints their count and `build/*` or unknown-agent counts, flags unavailable workflow links or assistant history, and points to `{ sessionID }` or `{ all: true }`.
Pass `{ sessionID }` alone for one tracked direct child, or `{ all: true }` with optional `limit` (default 50) and `cursor` for complete paged history; an `execute.before` hook rejects unknown fields.
Listing pages stay within the host's 50 KiB UTF-8 and 2,000-line limits with a `cursor` continuation; one `lanes/history.ts` worker process reads the assistant history of the parent and all its direct children, and the sizes of the page's candidates, with a 60-second timeout.
A single row over 50 KiB even after shortening its lane name points to exact `{ sessionID }` lookup, which prints the full row with an upfront spill warning.

Check `model`, `used` (all distinct assistant model IDs, or `?` when unknown), and prior `agent` values on every builder for the current task before choosing a reviewer; do not exclude unrelated past builders.
Its `tokens` column shows context usage from the latest assistant message with recorded usage since compaction and before any staged revert, in sidebar format.
It shows `-` when there is none, including just after compaction, or when the worker fails.
`lanes_close` takes `{ lanes }` with lane names or child session IDs and returns `closed <entry>` or `skipped <entry>: <reason>` per entry; it never closes a running child.
Closing moves the name from `lane` to `closed: { lane, by, at }` in child metadata and appends a session rule that denies every permission.
`subagent` refuses the `sessionID` of a closed child; naming the old lane starts a fresh child.
Children linked through `step` close when their workflow ends; running children close when they settle, and unlinked children stay open.

When a reader, reviewer or verifier fills its context a second time on one brief, the plugin tells its parent once that it may be looping.
It holds the notice while the parent has an open plan or push card, and tries again at the next compaction.
Builders are exempt, because their long jobs compact normally.

`lanes_compact` takes `{ lanes }` with lane names or child session IDs and returns `compacted <entry>`, `skipped <entry>: <reason>`, or `failed <entry>: <reason>` per entry.
Only Collab may call it; it runs each child's own model summary concurrently and waits without sending a follow-up prompt.
Skip reasons are `listed twice`, `missing`, `closed`, `running`, `pending input` (queued in the host inbox), `inbox unreadable`, or `nothing to compact` (no new compactable turns).
Compaction wakes the child and would run queued input, so resume pending-input lanes deliberately with `subagent` or start fresh.

`lanes/tui.tsx` appends to `sidebar.content` and adds `/lanes` with Steer, Interrupt, Continue, and Open actions.
Continue sends `Continue.` directly without a parent completion notice.
Click a non-running child's status icon or use `/lanes-close` to close every non-running child in the sidebar through the `lanes` RPC in `lanes/rpc.ts`, so the TUI and `lanes_close` share the server implementation.
The sidebar hides closed children.
Lane names live in child session metadata; plugin KV entries `child/<parent>/<child>` track children, and `anchor/<child>` stores each lane's launch model.
Collab delegates; among its children, `verify/decide`, `build/owner`, `review/entropy`, and `review/issue` may launch one-shots, within their frontmatter permissions.
Those one-shots run in the background and wake their caller when they finish.
`experimental.subagent_depth` is 2 in `opencode.json`, so their children cannot launch anything.
`lanes` lists only the caller's direct children, so Collab's list omits these helpers.
Their one-shots also need `model`.

## Mail

`mail/server.ts` exposes `mail` with `to`, required `kind` (`info` or `ask`), `subject`, `body`, and optional `level`, `replyTo` and `completed` for cross-session handoffs, including across directories.
`to` accepts a top-level session ID or an exact title with its tag stripped; missing or ambiguous title matches fail and list up to eight close matches when available.
`replyTo` must name a delivered letter from the target; a follow-up to the caller's own sent mail is a new send without `replyTo`.
Subjects are single lines; the tool asks for at most 80 characters and accepts 100. Bodies are plain text of at most 4000 characters.
Callers and targets must be open, non-`REFUSALS`, top-level sessions.
Title matching uses the same rule; self and missing targets are refused.
Mail comes from another agent and grants no approval.
`info` expects no reply except a verified [Park completion](#parking), and acknowledgment-only replies are forbidden.
`ask` expects a `mail` reply with `replyTo`, even when the answer is that the agent can't act or is waiting on the user.
Settle a shared instruction before fanning it out.

For a target without a workspace, the server checks that its directory exists at admission and again before delivery.

Refusing a closed top-level target names a possible replacement when the send has no `replyTo` and exactly one newer mailable top-level session, other than the caller, has the same stripped title, directory, and workspace.
Closed `REFUSALS` targets and archived or research targets get no hint.
The hint routes nothing; the sender checks that session's handoff and retries with its ID.

`Received` and the mail ID confirm storage in the receipt database beside the host database (`.mail.db`).
A server crash loses nothing, but a power cut can lose, repeat or leave uncertain a letter from the last seconds before it.
Mail stays unread until the server can match it to a message in the recipient's transcript.
The text must match exactly, except that `mail/transcript.ts` accepts the header line with or without its older second sentence.
Delivery proves neither reading nor consent. An ambiguous delivery stays unresolved rather than risking a second wake.
If the server stops while delivering a letter and the transcript has no copy, the next server marks it unread and delivers it again.

Keep the receipt database across a plugin rollback.
`mail/archive.ts` scans each transcript once for letters without receipts, such as those from an older plugin, and later reads only new messages.
Its `roster` table keeps which messages hold them, never their content, so undo, deletion and `REFUSALS` always apply.
If a check reports `mail: checking legacy history; retry after the next sweep`, retry the check after the sweep. Large histories can take several sweeps.

The sender picks a `level`, which decides when the letter arrives:

| Level       | Target is working               | Target is idle                                                   |
| ----------- | ------------------------------- | ---------------------------------------------------------------- |
| `urgent`    | Joins at its next model step    | Starts a turn now                                                |
| `important` | Waits, then starts its own turn | Starts a turn now                                                |
| `standard`  | Waits                           | Starts a turn if needed now, or shortly before its cache expires |
| `update`    | Waits                           | Starts a turn only if needed now                                 |

For `standard` and `update` mail, a small model's [wake check](#wake-check) decides whether the session needs the letter now.

Use `urgent` rarely, because it interrupts someone's work.
If the reader must act and it can wait for them to finish, it's `important`; `update` is for things nobody has to act on.
Without a `level`, an `ask`, the first reply to a delivered, still-owed `ask` and Park mail are `important`, and other mail is `standard`.
An `ask` or a Park completion can't be `standard` or `update`; the send fails.

Waiting mail joins the first step of the next turn, whatever starts it.
Each start takes up to 12 letters and 24,000 characters of body text, counting the letter that woke the session, highest level first, then oldest.
The rest stays pending under its own level's rules, so leftover `important` mail starts another turn and leftover `standard` or `update` mail gets a new wake check.
A new turn also begins when a goal round, queued prompt or background result is waiting after a finished reply, without an idle gap.
Compaction inside a step does not begin one.
A turn that Cullyn's message starts in a parked session collects the pile too, because his message ends the park.
Other releases that land during a turn, such as a Park completion or alarm, leave the pile for the next one.

`mail/timing.ts` decides when `standard` mail starts a turn in an idle, unparked session without passing the wake check:

- **Claude:** 5 minutes before the prompt cache expires, from the clock that `anthropic/held.ts` records and exports as `expiry`.
  - Expired clocks are deleted, so no clock means the cache is gone and the letter waits for the next turn.
  - An assigned Owner, PM or Maintainer is still woken once the letter is 12 hours old, because a cold wake rewrites its whole prompt.
- **Other models:** no expiry is known, so only an assigned Owner, PM or Maintainer is woken, once the letter is 10 minutes old.

`mail/mail.ts` adds `level` to letters stored before levels existed, when `read` or a receipt loads them, and nothing else derives it.
The server rechecks eligibility on events and in a sweep at setup and every 10 seconds.
If compaction drops delivered mail before an assistant response, a later safe step can restate all of it once, each with its original message ID, without a new wake or authority.

Mail never interrupts a tool, dismisses a form or answers a permission prompt.
Delivery waits through decision handoffs, open forms, permissions, compaction and staged reverts.
Urgent mail is the exception for an open [Workflow](#workflow) card: it wakes the session, and the card stays open.
Undelivered [question card](#question-cards) answers and closing or reopening notices block a wake, as do competing input, an execution claim or a failed or interrupted last turn.
An open question card blocks only wakes that the [wake check](#wake-check) starts for `standard` and `update` mail.
Other mail still wakes the session, and the card stays open and answerable while it handles the mail.
A background job's leftover notice doesn't block a wake either if it starts no turn, as when a restart cut the job off.
It joins the same turn, ahead of the letter.
While a [park release](#parking) still owes its wake, mail starts no turn and **Load now** is refused for up to a minute, but mail can join the release's turn.

For a [parked](#parking) session, the [wake check](#wake-check) decides which mail starts a turn.
A mail wake approves no work and leaves a deliberate park in place. Only the matching Park completion ends one by itself.
Once a park ends, it no longer affects mail, even if a [session hold](#parking) still freezes workflow steps.

Code automations can save one notice per run for their own session with `tools.opencode.mail_notice({subject, body})`.
Notices are `update` mail, quiet even with `alert` or `!` in the text.
Add `work: true` only for real work that warrants waking an eligible idle owner once; that makes the notice `important`.
Neither form requests a reply, grants authority, supplies Park proof or releases a wait.
On `duplicate: true`, the first text and `work` setting stand. Return without new state so the next run can derive missing lines again.

`mail/tui.tsx` shows only open items: unread mail here, an ask owed, mail waiting in the target, or a sent ask with no reply yet.
Delivered info and answered asks leave the sidebar.
An answer reverses the ask's endpoints and names that ask in `replyTo`. Only legacy history allows a later ask to cover an earlier one.
Owed asks and delivered sent asks also leave when the peer is closed, `REFUSALS`, or deleted.
The section hides when nothing is open.
Incoming rows show the level's glyph and age, in the level's color; an owed ask is yellow unless it's urgent.
Sent rows end in the level's glyph while waiting in the target and an open envelope while awaiting an ask's reply.
`mail/tone.ts` holds each level's color and glyph, which Byline and the session lists share.
Peer rows open the peer session when clicked.
`mail/live.ts` refreshes on mail and session changes, debounced by 300 ms.
It names no folder in its request, because a session's own folder may be gone.

`mail/rpc.ts` exposes `ledger`, `parked` and `status`, which counts unread mail per session as `unread` and by level in `levels`.
`mail.preview({ sessionID, receipt? })` returns the same counts as `total` and `levels`, plus up to 50 incoming `letters`, by level and newest first within each.
Each entry gives the sender, subject, kind, `level`, `sent` time in epoch milliseconds and delivery state (`waiting`, `moving` or `uncertain`).
The reply includes a plain-text `body` only when `receipt` matches a listed ID.
An unavailable or incomplete inbox returns an error.
Viewing mail in the TUI or Lab never delivers it, and no external route can send new mail.
With **Load now** enabled, Lab can call `mail.load({ sessionID, receipt, notAfter })` to start a turn with the opened letter, even a quiet update, while the session is idle or on its own short work wait.
Automation notices can start a turn only when idle. Park requests and completions follow their own rules.
An `unknown` result does not confirm delivery. Check for the letter in a fresh preview before trying again.
`mail/store.ts` reads the host database read-only.
The queries depend on host tables `session_v2`, `session_message`, `session_part`, and `session_inbox`, including their JSON message and metadata shapes; review these after host updates.
Received history is filtered by `to` and sent history by `from`, so forks do not inherit a parent's mail.
See [Byline](#byline) for transcript boxes and [Hyprd](#hyprd) for desktop notices.

### Wake check

When mail for an idle session wouldn't start a turn by itself, `mail/judge.ts` has Gemini Helium read each letter and decide whether to wake the session.

- **Not parked:** it checks `standard` and `update` mail against the session's last reply and the last eight letters it sent.
  - A letter wakes the session if it can act on it now, or if it brings something the session was waiting for.
  - That includes the end of a hold the session put on another session.
  - Mail still unread after the session's next reply is checked again.
- **[Parked](#parking):** it checks letters of every level once per park, against what the park waits for, even while the session is working.
  - A letter can wake the session if it needs action before the park ends or brings something the session waits for.
  - Any other letter stays unread until the park ends.
  - During a work `wait`, `important` and `urgent` mail start a turn without this check.

Automation notices, Park requests and completions never get this check.

The check skips sessions [stopped from Lab](#stopping-a-plan).
`standard` and `update` mail is also left alone while the session has any card open, and a card that opens during the check stops the wake.
An unparked session is skipped while it can't be woken, or when other mail is already waking it, because that turn collects the rest.
`standard` and `update` mail that passes wakes the same session at most once in 15 minutes, and at most three sessions a minute overall.
A letter held back by either limit wakes its session once the limit lifts.
`urgent` and `important` mail to a parked session is never held back and doesn't count, nor do wakes that need no check.

A failed check is retried after five minutes and doesn't hold up other letters.
`mail/verdicts.ts` stores each verdict in the receipt database with its model, note and time taken, plus `woke`, the time it started a turn.
`error` keeps the last failure even after a retry succeeds.
To change the model, edit `model` in `mail/judge.ts`.

## Question

### Question cards

Use `questions` for ordinary decisions under [Asking](../collab/COLLAB.md#asking).
For push, deploy or post approval, call [`publish`](#publish) alone with the exact target and content, then end the turn.
Neither `question` nor `questions` can substitute for it, [Workflow](#workflow) consent, [Done](#done), [Run](#run) or [Park](#parking).

`ask` returns IDs immediately for up to six independent cards per call.
The sidebar uses `header` to identify each card.
The composer leads with `text` and short choices, so keep the scope and any decision-critical risk in the question.
**Details** shows `context` (a short reason first, then specifics) and option descriptions.
In the TUI, each Lab image, clip or page linked anywhere in the card also gets a row above the choices, even with **Details** closed.
Clicking a row opens the preview in the browser and leaves the question open.
Label each link, because the row shows the label; without one it reads **Preview**, numbered when the card has several.
An answer advances to the next open card or clears the dock, even when it came from the phone.
A lost race shows who settled the card.

In the TUI, **Hide** leaves the question open but out of view. At idle, Esc does the same unless it first exits an optional reply.
While the session runs, Esc passes through to interrupt even on a required question.
On native Workflow, Publish and legacy question forms, Esc hides the form locally.
`workflow/tui.ts` installs `question/native.ts` once so hiding these forms doesn't cancel them on the server.
Use **Show** or `<leader>k` to return. **Show** names the first hidden question.

In Lab, the icon at the right of the title line hides and shows every pending card without settling any.
**Dismiss** on a Workflow card also only hides it.
If a reply is still quoted in the draft, use **×** to remove it and return to chat.
Hiding leaves blockers in **Waiting** without waking the agent. Sending chat can invalidate Workflow and Publish reviews.

To close a question, press **× Dismiss** then **× Confirm** in the TUI, or hold **×** in Lab.
Dismissal records no answer and grants no approval.
It tells the asker to decide if allowed, otherwise leave it, and not to ask again.
Only dismissal of a card stored with `wait: true` wakes the asker, or the parent if the asker is an idle child.

Done and Park disappear immediately on dismissal and give you five seconds to **Undo**.
Sending can end that window early in either client, as can navigating away in Lab.
The TUI offers **Show** while withdrawal is pending.
If Park expires during a Lab send and Lab says **Prompt not sent**, check the thread and send again.

Collab loads `recommended` before asking three or more.
Set `wait: true` at creation for required answers and continue independent work.
Once blocked, you can stop immediately without polling.
The idle check uses the stored `wait` flag.

`question.list` and `question_list` report the effective `wait` for each open card.
While the asker or a descendant works, the card is **Required** if the asker set `wait`, otherwise **Optional**.
When the whole subtree goes idle, all of the asker's open cards become **Required** (`wait: true`).
After 15 quiet seconds they become **Blocking** (`blocking: true`).
Resuming work restores the original wait and clears blocking.
The server emits `question.changed` at execution start, end and the quiet deadline without waking the asker.
Sessions counts an open card as **Waiting** only for blocking, approval or run requests.

Set `approval: true` for Cullyn's approval or required review, including scope and permission decisions without a dedicated tool.
For attended checks, `check: "ready"` and `check: "verdict"` each imply both approval and wait.
Both approvals and checks require selectable `options`.
Ready is not a verdict. A dismissed verdict waits for chat without another ask.
Plain chat never updates a card automatically or grants approval.
On Lab, **Reply → Send** with text or images and no pick records a custom answer without selecting an option.
In the TUI, required cards take replies directly in the composer. Use **Reply** for an optional card.
Leave screenshot choices out of verdicts.

To let Cullyn's pick restart a parked session, add `unpark: { choice, session }` to a card with `approval: true` and no `multiple`.
`choice` is one option's exact label and `session` is a parked, open top-level session outside the asker's own tree, in any directory, that agents can see.
The plugin records that session's current `park.at` and adds a line to `text` naming the choice and the session, and whether work stays held.
It shortens only the session title to keep `text` within 500 code points, and refuses the ask if that is not enough.
It also refuses the asker's own root, a stopped session and a session with a staged undo.
Cullyn's own message there ends the park. In the asker's own root, he can also use **Unpark** unless he stopped the session or staged an undo.

Only Cullyn's pick of `choice`, from the desk or the phone, releases the park.
Another option, a custom answer, a dismissal, a session's answer or a park that changed since the ask releases nothing.
The plugin saves the answer first, then calls [`sessions.unpark`](#parking) and holds the asker's notice until it knows the outcome.
If the call fails, it retries for about 30 seconds, then on each one-minute sweep, for up to five rounds.
The saved card carries the pending release through a restart.
A refusal, such as an undo staged since the ask, is final and skips the retries.
The notice's `Unpark:` line gives the outcome and tells the asker not to clear the park.

To have Cullyn read a write-up before work goes on, add `read` with the page link that `cogictl preview FILE.html` printed.
A read card sets `wait` itself, adds the link to `context` when it isn't there, and offers **Got it** and **Still lost**.
If the asker passes its own options, the card still adds **Still lost**.
Only Cullyn can answer it, and **Got it** approves nothing.
While it's open, `question/server.ts` refuses the asker's `publish`, `run`, `build/*` subagents, new or changed workflow plans, and edits outside `/tmp/opencode/`.
Shell commands, reads, scouts, reviews, mail and lanes already running go on.
Any answer or dismissal ends the hold, even if the page has expired, and so does closing the session.
A session has one open read card at a time, so asking a new one closes the earlier one.
The asker can close the card itself only after Cullyn has typed in that session since the card opened or reopened.
Gemini's own file tools skip `execute.before`, so the hold doesn't stop edits made with them.

**Explain**, on every card but a run, sends a fixed sentence as his answer that asks for such a write-up.
In the TUI it takes a second press, as **× Dismiss** does, and a draft reply stays in the composer.

Before it settles a card as Cullyn's, the server checks with the app that sent the answer, dismissal or reopening.
Each one carries a `ref` that names its sender, and the sender must repeat the same input over its own socket.
A desk `ref` holds the TUI's process ID, which must run in a terminal of the login session at costello's screen.
A phone `ref` is confirmed by `ganglia-opencode`.
Anything else fails with `unconfirmed` and changes nothing, including an RPC or HTTP call from an agent's shell and a TUI over ssh.

A tap on the phone can arrive after he has dismissed the card at the desk and reopened it.
So `question.answer` and `question.close` take an optional `at`, the Unix ms when Lab stored the tap.
If the card was reopened after `at`, they fail with `stale` and the card stays open.
A settled card still fails with `lost`, and without `at` the reopen time isn't checked.

Answers arrive as notices. First answer wins.
A parent can `answer` a child's ordinary card by ID with `choices` or `text`.
Sessions cannot answer their own cards or approvals, and a session's answer grants no approval.
Read chat first on the next turn. If it clearly answers an ordinary question, use `close` with `id` and `why` on your own or a descendant's card.
If work still needs the answer, point to the same open card. Honor refusals, deferrals and choices to answer in chat.

### Legacy form

`question/server.ts` wraps the built-in `question` tool to store one queued form per session and return at once.
It queues only calls in the process-global set in `question/asked.ts`, which its `execute.before` hook fills for every call OpenCode runs, [agy](#agy)'s bridged calls included.
The agent then writes its full reply as final text and ends the turn.
An `experimental.idle` hook opens the real form below that reply. [Mail](#mail) waits for the form to settle.
Each question gives enough context to answer later; the reply above the form carries the explanation.
A call with more than 2 questions fails with `Ask at most 2 questions per turn` unless the session's context since its last compaction shows `recommended` loaded, through a completed skill tool call, a skill message, or a user skill attachment.
A refused call leaves the queued set, so it never opens a form.
Wrap built-in tools that open forms through the Effect API to keep the calling fiber's location; promise-API `editor.update` drops `form.created`'s location, so the popup never appears.

### Idle check

Without a queued form, the idle hook checks ordinary Collab tasks for an unexplained stop, even after a commit or workflow end.
While the session has a background subagent job, the check skips plan steps but still checks for questions asked only in prose.
A running lane alone does not suppress nudges for other steps.
A [work wait](#parking) or non-subagent job can account for a lone ready `self` or `gate` step only when no lane is running and no result awaits review.
The `Ask check` lists unstarted steps, returned results and ready `you` steps separately, and drops the ready and `you` step nudges while a [session hold](#parking) applies.
An open approval card covers its `you` step across plan changes, until that step or any step before it changes, or a repair round is spent.

Only an assigned Owner, PM or Maintainer can stand by between assignments awaiting mail, PM work or its own watcher.
`sessions/roles.ts` validates the assignment against the session ID, and [Focus](#focus) makes no difference.
As for [quiet compaction](#compact), the workflow RPC must answer with no stored workflow, and any goal must be complete.
The title does not count. Standby alone cannot excuse ready work, returned results, an elapsed wait or a request for user input.
At that boundary the session follows **Standby** in [COLLAB.md](../collab/COLLAB.md#turns): it saves a short handoff and requests [quiet compaction](#compact).

The hook admits one internal correction with `resume: false`: the runner reads it before going idle, without a separate wake.
A new user message or user answer allows another check, even within the same execution; an automation prompt does not.
An answer does not settle a workflow step.
After compaction, the next eligible step restates open cards in the session's subtree without waking it.
Restated cards, automation notices and `standard` or `update` mail do not by themselves trigger an `Ask check`, even when that mail wakes the session.
A Park request counts as new input when it wakes the session.
Independent work, outstanding decisions and matching deadlines still count.
Recorded dismissals and `Keep open` protect the held decision without parking the session or suppressing later checks for independent work or a matching deadline.
A pending [Publish](#publish) offer protects the decision the same way while its call is the response's last tool, and so does its **Not now**.
If the handoff still looks unresolved after the correction, the plugin logs a warning instead of retrying.

### Legacy form outcomes

Answers resume the session as the next message and remain visible in the transcript.
Chat can start a turn while a hidden legacy `question` still needs a native answer. It has no ledger card to `close`.
An older client's cancellation can record `Dismissed` without resuming. Host interruption or failure can clear the form without a decision.

Outcome descriptions use `Answered`, `Dismissed`, `Withdrew`, or `Dropped` plus the question count.
Without Byline, the host shows a line such as `◈ Dismissed 1 question`.
See [Byline](#byline) for outcome boxes and colors.

After host updates, recheck wrapped forms publishing a location so the popup appears without a reconnect.

## Done

Collab calls `done` after preparing the work under **Finishing** in `COLLAB.md`.
The tool tells top-level Collab whether it queued a native **Finished** form or a close after Cleanup.
It returns cleanup notes for the final reply.
Active jobs, running lanes, compaction or pending input in the session tree block the offer.
At idle, `done/server.ts` rechecks eligibility and the completed call's `handoff: "done"` before opening the form below the reply.
The form carries `metadata.kind: "done"` and the tool reference so the phone bridge can verify the offer before marking it for Lab.

Done doesn't check whether work was committed, landed, pushed or deployed.
Collab settles that under **Finishing** before offering.

The TUI highlights the recommendation.
Use the numbered choices, Enter to confirm the highlight or Esc to dismiss.
Lab marks the recommendation with a star.
Tap **Continue working** beside the split button to dismiss the offer.
Use the chevron to choose Done, Research or Archive, then tap the selected action to close.
Lab clears stale errors on the next Finished submission.

The bridge checks this order. Collab can recommend any choice except Retro:

1. **Done** (`closed`) closes completed work.
2. **Research** (`research`) closes with findings.
3. **Cleanup** (`cleanup`) asks Collab to remove this session's leftovers and close.
4. **Double-check** (`recheck`) asks Collab to scout for unfinished work and offer again if ready.
5. **Retro** (`retro`) closes the session and requests a fresh review in `~/dotfiles`.
6. **Continue working** (`keep`) returns to message input without starting a turn.
7. **Archive** (`archived`) shelves the session.

Continue working, Esc and cancellation dismiss silently.
After dismissal, Collab can offer again on request or when materially updated work finishes.
A plugin reload keeps queued and open offers when the new plugin takes over within five seconds.
New input can withdraw an unconfirmed offer without a Done note or an extra turn.
Withdrawal requires a new request.
The reply event, if received, must match the stored answer, and `done/settle.ts` checks that the offer still belongs to the same successful turn.
New input or a newer execution can invalidate the offer or stop remaining steps.

Cleanup and Double-check each send one note with `resume: true`.
Only Cleanup lets Collab skip the next form by calling `done` with `recommend: "closed"` in the turn it starts.
The server verifies the note against the original call and answered form at queue time and again at successful idle.
The host retains settled forms for 10 minutes.
The server skips automatic closure if proof expires or input, mail, compaction or idle intervenes.
At tagging, a verified automatic close combines flags from both calls and removes duplicates.
An eligible call without proof queues an ordinary offer and inherits no flags from the original call.

Done, Research, Retro and Archive close without another turn in the source session.
Done rechecks the session and active work before tagging, preserves existing flags, then closes eligible successful direct lanes.
It leaves the session's [Focus](#focus) setting alone, so closing a PM in Focus does not free the sessions under it.
Tagging and that housekeeping share a 15-second timeout. Failure or interruption can leave the tag or part of the housekeeping in place.
Close receipts use `resume: false` and can stay in the inbox. Check actual state before retrying.

For **Finished → Retro** in the TUI or Lab, the server checks the source and `~/dotfiles` before closing.
If `REFUSALS` hides the source (including forks) or the directory is inaccessible, the source stays open without a review.
After closing the source, the server creates a top-level Collab on the saved [default model](#default-model), or on the usual model for new sessions if none is saved or its provider is capped.
Its title starts with `Retro:` and uses up to three words from the source title.
Only the new session gets the `Done Retro:` inbox note with `resume: true`.
The source gets a close receipt with `state: "closed"` and `resume: false`.
The new session reviews the closed ID and its children, asks its own questions and offers its own Done.
If launch fails, the source stays closed. Check for a review session before starting another.

`done/resources.ts` records the worktrees and `/tmp/opencode` folders that a root and its lanes used.
The offer lists the ones that still exist, so Collab can report or remove them. A path alone never proves ownership.
The plugin detaches an unchanged artifact binding without deleting the artifact.
It leaves worktrees, scratch and their processes to Collab under the [Cleanup rules](../skills/orchestration/done/SKILL.md#scratch).

## Publish

Collab calls `publish` for a push or deploy that needs the user's yes, and for every post in his name, under [Asking](../collab/COLLAB.md#asking).
One call offers a set of 1–8 `effects` in the order they run, and queues one **Publish** form per session for idle.

- **Push** and **Deploy** effects are `{ type, target, body }`, and their bodies follow the [shape below](#deploy-and-push-bodies).
  - The target is one nonblank line of at most 200 bytes.
- **Post** effects name the forge, the object and the exact text, as [Posts](#posts) lists.
- A body holds at most 16 KiB and an offer 64 KiB, with newlines and tabs as the only control characters.
  - The limits also cover the resolved targets and the details the server adds to a post, because his phone can't show more.

Invalid input fails instead of being trimmed or clipped, and an `execute.before` hook rejects extra properties before the tool runs.

Only a running top-level Collab can call it, and only one offer or running set can exist per session.
The form opens at idle only if the completed local call is the turn's last tool, with stored input and `{ handoff: "publish" }` metadata matching the offer.
New input, a new execution, inbox items, a move or a deletion drop the offer and cancel an open form.
A model switch, an instruction update (a `system` message) or a compaction within the turn doesn't.
After a restart, [far less drops it](#cards-after-a-restart).

When a card closes and Cullyn didn't cause it, one note names the card, gives the reason and wakes the session.
His own message, `/goal`, `/skill`, `!command` or agent switch closes the card without a note, unless he also said "just send it" for that card and nothing was sent.
Closing, archiving or parking the session never sends one.

Interrupting the turn that made the offer drops it with a note, because the host records another session's interrupt the same way as his.
After an interrupted turn, the note waits for the session's next turn instead of waking it, so his Esc still stops the work.

### The offer and its answer

The form's metadata is `{ kind: "publish", tool, offer: 2, items }`.
Each item has an `id` from `i1` to `i8`, a `kind`, a `target`, a `body`, and `ask`, which is true when it starts as Ask me.
`publish/item.ts` hashes the form ID, root session and items into a digest, so an answer fits only that exact offer.
Costello and Lab compute the same digest, and `publish/testdata/offers/` holds the vectors all three repos share byte for byte.

- **`decision`** is a closed multiselect with `ok:<digest>:<id>` for each item, plus `hold`, its default.
  - Items must be in order. A repeat, another offer's digest, or `hold` beside an item approves nothing.
- **`changes`** asks for a revision of every item, whatever `decision` says.
  - Nothing runs and no item counts as **Not now**.
  - Leave it out when it's empty, because a blank one is refused.

The server checks the stored form, the recorded answer and the offer before it saves the set.
Hiding the form leaves the whole set pending.

`publish/card.tsx` draws the desk card above the composer in place of the host's form:

- Ctrl+Y approves the items still ticked. Enter in an empty composer means Not now.
- Alt+1 to Alt+8 or a click holds an item back.
- **Request changes** covers the whole card.
- PgUp, PgDn and the mouse scroll a card that takes more than its share of the screen.
- Characters he couldn't see show as their code, such as `U+200B`.

### Running a set

`publish/set.ts` saves every answered set under plugin KV `set/<root>` as its first step, before anything runs or is sent.
The set also records that the plan's matching Goes still have to be used up, and it does nothing else until they are.
It starts each effect only after the last one is confirmed, and shows approved, running, done, failed and not reached above the composer.

- **Pushes** run from the server, which then reads the branch back from the remote.
  - A later non-force push of a landing's tip to that `master` in the same set sends [the commit that landed](#local-landings).
- **Local landings** put the approved commits on `~/dotfiles` master, as [Local landings](#local-landings) describes.
- **Posts** go through the forge's own CLI, as [Posts](#posts) describes.
- **Other deploys** go to the agent, which runs the deploy once and calls `publish({ report: { item, outcome, note } })`.
  - The result marks them as reported, since the server didn't check them.

A failure or an unclear outcome stops the set, and nothing after it runs.
After a restart, the server checks an effect that had started instead of repeating it, and an unclear one stops the set.
One note then gives each item's outcome and exact target, and its `metadata.decisions` lists `approved`, `hold` or `changes` per item for the [Ask check](#question).
Every approval works once, so anything held back, failed or not reached needs a new offer.

The set saves each note it owes, with a fixed message ID, before sending it, so a repeat can't arrive twice.
A note that didn't arrive is sent again when the session next goes idle and after a restart, and the session can't offer another set until it has.
If the session is closed or deleted, a desktop alert gives him the result instead.
A deleted session's set is removed only after that alert goes out.

OpenCode keeps an answered form only in memory, so accepting an answer doesn't mean it's saved.
The read-only `taken({ sessionID, formID })` RPC in `publish` and `workflow` returns `saved`, `open` while an answer could still be saved, or `lost`.
Costello and the desk card count an answer as given only once it's `saved`.

Costello shows the same states on the phone, with each item's note cut to one line of 300 characters.
While a set runs, the `publish.live` RPC gives its current states, and the `changed` event fires each time one changes.
A note can't do that, because it either wakes the agent or waits until the session next runs.
The notes sent when a deploy starts and when the set ends carry the states in `metadata.items`, so they stay in the thread.

### Local landings

Landing cards from any number of sessions can be open at once, and he can answer them in any order.
His yes covers the commits on the card: their order, messages, authors, and the lines they add and remove.
It doesn't cover which master commit they sit on or the text around those lines, so a card stays open when master moves.
If the topic branch moves, the card goes away and a note tells the session.

`publish/landing.ts` lands one approved change at a time, in no guaranteed order.
It first checks that every approved commit follows the one before it and changes something, so a merge or empty commit lands nothing.
If master is still at the card's base, it fast-forwards to the approved tip.
If master has moved forward, the server does this instead:

1. It cherry-picks the approved commits onto master in a temporary checkout under `~/.cache/opencode-landing`.
2. It compares each commit's message, author and diff with the approved one.
   - The same lines must change in the same files, in the same order.
   - If the three lines on either side of a change differ, the change still lands, and the note names the file.
   - In such a file, Git's heading for each hunk must also match, which is usually the top-level function.
   - Git's headings miss Markdown sections, JSON keys and nested functions.
     If master swaps two that look alike, a line can land in the wrong one.
3. It runs two checks in the checkout's `config/opencode`, in this order:
   - `bun node_modules/typescript/bin/tsc -p .` gets 1 minute.
   - `bun test --timeout=30000 plugins` gets 4 minutes, and one more try if it fails.
4. It saves the new tip in the set, then runs `git merge --ff-only`.
   - If master moved in the meantime, it starts over, at most three times.

Each test gets 30 seconds, because a busy machine can push one past Bun's default of 5.
If only the second test run passes, the note names the test that failed in the first.

Any difference, conflict, failed typecheck or second failed test run ends the landing with nothing landed, and so does a rewritten master.
Git refuses to overwrite local changes in `~/dotfiles`, including untracked and ignored files, so those end it too.
The note gives the cause and the files, and the change needs a new offer.
When it lands, the note names the approved commit and the one on master.
A replayed commit has a new ID, so the topic branch's own tip isn't on master.

A push later in the same set follows the replay if it names the approved tip and goes to `master` on a remote of `~/dotfiles`.
It sends the commit that landed, even if master has moved again, and its note names both commits.
Right before that push, the server reads the remote's master, which must already have the commit the replay sits on.
That way the push adds only the replayed commits.
Nothing is pushed if the remote lacks that commit, if the server can't tell, or if the remote's master moves during the push.
When the server can tell which other commits the push would have sent, the note names up to five.
Force pushes and pushes to any other branch or repo still send the exact commit on the card.

A plan's Go covers a landing only while master is at its base.
If master has already moved when the change is offered, a card opens instead.
If it moves before the landing's turn, the Go is still spent, nothing lands, and the note asks the session to offer it again.
That offer can't use the spent Go, so it opens a card whatever commit it names, unless the plan has another unused Go for the same target.

The temporary checkout has its own Git config, so hooks, filters and drivers set in the `~/dotfiles` repo don't run there.
The last fast-forward runs in `~/dotfiles` with hooks off, but a filter set in that repo's config still runs.
His global Git config applies in both places, so replayed commits are signed as usual and a filter set there runs too.
The checkout stays out of `/tmp/opencode`, because [guard](#guard) treats a repo there as scratch and its tests would fail.
The checks use the main checkout's `node_modules` and a short environment without the server's variables.

> [!WARNING] The checks aren't sandboxed
>
> They run the approved code as his user, so it can reach his files, sockets and the network.

A plugin reload stops a landing that is still preparing, and the reloaded plugin starts it again unless Cullyn has [stopped](#stopping-a-plan) or closed the session.
After a crash, the saved tip shows whether the change landed, and the server never lands it a second time.
If the server can't read master, or the merge changed files without moving master, the outcome is unknown.
Leftover checkouts are removed the next time the plugin loads or a landing needs one.
If `~/.cache/opencode-landing` is a link or belongs to someone else, nothing there is removed and no replay starts.
No replay starts either if the server can't read its own start time, which marks a checkout as its own.

### Posts

A post names the `forge` host, `repo` and `operation`, plus only the fields that operation takes, and `publish/post.ts` lists them.
It covers creating, editing and commenting on issues and PRs, PR reviews, and releases for a tag that already exists.

Before the card opens, the server reads the forge and puts what matters above the text: the account, who can see it, the issue or PR, and a PR's commits, a review's verdict or a release's tag.
It refuses a new post whose exact text is already there.

Once approved, the server reads the forge again and sends nothing if any of that changed.
It calls `gh api` for GitHub and `gt api` for Gitea with fixed arguments and the approved text on stdin, so no file or shell string can change it.
If the reply is lost, it looks for the post, and an unclear result counts as spent.
[Guard](#guard) refuses every other way of posting that it can see.

### Just send it

The message "just send it" approves every push and deploy in the session's last offer, in any case and with an optional final period or exclamation mark.
It has to be sent now, because a queued message approves nothing.
Attachments, automations, mail and any other text approve nothing.

**For ordinary pushes and deploys from Lab**, the check depends on what the page showed when he sent the words:

- If Lab names a card, its form ID and digest must match the latest offer, even if the card has since closed.
- With no card on the page, the latest offer must predate the page's snapshot (`metadata.seen_at`), even if its card never opened.
- If Lab couldn't read the cards, the words approve nothing.

At home, the words still work whether the card is open, never opened or is already gone.

**Some offers need more than the words:**

- A set with a force push or a post needs its card.
- One post on its own works only while its card is open.
  - The composer adds the form ID and digest he is looking at as `metadata.post`, and `publish/said.ts` checks both.
- A set with items he unticked in the terminal needs its card, because the words would approve those too.

If the open offer can't be approved this way, the message isn't sent, he is told why, and the card stays.
The server also refuses a message that names a post whose card has closed, so the words never land in the chat.

For a post, the words answer its card.
For pushes and deploys, they close the card like any other message, and then `take` in `publish/restore.ts` repeats the card's checks and starts the set.
If he already answered or dismissed the card, that answer stands.
Nothing runs until the message is stored, and it approves only the offer that was last when he typed it.
The checks get 15 seconds, and a reload waits for them.
If a reload hits while the card is still closing, nothing runs and a note says so.

**After a card is gone**, its pushes and deploys stay approvable for an hour, across restarts too.
That covers a card closed by his own message, by an automatic message or by a failed turn, and one that never opened.
The server marks the saved offer with `until`, and a later offer replaces it.
It keeps nothing if he answered or dismissed the card, if the offer changed while the card was open, or if the card couldn't be closed.

If the offer no longer fits when he types the words, nothing runs and a note tells the session why.

**These end the offer:**

- He hit Stop after it, or interrupted the turn that made it.
- Its commits or destinations changed.
- Its session moved, or another tool call followed it.
- A newer offer replaced it before the message was stored.

**These leave it approvable**, so he can type the words again:

- Another approved set is still running.
- Its commits couldn't be checked in time.

After the hour, or with nothing kept, the words are ordinary chat unless they name a card, in which case the server refuses them.
The result note names the message and says whether it approved a push, deploy, landing, post or set.

### Cards after a restart

Before a card can open, the server saves the offer in plugin KV `offer2/<sessionID>`.
It removes that record when the offer ends, unless he can [still approve it](#just-send-it), and never saves an answer or approval in it.

After a restart, crash or `/reload`, an unanswered card comes back once with the same content.
It gets a new form ID, because Ganglia ignores an ID it has already seen answered.
Some folder must load first; that folder's plugin then loads the others with saved offers.
If the session is working by then, the card opens when that turn ends.

The saved copy is only compared, never run.
The server repeats the offer checks, and the card returns only if all of these still hold:

- The session's stored call has the same input, and no other tool ran after it before the turn ended or an automatic message arrived.
- The push targets, including the commit a force push replaces, and the posts' forge state are the same.
- A local landing's topic branch is still at the offered commit, and master still contains its base.
- The turn that made the offer wasn't interrupted.
- The session hasn't moved since the offer, and no move is waiting.
- The session has no newer input from Cullyn, which means what `humanInput` in `sessions/hold.ts` defines, a skill, a `!command`, an agent switch or a new `/goal`.
  - `/goal resume` doesn't count, because its message looks the same as the goal's automatic rounds.

Automatic messages never close or replace this card, before or after it opens.
These include a child's result, mail, an Ask check, an automation, an answer to another card and the host's restart notice.
The turn they start can use tools, fail or be interrupted, and Cullyn can answer the card while it runs.
A new `publish` call is refused until he answers the card or it closes.
If the offered work turns out to be wrong, the agent tells him to pick Not now, and why.

If the server stops after he answers but before the set is saved, nothing runs and the card comes back unanswered.
A "just send it" already in the chat for a post doesn't close its card or approve it, so he answers again.
For pushes and deploys, it closes the card without approving it, so he types it again.
Once the set is saved, the card never comes back.
An answer from Lab to the card the restart removed gets `invalid`, which means OpenCode never took it.

When a card can't come back, or its topic branch moves while it waits, the session gets the same single note, which says nothing ran.
If the server stops before it removes the saved offer, the note isn't sent again and the card stays closed.

[Mail](#mail) and the [Ask check](#question) leave the session alone until its card is back.
If nothing reopens a saved offer within two minutes, mail goes through, and the next restart tries the offer again.
An offer that another running server owns is left alone for as long as that server runs.

### Before switching dotfiles versions

> [!IMPORTANT] Finish what's open first
>
> Do this before moving to a version with a different Publish, whether newer or older.
>
> - End the turn in every session with a queued offer, so its card opens.
> - Answer every open Publish card and every plan card that lists pushes, deploys or posts. Not now or Dismiss is enough.
> - Wait until OpenCode has taken every answer sent from Lab.
> - Wait until every plan you started shows as running.
> - Let every running set end and its result arrive.

Each version ignores the offers and sets another one saved.
A queued or open card doesn't come back, a running set stops with nothing to say how far it got, and a plan he started asks him again.

### Deploy and push bodies

A new Deploy or Push request must use these headings in this order, with one blank line between sections:

```text
<type>: <name, 1–40 characters>
<one or two plain sentences saying what changes for the user>

Steps:
- <each automatic step, in order>

Risks:
- <each material risk>

Details:
<exact revision or push line, then optional background>
```

The first word is the type, in that exact case.
A push is always **Ship**, and a deploy uses one of these:

- **Ship** is several changes going out together, even when they also reach production.
- **Rocket** is one change reaching production.
- **Package** is anything else, such as a preview, a tool, a library or a local plugin landing.

The rest of the shape follows these rules:

- A local plugin landing puts its `master <OID>` and `<topic> <OID>` lines directly before the type.
- The **context** under the name is one line of at most 144 characters.
  - Names and context count Unicode code points, and context counts any outer spaces.
- **Steps** needs at least one bullet, and an indented line continues the bullet above it.
- **Risks** is always present. With none, the single line `Risks: none known` replaces the list.
- **Details** can hold any text, including lines that look like headings.

The first Details line of a push names the exact push, and each effect holds one push:

```text
<repo path> <remote> <branch> <full commit>[ force]
```

- Single spaces separate the fields, and no field contains whitespace.
  - The first three use only letters, digits and `_ . / @ + -`.
  - The remote and branch start with a letter, digit or `_`.
- The **repo path** is absolute or starts with `~/`, and points into a Git repo.
- The **remote** is one of that repo's named remotes, with one push URL.
- The **branch** is its name on the remote, without `refs/heads/`.
- The **commit** is what the branch will point to, as 40 lowercase hex characters, and exists in that repo.
  - After a replayed landing, the branch gets [the commit that landed](#local-landings) instead.
- The word `force` marks a force push.
  - Its first risk must be `Force push: replaces <branch> on <remote> and can drop commits there`.
  - It needs the branch's remote-tracking ref, which names the commit it replaces.

`sections` in `publish/offer.ts` is the only parser for this shape, and `pushBrief` adds the push as typed `{ repo, remote, branch, commit, force }`.
The tool's `Call` schema uses it to refuse a wrong body before anything is queued, and the error names what is wrong in the first bad section and shows the shape.
Stored requests decode with the looser `Input` schema.
If a stored body doesn't fit the shape, `deployBrief` and `pushBrief` return nothing and the terminal shows its text unchanged.

The terminal shows the type, name, context, target, Steps and Risks, and **Details** opens the push line or any local revision lines.

### Approved pushes

Before `publish` queues a push, `prepare` in `guard/push.ts` checks its [push line](#deploy-and-push-bodies) against the local repo without contacting the remote.
If a check fails, the call returns the reason, in Git's own words when Git failed, and no form opens.
A push can be offered only from a local session, and a set can't list two pushes to the same branch of one remote.

The item's target is the remote's real push URL and the full branch ref, and a URL that starts with `-` is refused.
Right before pushing, the server reads the remote again and pushes nothing if it no longer points to that URL.
The repo path is the real top level of the checkout, or the Git directory when there is no working tree.
The server pushes only the named commit, or [its replay](#local-landings), to that ref, without tags or submodules.
A force push uses `--force-with-lease` with the commit read when it was offered, so Git rejects it if the remote branch has moved.
Force pushes always need a card.

## Compact

`compact/server.ts` exposes `compact` with optional `requested` and `standby` booleans that cannot both be true.
Without `requested: true`, root sessions refuse while any unclosed child session is running, when the current turn has an unsettled `question` call, or when the session tree has open `questions` cards.
They also refuse when the session title is tagged closed, archived, or research, since those sessions finish through `done`; the same tags skip the turn-end admission and workflow-end auto-compaction below.
The legacy `question` guard ignores forms that already have a settled (`answered`, `dismissed`, `withdrawn`, or `failed`) synthetic response matching their `callID`, and the `questions` guard checks open cards through the `question` RPC ledger.

`compact({ standby: true })` is for an assigned root Owner, PM or Maintainer entering standby.
The session saves the thesis, key decisions, obligations, holds and wake conditions in the standing file and gives the user the short handoff once.
Standby skips below 200K tokens. A session keeping that much context must say why.
The plugin checks the assignment, standing file and work guards at the call and again at `experimental.idle`.
At idle, it skips compaction if Question's `Ask check` flags an unresolved request or elapsed wait, regardless of hook order.
A stored workflow, unfinished goal, park, session hold, active job or pending input blocks standby.
New input or further tool use cancels the request.
Standby replaces any pending workflow-end request for that turn.

Ordinary unrequested root calls require the model's `floor` threshold, which sends no nudge and which [Focus](#focus) can lower.
These calls and root `workflow end` auto-compaction finalize admission when the turn ends (`session.step.ended` with `finish !== "tool-calls"`), skipping compaction if a running child, legacy `question`, or open `questions` card appeared in the meantime.
`requested: true` and ordinary child calls queue compaction immediately.
For `workflow end`, auto-compaction queues without asking when context is at or above the model's `target` threshold.
Withdrawing a waiting plan is not a workflow end.
The tool result tells the agent to end the turn without starting new work.
The tool description and root nudges also remind a root session that owes anything past the turn to update its standing file first.
Both also say that `done` replaces compaction when a turn finishes the session's original ask and is closing.

Root compaction thresholds come from per-model ladders (`floor`, `target`, `urge`) owned by `ladder()` in `compact/limits.ts`:

| Family       | Models                                  | Floor | Target | Urge |
| ------------ | --------------------------------------- | ----- | ------ | ---- |
| OpenAI Astra | `openai/*astra*` (e.g. `gpt-6.3-astra`) | 250K  | 350K   | 360K |
| 400K         | Other `openai/*`, `xai/*`, `grok-*`     | 300K  | 350K   | 375K |
| Claude       | `anthropic*` (default)                  | 300K  | 350K   | 380K |
| Gemini       | `agy/*`                                 | 400K  | 500K   | 600K |
| Small        | `cursor/*`, `neumann/*`                 | 120K  | 150K   | 165K |

Root sessions receive two escalating advisory nudges tracked by severity rank (`target` < `urge`) per compaction epoch, so switching model families still delivers the stronger tier; crossing both levels delivers only `urge`.
New nudges arm only after a turn finishes cleanly (`session.execution.succeeded` on the owning location) and anchor via the `context` hook onto the next incoming `role: "user"` message, so mid-turn steers or background completions during active work never trigger a new tier prematurely.
Each anchored nudge stays pinned to that message ID for the rest of the epoch, keeping prompt caches intact with zero inbox items and zero unprompted standalone turns.
Both tiers use passive, advisory wording stating the threshold and eligible boundary without commanding commits or workflow ends, instruct models never to acknowledge or mention them, and omit the old `"Name that point in one line"` instruction.
A good spot means a commit landed, the task is done or, in Focus, a round is finished, with no lanes, edits, or repairs in flight and no open question, including an unanswered user question.
With a running workflow, the matching spot is a step boundary where the workflow can end and re-scope the rest; the plugin compacts after the turn that ends it.

| Level    | Advisory note                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| `target` | Notes `target` reached for wrapping up current work at the next good spot before starting new work.        |
| `urge`   | Notes `urge` reached for the first good spot (letting a critical deploy, migration, push, or wave finish). |

In Focus, a root may call `compact` from 200K or the model's own `floor`, whichever is lower.
Nothing nudges it there: the [`focus` skill](../skills/orchestration/focus/SKILL.md) says to compact between rounds, and the context readings show the size.
`target` and `urge` keep the model's own numbers, and so does `floor` when the Focus state is unavailable.

The native mid-turn auto-compaction warning appears only on `urge` for models near their host limit, not on Gemini.
A user's decline holds until the `urge` nudge, which asks once more instead of compacting.
Outside Focus, commit finished work and queue compaction without asking.
Thresholds use the last step's `input + output + reasoning + cache.read + cache.write`.
The nudges are advice; native auto-compaction still runs at the model's host compaction point and can come first, at 375K on OpenAI `Astra` (`min(425K, 400K) - 25K`) and 407K on Claude (`min(432K, 1M) - 25K`).
Lanes get no nudges and run to that host point.

Every session, root or lane, also gets a **context reading** after each model step.
It states facts only, so it never suggests compacting:

- **Root sessions** see their target, as in `Context 123K (+46K) as of your last reply, target 350K.`
- **Lanes** see the host point instead, as in `compacts automatically at 407K`.
- The first reading of an epoch also explains itself once and says it needs no reply or mention.
- A drop shows as it is, such as `(-40K)`, without naming a cause.
- After a model switch, the reading names the model that each count came from.
- A step with no stored prompt tokens gets no reading.

`compact/reading.ts` adds readings in the `context` hook, so they exist only in the model request and never in session history.
Each one is a `system` message after that step's tool results, where clearing old results cannot remove it.
The plugin saves the text under `reading/<sessionID>/<messageID>` and resends it unchanged, which keeps the prompt cache intact.
It loads a session's readings once and keeps them in memory for every location, so a later storage failure cannot drop them from a request.
It never adds readings to older steps, and it deletes a session's saved readings after compaction or when the session is deleted.
At startup it also deletes readings of sessions that are gone or have not run for 7 days, since no prompt cache lasts that long, but it skips any session still in memory.
That sweep lists one `reader/<sessionID>` row per session, because paging through every reading slows down as the table grows.
The lane limit uses `compaction.buffer` from the `opencode.json` beside the plugins, so it misses a project-level override.

Context readouts measure each session against one scale, chosen by `scale()` in `compact/limits.ts`:

- **Root sessions** use `ladder(model).target` as the 100% root scale.
- **Lanes** use `threshold()`: the smaller of the model's input and context limits, minus `compaction.buffer`.
  - That is the host's auto-compaction point, such as 407K on Claude, 1.02M on Gemini, or 375K on OpenAI Astra.
  - The model is the session's `model` field, or the last reply's model when that field is unset.

The statusline gauge and footer percentage, `workflow` headroom, `sessions` context RPC, Lanes sidebar sizes, and Byline lane stats all use this scale.
After a model switch, the token count stays the last reply's until the new model answers.

Every root compaction stores a script-built checkpoint with no model call or kept tail.
This applies to `compact`, workflow end, deliberate [parking](#parking), the user's `/compact`, and native auto-compaction.
Its first line names the session ID and directs Collab to the [`recommended` skill](../skills/orchestration/recommended/SKILL.md), which owns recovery, only after release if parked; standby skips it.
Child sessions keep model summaries and delegate-scope instructions.

The checkpoint uses the latest successfully ended workflow as its boundary, or session start if none has ended.
It records stored workflow status with its stake, open lanes and running one-shots with a count of the rest, automations, mail, live `git status --short --branch` and `git worktree list`, and the last reply (tagged with its primary `part` `<messageID>#<index>` and `seq`).
When tool work ran after the last turn-final reply with no final report (including across a workflow end), the checkpoint marks `## Boundary` and `## Last reply` as unreported or stale and adds `## Unfinished turn` (capped at 3,000 characters) with the total count, `seq` range, and addressable `<messageID>#<index>` pointers; it omits hidden reasoning, raw tool outputs, and non-workflow inputs.
When substantial earlier assistant text (at least 1,000 characters) exists outside `## Last reply`, the checkpoint adds `## Earlier replies` (up to 6 historical pointers within 2,000 characters, newest since the boundary first, not guaranteed final or delivered) with `<messageID>#<index>`, `seq`, length, and a 120-character lead.
It quotes user messages and question-form answers since the boundary verbatim, newest first, and puts older user words in a separate `## Older user words` section.
It also quotes what the user typed on a Workflow, Publish or Park card, without the card's own instructions.
Bare dismissals stay out, because an old "do not offer it again" can hold a session back after the user has moved on.
`compact/checkpoint.ts` keeps the entire rendered `## Older user words` section body (including tags and omission note) within 6,000 characters, clipping a single mandatory older quote if needed, while `## User words` keeps the remaining history budget.
The renderer trims history toward a 64,000-character budget, roughly 16K tokens.
History cuts show `[omitted: …]` with a message ID range or `[clipped: …]` inside a message.
Failed sections show `Unavailable: <reason>`.
When the compaction hook's messages include an image, as a user media part or an image file in a tool result, the checkpoint says it left images out and gives the command that saves a pasted one to a file.

The Standing section, right after Boundary, quotes the session's standing file, `~/.local/state/opencode/standing/<sessionID>.md`, verbatim with its write time.
It is labeled as the session's own notes, which approve nothing and yield to the user's words.
Past 16,000 characters it keeps the head and adds a clip marker naming the file; a missing file gets one line telling the session to create it if it owes anything past the turn.

The Automations section, between Lanes and Mail, lists active and paused rows of the `automation` table in `opencode.db` that this session owns or whose prompt action targets it, active first, then by next due time.
Each line shows the ID, status, name, a trigger summary, next due and expiry times in UTC, and the action kind with its target session or subagent; prompts, scripts, and arguments are left out.
The section stays within 4,000 characters and counts dropped rows.

The Mail section lists letters by peer, mail ID, and subject, never by body.
**Open mail** lists up to 12 unread, owed, waiting, or asked letters, newest first.
**Mail since** lists other sent and received letters, newest first, after the standing file's last write, else the previous compaction, else session start.
Its intro marks these letters as context, not open asks or approvals, and says to carry their promises, holds, and decisions in context until the next standing-file write before compaction, parking, or handoff.
Received letters count from their delivery time and sent letters from their send time.
The anchor line shows times in UTC, and the previous-compaction fallback names that compaction's message ID and seq.
Letters with a peer currently tagged `REFUSALS` are left out of both lists and out of the omitted counts.
Letters from closed peers can appear under Mail since, including an unanswered ask that mail no longer counts as owed.
The section stays within 6,000 characters, taken from the history budget.
Open-mail subjects shorten before open rows drop; Mail since rows fill the remaining room, and dropped rows get a count per category.

For standby, the plugin skips the wake for any `msg_standby_` compaction, even after a plugin reload.
The next activation reads the listed mail, then handles the new input from the saved handoff.
After ordinary root compaction, the plugin waits for a successful idle session and queues a wake-up follow-up.
The follow-up is suppressed by user input, including queued input, an assistant reply after compaction, a superseding compaction, or a failure or non-shutdown interruption between the compaction request and idle.
It also skips parked roots and all dedicated `msg_park_` requests, even if the hold clears during compaction.

`compact/park.ts` requests a quiet checkpoint at successful idle for a deliberate park, including one set by PM.
It bypasses size thresholds but skips a staged undo, open forms or permissions, pending inbox items, active descendants and background jobs.
It checks again at the next quiet model idle while the hold stands, using one compaction ID per park.
The checkpoint saves the park alongside standing notes, mail and workflow state, without pausing dispatch or closing lanes.
Work waits and automatic quota recovery do not request checkpoints.

`limits.ts` treats a missing configuration location as no configured buffer and caches that result without a toast; other config errors still show one.

## Focus

Every session works on its own by default, and Focus is the switch Cullyn turns on when he wants to be involved.
There is no project setting.
He flips it for the open session with `<leader>z`, `/focus` or Toggle focus in the palette, and the sessions that follow it change too.

`focus/server.ts` keeps at most one setting per root session in plugin KV `root/<root>`: `{ on, at }`, with `at` as a UTC time in milliseconds, the same clock a plan's start uses.
`resolve` in `focus/state.ts` works out Focus on every read, and the result is never saved.
The first match wins:

1. The root's own setting or its running Focus plan, whichever is newer.
2. The nearest session up the `metadata.origin` chain that has its own setting.
   - Closed and archived sessions pass the chain through.
   - A loop, or a session that no longer exists, ends the walk.
3. Off.

A Focus plan counts only for its own root, so the sessions under it do not follow it.
It counts from when Cullyn started it, or from the [change](#changing-a-running-plan) that made it a Focus plan, until it ends or every step is settled.
When its last step settles, Workflow adds a line to the thread saying Focus is off, or why it is still on.
`focus/plan.ts` reads those plans straight from Workflow's store, without its queue, because Workflow asks for the Focus state while it handles a change.
A setting or plan that can't be read makes only its own root unavailable, along with the roots that inherit through it.

A flip compares the new value with what would apply without the root's own setting.
If they match, the setting is deleted and the root follows again; otherwise it is stored.
An off stored against a Focus plan also keeps that plan's start time as `plan`.
It stops counting as soon as that plan ends, and the next workflow event for the root deletes it.

Turning Focus on for a root pauses that root's active `/goal` in the background; sessions that only follow it keep theirs running.
Flips run one at a time across plugin copies.
Closing a session leaves its setting alone, and deleting one removes it.

Agents can turn Focus on but never off.
The root-only `focus` tool takes no input and turns on the root's own setting, even when the root already follows a session in Focus.
[`session_role`](#sessions) can move a session under another one with `under`, but it refuses a move that would turn Focus off, now or once an off stored against the running plan is gone.

On every primary model request, the `context` hook adds exactly one line to the system text of every root session, and of every `verify/decide` whose parent is a root.
Title, compaction, and generate requests do not run this hook, and other children get no line.
The line takes one of these forms:

- `Focus is off.`
- `Focus is on since <UTC time>. Load the focus skill and follow it.`
- `Focus is on since <UTC time>, from "<title>" (<id>). Load the focus skill and follow it.` when the root follows another session.
  - The title leaves out its tag.
- `Focus is on since <UTC time> for this workflow run. Load the focus skill and follow it.`
- `Focus state is unavailable; treat Focus as on.` when a read fails, after logging `focus: context failed`.

The root still inherits Focus if the source or any ancestor has the `REFUSALS` flag, or if a parent or fork ancestor is missing.
The line, TUI mark and toggle notice say `from another session` instead of naming the source.
An open mark catches up at its next load.

The decider gets only the first sentence, because it cannot ask Cullyn anything.
A failed session lookup also pushes the unavailable line, so another child can receive it.
The line is never stored in history, so a flip takes effect at the next request.
On Anthropic requests, `claude-auth/transforms.js` moves the line with the rest of the non-core system text into the first user message (see [Anthropic](#anthropic)).
[COLLAB.md's Boundaries](../collab/COLLAB.md#boundaries) own what the line authorizes; permissions are unchanged.

`focus/rpc.ts` defines the RPC:

- `states({ rootIDs })` returns `{ root, status, at?, from? }` for up to 100 roots.
  - One batch reads the origin links, the settings and the running plans once each.
  - If any link has an origin, one extra query checks all their parents and forks in the same snapshot.
  - `status` is `unavailable` when a read fails or the session does not exist.
- `set({ sessionID, on })` flips the session's root and returns `{ root, on, from? }`.
- `follow({ sessionID, under, title?, metadata })` checks the link for `session_role` and saves it with the role in one write.
- The `changed` event sends `{ root, on }` for the flipped root and for every open root whose Focus changed with it.

For both `states` and `set`, `from` is the source ID for an inherited setting, `"hidden"` for a hidden source, and absent for a local setting or plan.

`focus/tui.tsx` flips only when the state on screen is current; otherwise it updates the mark and says what Focus already is.
While the plugin is still loading for a session's project, it retries every 2 seconds without a message.
While the shown session's root is in Focus, `focus/mark.ts` puts a magnifying glass in the editor's top-right corner.
It replaces the steer icon, and gives way to typed text and the queue icon.
When the root follows another session, `from <title>` shows beside the mark while the first input row has room.
Focus off shows nothing.

## Usage

`usage/server.ts` polls provider usage once per minute, subject to adapter intervals and backoff.
`usage_status` only reads the local cache and reports capacity, freshness, reset timing, and burn projections.
`usage/tui.tsx` prepends root-session usage rows to `sidebar.content`; left-click a provider heading to refresh it.
OpenAI and OpenCode Go use V2 integration credentials, Anthropic uses the fixed Claude directories, and xAI uses Grok CLI auth.
OpenAI stores Cogikyo in `openai.json` and the connection labeled `OpenAI [Trend]` in `openai-trend.json`.
Each cache ties the windows, extra metered limits, credit status, shared balance, seat spend and limit signals from `wham/usage` to one ChatGPT account.
The usage poller passes readings straight to the [OpenAI guard](#openai-guard) so it can interrupt active requests before the next cache read.
Cogikyo reports a weekly `W` window only, and Trend needs a weekly `W` window: a Business Premium seat reports only `W`, while a Standard seat adds a 5-hour `H` window.
Trend's reading must also include its primary window, so a reading with only a secondary window shows `missing window` and the guard treats its usage as unknown.
For an account the guard knows as Trend, a live reading under either label counts only if it included the primary window, and the Cogikyo cache never counts, since its stored windows do not show which one was primary.
A reset of any window in Trend's last complete reading makes its usage unknown until the next complete reading.
Only exact 5-hour and weekly durations count as `H` and `W`; a window of any other length shows as `S<seconds>` and still counts toward the guard's cut.
The sidebar shows readings above 100% as 100%.
The guard checks the account identity before using the cache.
xAI's `G` row is the X Grok Bot window's weekly usage, read through `grok-bot/bot.ts --pool x pools --json`.
`G` shows `--` while that window is down or unresponsive, and appears only when the Grok CLI billing reads.
Gemini's `C` row shows the Colab balance and hourly rate from `skills/domains/colab/job.sh colab usage`.
It saves the balance and any known total in `${XDG_STATE_HOME:-~/.local/state}/opencode/usage-colab.json`.
A rise of at least 100 units sets the monthly total to the new balance.
The bar shows the percentage spent beside `3061/3173u`.
Without a total, it shows `--` beside `3061u`.
Colab keeps its own cache so lane launches never read its units as a Gemini cap; it shows `--` with a note when the read fails, and left-clicking Gemini refreshes it too.
Cursor exchanges the bridge's API key at `~/.local/share/dotfiles/cursor-api-key` for a dashboard token and shows `no auth` only when that file is missing.
Caches are `${XDG_CACHE_HOME:-~/.cache}/opencode/usage-sidebar/<provider>.json`.
Locks are `${XDG_RUNTIME_DIR}/opencode/usage-sidebar-<provider>.lock`, or `/tmp/opencode-<uid>/usage-sidebar-<provider>.lock` without that variable.
A lock is stale once its owning process has exited, or after 10 minutes as a backstop for pid reuse; release removes it only while it still holds its owner's token.
Taking over a dead owner's lock is not atomic, so two processes that try within a few milliseconds of each other can both fetch, which costs one duplicate request.

Each adapter declares a window's `period` as a length of up to 366 days or a calendar month; the pace tick and the burn projection read it, never the row letter.
OpenAI's period comes from `limit_window_seconds`, and a value outside that range leaves the window without one.
A monthly window that resets on the last day of a month shorter than the month before, such as February 28, has no known start, so it gets no pace tick, log, or projection.
A window shorter than a day, such as the 5h `H` rows, keeps its pace tick but gets no log or projection.
Each successful fetch logs the used % and reset time of each remaining window with a period and a reset to `history/<provider>.json` in the cache directory, keyed by row letter and period, under the provider lock.
Each fetch compares its sample with the previous fetch's, the newest stored sample.
A drop of at least 2 points in used % or a reset more than 5 minutes away starts a new segment, and the log drops everything before it.
A segment that starts at a drop marks its first sample with `drop` at that fetch; the log never finds drops in stored samples later.
A smaller dip stays in the segment, and a net dip since the rate's base counts as zero burn.
The log keeps each segment's first sample and the newest sample in each 1/168 of a period, and drops samples before the window's start or past their reset, so a window holds about 170 samples.
A read error other than a missing file skips the log and the projection for that fetch, and a file that fails to decode starts over.
The burn rate is the change in used % over the trailing seventh of the period: 24h for a week and about 4 days for a month.
When history covers less than half that lookback, the rate is the average since a fallback base: the segment's first sample if it is marked `drop`, or else the window's start at 0%.
The fallback waits until 10% of the period has passed since its base, which for the window's start is when the pace tick appears.
The fetch stores a projection on the cached window: its basis (`recent`, `reset`, or `drop`), used % at reset, and the run-out time when used reaches 100% first.
A window at 100% is capped and gets no projection.
In `usage_status`, a projection's verdict is `out` when run-out comes before reset, `spare` when used at reset lands under 80%, and `track` otherwise.
The 2-point drop and the 80% and 100% limits allow for float roundoff, so a projection of exactly 80% is `track` and one of exactly 100% has no run-out.
The sidebar draws the cells from the fill to the projected fill as a dimmed `▒` in the row's own fill color.
Once a window's reset has passed, the sidebar drops its projection until the next fetch: no ghost cells, heading rate, or hover text.
The pace tick is orange at or under a linear pace, the theme's error color over it, and muted without data; the reset countdown is muted at rest.

Each sidebar heading shows the same full provider label as `usage_status`, such as `Anthropic [Trend]`, with any note on the next line.
On its right, the heading shows the `W` window's burn rate per day with one decimal, such as `16.7%/d`, and shows nothing without a projected `W`.
The daily rate is the projection's hourly rate times 24; cached projections and RPC keep the hourly rate.
At rest, only the rate changes color, by its ratio to a six-day target of `100/6` or about 16.7%/d.
The target judges the current rate alone and does not change the forecast, which still runs to the window's own reset.
The rate is muted below 0.8 of the target and green from 0.8 through 1.1; above 1.1 it is yellow, and above 1.5 red.
The ratio uses the unrounded daily rate and allows for float roundoff, so a rate of exactly 0.8, 1.1, or 1.5 of the target is green, green, or yellow.
The rate uses the theme's muted color and the shared palette's `green`, `yellow`, and `red`; the hover uses `blue`, `green`, `yellow`, `red`, and `pink`, without blending between steps.

Hovering a projected row's countdown or reset time swaps both columns.
When used reaches 100% before the reset, they show how long before the reset that happens, such as `-18h`, `-2d`, or `-<1h`, and the run-out time.
Otherwise they show the quota left at reset, such as `+30%` or `+<1%`, or `0%` when it lands at exactly 100%, and the reset time.
The signed forms fit the 7-cell countdown column, so a row that already fills the 42-cell sidebar keeps its time in place.
Their color follows the gap in hours from the reset to the estimated run-out, which lies after the reset at the same rate when used stays under 100%.
A run-out more than 12h after the reset, or no burn at all, is blue, and one within 12h of the reset either way is green.
A run-out more than 12h before the reset is yellow, from 24h red, and from 48h pink.
The gap is not scaled by the time left, so a weekly and a monthly window with the same gap get the same color.
An overclocked provider spends its pool on purpose, so its rate stays muted above 1.1 of the target and only green shows; hover colors ignore overclock.
Rows without a projection, and rows that share the `W` reset and show no countdown, keep their columns on hover.

`usage_status` adds `burn=<%/d> lookback=<span> basis=<basis>`, with the same daily rate as the heading, then `used-at-reset=<%>` when burning, `runout=<ISO>` when it comes first, and `verdict=<verdict>`.
It adds nothing for a window shorter than a day or at 100%, and shows `burn=?` when any other window has no projection, such as one with too little history.
A refresh that times out keeps the last reading until it goes stale.
While the cache is stale or holds any other error, `usage_status` reports `remaining=?` and withholds the forecast; the sidebar keeps the last projection until a fetch succeeds or the window resets.

An overclocked Anthropic or OpenAI provider with banked usage resets gets an `R` row: the count per kind and the time to the soonest expiry.
`usage_status` lists each unexpired held reset's kind and expiry whether or not the provider is overclocked, and shows `none` when every reset has expired.
Anthropic reads `cedar_ember` from its usage request with `cedar_ember=1&skip_spend=1`, sent as `claude-cli/<version>` from `claude --version`.
Any other User-Agent gets a `surface`-ineligible answer, which the row shows as `unread: surface` instead of zero.
A grant that gives back the weekly limit is a Fable reset; every other grant is a full reset.
OpenAI counts `available_count` from `wham/usage` and reads expiries from `wham/rate-limit-reset-credits` when that count changes, a cached expiry has passed, or the last read is over an hour old.

The plugin never redeems resets, since redeeming spends one for good.
`bun run check` runs `usage/readonly.ts`, which scans the whole text of each `usage/` file and ignores case.
It fails when a file names a redeem route, an offer-flow query flag, or `curl` or `wget`.
It also fails on a `POST`, `PUT`, `PATCH`, or `DELETE` string, or on a `method` option that is not a literal GET.
Cursor's dashboard reads are Connect RPC POSTs, so only `cursor.ts` may POST.

Overclock tells agents to spend a provider's usage hard.
It is off by default, and only Cullyn turns it on or off; banked resets and quota windows never change it.
Right-click a provider heading to flip it, and the choice holds across refreshes, restarts and resets until he changes it.
`OpenAI [Trend]` and `OpenAI [Cogikyo]` have separate toggles.
Colab sets `overclock: false`, so it omits overclock state and ignores right-clicks.
An overclocked heading gets a flame glyph and its name in the theme's error color, except the active account's name, which stays orange.
Only the server writes the choice, through the `overclock` RPC method for right-clicks and `setOverclock` for Lab.
A provider is on while `overclock/<provider>.json` in the cache directory holds `{ "on": true }`, and turning it off removes the file.
A legacy file that also holds an `until` time means on only before that time.
Any other content, or a file that fails to read, means off.
`usage_status` reports each provider's overclock state as `on` or `off`.

Every session, including a child, gets an overclock notice on the next step when the list of launch names changes.
The notice uses `openai` for either or both OpenAI accounts and `claude` when all Anthropic accounts are on.
It says when all providers are off.
Like a [park notice](#parking), it stays after the same message and its tool results so the earlier prompt stays cached.
If compaction removes that message, the next request repeats the current setting.
`agy` also gets the setting in its system text because it can trim its own history.

## OpenAI guard

`openai/index.ts` checks every `openai` session request, including children, compaction, titles and transient generation.
`providers.openai.settings` in `opencode.json` forces HTTP because WebSockets skip the guard, and sets `baseURL` to `codex-guard://openai`.
Only the request hook sends to the Codex endpoint, so a missing guard leaves requests without a network route.
It owns the HTTP fetch because the host drops the web request's abort signal before sending.
The guard restores zstd compression, which the host otherwise skips for configured URLs.
It removes OpenAI's `persistent` variant from `openai` models so the TUI, Lab, lanes, and workflows expose only ordinary reasoning efforts.
Stateless generation bypasses session hooks, so `image_generate` and `classify` fail closed on `openai`.
`revive` uses the guard's `probe` RPC to check the incident model without session history.

**Trend is protected** in `usage/providers.ts`.
Any other login is protected while its latest reading shows unlimited credits or available credits that the seat can spend.
At **99% in any Trend window**, the guard routes new requests elsewhere, including requests from existing sessions.
If no other login is open, it blocks the request.
Requests already in flight keep running at 99%, and Cogikyo still admits new requests up to 100%.

The guard aborts every request on a protected login at 100% in any window, a limit signal or a rise in the seat's own spend.
Limit signals include `limit_reached`, `allowed: false`, `x-codex-rate-limit-reached-type` and `spend_control.reached`.
The guard compares seat spend with the highest reading from this process in the last two polling intervals.
The next steady or lower reading clears a seat-spend cut.
Another workspace member can lower the shared balance, so a drop alone never closes the login.
A drop in response headers prompts at most one extra check per login per polling interval.
A full usage reading that shows a drop already counts as that check.

On a new session's first primary request, the guard ranks connected logins by weekly pace using cached and live readings for the matching account IDs.
Title tokens and an empty assistant message from a retry do not count as prior work.
After an accepted primary request, the guard saves the account ID in plugin storage under `account/<sessionID>` without changing the active connection for pacing.
For an event stream it waits for `response.completed` or `response.incomplete`, since a quota error can arrive after HTTP 200.
Later requests use that login, primary failover updates the saved choice, and deleting the session removes it.
Sessions with prior history and no saved choice keep using `ChatGPT-Account-Id`, or the active connection when the header is absent.

Before sending on a protected login, it rechecks missing, incomplete, mismatched, stale or reset usage with a GET to `wham/usage`.
Requests on the same login share the read.
While requests are in flight, one timer per protected login checks usage every 10 seconds, or every 5 seconds from 99%.
The interval starts when the last complete read began, so new requests cannot postpone the check.

Each guard read has a 3-second timeout.
After a timeout, network error or 5xx, the guard retries once after 200 ms if time permits.
If the check fails, the guard blocks the protected login and interrupts its requests within about 15 seconds of the last complete reading.
If the retry fails, the guard routes new requests elsewhere until the next check is due or a fresh reading arrives.
A usage endpoint 429 closes the protected login immediately and pauses guard reads for 60 seconds, independent of the sidebar's 10-minute pause.

An unprotected login sends without waiting for the usage check.
An unprotected login runs until OpenAI stops it: a known full window or a usage-limit 429 routes requests elsewhere without interrupting its other streams.
An ordinary 429 or 402 without a quota signal requires a new usage read instead.
The guard activates a replacement only when leaving a closed login and sets both the bearer token and account header from the same login.
With no usable login, it returns a local quota error for [recovery](#quota-recovery).

Server locations share the highest reading for each window until reset.
A reset time that moves forward by at least 10 minutes starts a new window, so a banked reset can lower usage immediately.
A later clean reading below 100% clears a limit signal or quota 429.

The guard checks response headers at the start of each response.
Codex reads `codex.rate_limits` events over WebSocket, so HTTP streams rely on the poll for updates between responses.
After 10 minutes without a byte, the guard cancels a stalled response and releases its tracking.
**Crossing 100% can bill whatever runs until the interrupt lands**, including time before OpenAI reports the crossing.
Overclock does not bypass the guard.
The server logs `openai: protected cut` with the login label, trigger and interrupted request count.
Look for `openai: guard blocked` and `openai: account switched` for routing decisions.
`openai: usage changed` reports the window, used percentage and change in points for a primary response.

## Anthropic

`anthropic/index.ts` signs and shapes subscription requests for Trend, Cogikyo, and Cullyn with separate credential and beta-exclusion state.
It uses local credential refresh and vendored request-shaping modules from `opencode-claude-auth` 2.2.1.
See [account state and login](anthropic/README.md) before changing auth code.

`anthropic/tui.ts` binds `ctrl+m` to cycle through the `picks` in `sessions/picks.ts`: Opus, Astra, then Neon, all at `xhigh`.
From any other model, including a manually selected Fable or Opus 5.5, `ctrl+m` switches to Opus.
For Opus, `pool.ts` picks Cogikyo or Cullyn from usage caches, falling back to Trend when both are capped.
On the home screen, `ctrl+m` ranks the main accounts by weekly pace.
Inside a session, it keeps the manual preference for fresh usage and the soonest weekly reset.
When all three accounts are capped, it picks the one that reopens first and shows a warning toast.
The TUI plugin API has no model setter, so it steps `model.cycle_favorite`; each step enters the recent-models list.
Each target, on the chosen account for Claude models, must be a favorite, or an error toast names it.
On a main session's first turn, `anthropic/index.ts` ranks Cogikyo and Cullyn for the agent's default model, the config default if the agent has none, or an unpinned model inherited through `session_create`.
It skips a session with a recorded model switch before the first prompt.
It keeps the model and variant and only considers accounts that list both.

`anthropic/claude-auth/transforms.js` moves non-core system text to the first user message and keeps its cache breakpoint when fewer than four other breakpoints remain.
Caches last 1 hour for root sessions and for `build/general`, `build/scribe`, and `build/owner` children, and 5 minutes for other children.
Every breakpoint in a request gets the same lifetime, because Anthropic rejects a 1-hour breakpoint that follows a 5-minute one.

`anthropic/freeze.ts` keeps each session's agent prompt, tool definitions, and [Collab model block](#collab-model-files) as they were at its last cold point, so an edit to an agent, its config, or a tool description does not rewrite every warm cache.
The agent prompt is the system entry equal to the agent's `system` text from `ctx.agent.get`.
The tool definitions include the subagent roster, which is part of the `subagent` description.
The model block is the system entry that `collab/rules.ts` tags; when no file matches, a Collab request on a Claude account carries the `slot` placeholder in its place instead.
While warm, a primary request's block or slot is replaced in place with the kept text, or removed when the cold point had no block, so the moved system text stays byte-identical even after another plugin's entry joins.
The slot is stripped from every request before it is sent, and compaction and generate requests never carry the block or slot.
Each committed primary request reports the files in the block it sent, even when that list is empty; see [Collab model files](#collab-model-files).
A request is warm when the session's last kept primary request was sent less than the cache TTL ago and used the same account, wire model, agent, first user message, and toolset.
The toolset is every tool's name and inputs in order, including field names, types, required fields, and allowed values, but no descriptions.
Adding, removing, or reshaping a tool is therefore a cold point, while a reworded description waits for the next one.
Compaction rewrites the first user message to its `<conversation-checkpoint>`, so it ends the warm window.
Warm requests send the kept copies, and a cold primary request sends the current text.
Only a primary request with a 2xx response keeps its text and renews the window from its send time, and a late response never replaces a newer one's copies.
Compaction and generate requests reuse warm copies without keeping text; title requests are untouched.
So a warm session sees edits to `COLLAB.md`, `collab/<family>.md`, `ROUTING.md`, agent bodies, agent descriptions, tool descriptions, and subagent visibility only after its next cold point; permission rules and tool code still apply when a tool runs.
Known limitation: deleting an agent's `system` text while warm costs one cache write, because no prompt entry is left to replace.
Failover to another account is a cold point, and main-session failover writes the new account's cache twice; see [usage caps and failover](anthropic/README.md#usage-caps-and-failover).
`anthropic/held.ts` saves the copies in plugin storage, so they survive plugin reloads and server restarts.
Each cold point writes the text to `held/<sessionID>` and removes every session's expired entries; each kept request updates only its times in `warm/<sessionID>`.
If storage fails, the plugin logs `anthropic: held text storage failed`, and a session without a copy in memory sends its current text.
The plugin logs `anthropic: prompt refreshed` with the cold `reason` and changed `parts` (`prompt`, `tools`, `rules`) when a cold point changes kept text; `rules` also counts a model block that appeared or went away.
It logs `anthropic: agent prompt not in request` when a cold request has no entry equal to the agent's prompt, which then goes unkept.

`anthropic/clearing.ts` adds `clear_tool_uses_20250919` to root-session primary requests: trigger at 200K input tokens, keep the latest five tool uses, and clear at least 100K tokens per batch.
Child sessions and compaction, title, and generate requests receive no clearing policy.
Results from `mcp_Question`, `mcp_Questions`, `mcp_Subagent`, and `mcp_Skill` are excluded when those names appear in the request's tools or tool-use history.
These wire names must track the prefix rewrite in `anthropic/claude-auth/transforms.js`; a mismatch silently removes their protection.
Clearing invalidates cached prompt prefixes, so the 100K minimum batches cache rebuilds.
Anthropic works out what to clear again on every request, so changed limits would bring results back and rewrite the cache.
Each session therefore keeps its limits until it compacts.
They are saved in plugin storage under `clearing/<sessionID>` with the ID of the session's first tool call, and last while that call is in the request.
A session that Claude has already answered but that has no saved limits first sends 150K and 50K.
If that response cleared results, the session keeps those limits until it compacts; otherwise it takes the current ones.
Anthropic reports usage after clearing (probed live 2026-10-15), so native compaction and the compact plugin's thresholds measure the cleared size.
The plugin logs `anthropic: tool results cleared` with `sessionID`, `toolUses`, `inputTokens`, and the `trigger` in use because V2 discards `applied_edits`.

`anthropic/fingerprint.ts` hashes each tool, system, and moved system-text section of a primary request, and never logs prompt text.
It labels the Collab model block `collab-model` in `changed`, apart from the host's `instructions` block.
It logs `anthropic: prefix loss` when a response's cache read falls below half of `expected`, if `expected` is at least 10K tokens.
`expected` is the session's previous primary prompt total minus `removed`, the tokens newly cleared from this request.
The previous prompts are kept in server memory across plugin reloads, so the first request after a server restart is not compared.
The entry carries both accounts, `gap` (seconds between the sends that got the two responses), the expected, removed, read, and written tokens, cleared tool uses, dropped thinking blocks, and the `changed` sections, or `none` when every section matched.
It logs `anthropic: thinking dropped` with counts by reason whenever a primary response's `input_transformations` reports dropped thinking blocks.
It logs `anthropic: usage` once for each Claude request of any kind that returns token counts, with the account, model, `kind`, uncached `input`, cache `read`, `write5m` and `write1h` for the two cache lifetimes, and `output`.
An interrupted stream has `stopped=true` and only the counts received before it ended.

## agy

`agy/server.ts` adds the `agy` provider, which runs Google's `agy` agent over ACP under the lane's assigned OpenCode agent rules.
It needs `agy` from the AUR package `antigravity-cli`, signed in on a paid Google AI subscription, and `bun` on PATH for its hook and bridge shim.
`opencode.json` must allow `agy` in its `provider.use` policies, which deny every provider they don't name.
The plugin lists no models; config declares each model with its `effort` variants, and [ROUTING.md](../collab/ROUTING.md#models) says when to use them.
Each turn starts `agy acp` in the lane's session folder, bridging allowed OpenCode tools over MCP.
`agy/session.ts` uses `session/resume` with `agy`'s `systemPrompt.append` to send a short note (`agy/prompt.ts`) and then the request's system messages in order, so each lane gets its own agent prompt and the `AGENTS.md` instructions OpenCode adds.
The note maps ordinary shell commands to `run_command` and routes Code Mode tools through `mcp_opencode_execute`.
When listed, `mcp_opencode_questions` handles ordinary asks and `mcp_opencode_subagent` delegates work with `<background-result>` reports.
It also says to ignore the notice `agy` adds each time a conversation reopens, which claims a server restart stopped every subagent and background task.
`agy` runs `/goal`, `/plan` and six more of its own commands wherever they stand alone in a prompt, so `agy/model.ts` puts them in backticks first.
The append carries OpenCode's system prompt as of the turn, which sets the instruction baseline; new conversations call `session/new` first.
`AGENTS.md` edits made mid-session reach the agent as OpenCode's update messages in the turn text, so a lossy replay can drop them.
A turn fails when `agy` does not advertise `systemPrompt.append`, since it would otherwise run without its role's instructions.
`agy/cli.ts` strips `GOOGLE_`, `GEMINI_`, `GCLOUD_`, `CLOUDSDK_`, and `AGY_` variables, and a turn fails unless the agent reports a paid Google AI plan: Plus, Pro, or Ultra.
The agent reports no plan when Google's plan request fails; OpenCode then retries the turn up to 3 times, each in a new `agy` process, and no model runs until a paid plan is confirmed.
When Google accepts a request and never answers it, `agy` waits 5 minutes before trying again.
After 90 seconds without an update, `agy/session.ts` cancels the request and asks the agent to continue in the same conversation; while a `run_command` is open, the turn fails after 35 minutes instead.
Once Gemini has started answering, the limit is 5 minutes, because `agy` sends nothing while Gemini writes a long tool call.
The count pauses while a permission prompt or bridged tool call runs.
OpenCode retries the turn in a new `agy` process when 5 restarts in a row finish no tool call, when `agy` ignores a cancel for 5 seconds, or when it takes over 30 seconds to open a conversation.
`usage/agy.ts` reads the shared 5-hour and weekly windows from `agy usage --json`, and a lane launch fails and lists open pools when either window is capped.

`agy/usage.ts` matches the latest model call in `transcript.jsonl` to the context size in `usage_update`.
OpenCode's `tokens` show that call's uncached input, cache reads and output, even when several tool steps share one model call.
Without a matching count, the plugin keeps the context size and leaves the cache split unknown.

For usage totals, sum `native.usage` instead.
Each tool step reports the input and cache reads for new model calls only.
The final step reports the rest of the ACP turn total, including all output and reasoning, which only ACP separates.

Pasted PNG, JPEG, GIF, and WebP images go to `agy` as ACP image blocks after the prompt text, taken from the user messages `agy` has not seen yet.
When `agy/history.ts` replays earlier turns as text because their `agy` session cannot be resumed, those turns' images become `[image]` markers in place, and every user image is attached in order after the text.
Switching a stored session from the old `gemini` provider to `agy` costs one such replay: OpenCode omits the old provider's resume metadata when it builds the new provider's prompt.
Calls to `agy`'s own tools are stored as hosted tool rows, which other providers cannot replay, so `context`, `compaction`, and `generate` hooks in `agy/server.ts` rewrite them as `[tool call]` and `[tool result]` text when the session runs on another provider.
They find Gemini's assistant messages through `ctx.session.context` and leave other providers' hosted tools, such as Anthropic's `web_search`, untouched.

The agent's settings live in `${XDG_STATE_HOME:-~/.local/state}/opencode/gemini/`, passed as `--gemini-dir`; the user's own `~/.gemini` is left alone.
On every start, the plugin rewrites `antigravity-cli/settings.json` to `{"toolPermission":"strict"}` so every tool call reaches the plugin as an ACP `session/request_permission`, and rewrites `config/hooks.json` to a `PreToolUse` hook that runs `agy/hook.ts` on every tool and a `PostToolUse` hook that runs `agy/posthook.ts` after `read_file`, `write_file`, and `edit_file`.
Copies of the plugin loaded from different checkouts share this folder and overwrite each other's hook path.
It refuses to start when the session folder, or a parent up to the repository root, holds `hooks.json`, `mcp_config.json`, `plugins.json`, or `plugins/` under `.agents`, `.agent`, `_agents`, or `_agent`, because those can run code outside OpenCode's permission checks.
A request with no session, such as a check of a parked session's mail, starts in the home folder, because the folder that loaded the plugin may be gone.

A `model.request` hook in `agy/server.ts` passes the lane's agent in `x-opencode-agent`, and `agy/session.ts` passes owner metadata to the hook in `OPENCODE_AGY_OWNER`.
`agy/session.ts` also sets `OPENCODE_SESSION_ID`, as OpenCode's own shell does, so a script run by `run_command` knows it is in an agent shell.
`agy/calls.ts` translates `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task` (`list`, `status`, and `kill` only), and `search_web` into OpenCode tool inputs and permission checks.
Both `agy/hook.ts` and `agy/calls.ts` admit only those six tools and bridged `mcp_opencode_*` names; `agy`'s own sub-agents, interaction requests, other `manage_task` actions, other MCP servers, and unknown tools are refused.
For native tools, `agy/hook.ts` denies calls with no session, then runs `agy/calls.ts` and [guard's](#guard) shared `guard/review.ts` for every agent, denying refusals in-turn.
At approval, `agy/gate.ts` runs those checks again in a new `agy/hook.ts --check` process, which builds permission checks from the input guard approved, including rewritten working directories and resolved symlink targets.
The gate refuses the call when that process runs past 8 seconds, exits nonzero, or returns a malformed reply.
Calls that pass both checks go through `ctx.permission.assert`, applying the lane agent's rules, session overrides, saved "always" rules, and `permission.evaluate` hooks (including guard's and Gemini's git-push ask holds); `ask` rules show a native prompt.

Both native checks refuse `run_command` when guard recognizes a `git merge --ff-only` with a [Publish](#publish) marker.
For unmarked merges, `--check` returns guard's merge targets to `agy/gate.ts` in the host process.
The gate and OpenCode's `shell` check for the session's pending release revision, including refs that resolve to it in the merge directory.
The gate refuses a match before asking for shell permission.
Publish lands an approved local plugin release itself, so no Collab runs that merge.

Calls refused at approval (such as permission-rule denials or approval-time changes the hook cannot see) are answered `reject_once`, and after `agy` ends its turn, `agy/turn.ts` sends the refusal reasons back as a follow-up prompt.
At most two follow-ups run per turn, and their output adds to the turn's total; after that, the turn ends with the last reasons shown.
A plain user decline of an `agy` tool call interrupts the session without a follow-up, as declining one of OpenCode's own calls does.
`agy/server.ts` first waits up to 5 seconds for OpenCode to report the declined row, so the row keeps its reason.
When guard rewrites a call (folding a leading `cd` or resolving a confined `read_file` `Path` to its realpath), `agy/hook.ts` returns that `overwrite` and writes a marker under `cages/<toolCallId>` in the profile directory.
`agy/gate.ts` refuses a call with separate messages when guard requires a rewrite and the marker is missing, or when the marker differs from what guard requires, including a marker for a call guard no longer rewrites.
After 8 seconds, `agy/hook.ts` falls back to `force_ask` so `agy/gate.ts` still judges the call.
`write_file` and `edit_file` check the `edit` permission uniformly, subject to the lane agent's frontmatter rules.

After `agy` runs an approved file call, `agy/posthook.ts` adds what OpenCode's own `read`, `write`, and `edit` would have done.
It sends the call ID to a per-turn Unix socket named in `OPENCODE_AGY_FINISH`, and `agy/gate.ts` accepts each approved ID once, until the call ends or the turn stops.
The agent's shell can reach that socket too, so `agy/finish.ts` treats an ID as a request to check, never as proof that the hook sent it.
The bridge stops waiting for that work after 20 seconds, or at once when the turn is cancelled or the user declines a call.
Until then an edit holds back the next approval; a read does not.
The bridge starts no write after that, but a file operation that cannot be aborted may still finish later, including a write OpenCode had already begun.

For an edit, `agy/finish.ts` passes the file's current text to OpenCode's `write`, which runs the project's formatter, and tells the agent when the file changed.
It skips a file whose real path moved since approval or that guard now refuses.
It also skips agents without general shell access, because a formatter can run the project's own code, such as `prettier.config.cjs`.
That check asks for `shell` on the literal resource `*`, so rules for particular commands or file names do not affect it.
The write reuses only the permissions granted to the approved call, so it never prompts.
The diff in the edit's row shows the agent's own change, before formatting.

For a read, `agy/finish.ts` adds nested `AGENTS.md` files to the result, from the file's folder up to the session folder, with `CLAUDE.md` standing in where OpenCode would use it.
It checks and reads the same open file, and requires both guard's checks and the agent's own `read` permission on the written and real paths; a deny or an ask skips the file without a prompt.
The bridge aims to send each file once per `agy` conversation, and counts it as sent when it hands the text to the hook.
It sends a file again after a cancelled turn, a compaction, or a server restart; a fork or a rebuild starts a new conversation.
The compaction check is a heuristic: the context size `agy` reports falls by more than half between two updates.

Each turn passes one stdio MCP server, `opencode`, in ACP `session/new` and `session/resume`.
`agy/bridge.ts` listens on a per-turn Unix socket under `bridge/` in the profile directory and requires a random token on the first line, passed to `agy/shim.ts` in the MCP server spec's environment.
`agy/shim.ts` relays MCP stdio to that socket; the socket closes when `agy` exits, and the next turn removes sockets whose owning process is dead.
`agy/tools.ts` lists registered tools that the request directly offers and that the lane's agent and session rules do not wholly deny, exposed to the model as `mcp_opencode_<tool>` and marked to load directly.
Code Mode tools stay inside `mcp_opencode_execute` so they do not fill `agy`'s eager declaration budget and crowd out tools such as `subagent`.
Session hooks that remove a tool from the request, such as [Mail](#mail) hiding `mail` in child sessions, therefore hold for Gemini too.
Only Collab gets `mcp_opencode_shell`, subject to the same offer and permission checks.
The bridge leaves out `read`, `write`, `edit`, and `patch`, and hides `web_fetch` when offered directly so it never duplicates `webfetch`.
Root-only tools denied globally in `opencode.json` (and allowed on `collab`) are hidden from child catalogs.
The delegation tools `subagent`, `lanes`, `lanes_compact`, and `lanes_close` are bridged, so a Gemini lane can launch and manage children as its own session.
A child's completion reaches the lane as a `<background-result>` user message, which `agy/history.ts` sends to `agy` like any other new user message.
Each listed tool keeps the description the request gives it, such as `subagent`'s list of the caller's agents, so session hooks that rewrite descriptions hold for Gemini too.
`agy/schema.ts` reduces each tool's input schema to the subset Gemini's function declarations accept and drops any tool it cannot reduce, because one rejected declaration fails the whole turn.

When `agy` calls a bridged tool, the call ends the OpenCode step, and OpenCode runs the tool itself.
`agy/gate.ts` approves the call's ACP permission request and matches the MCP call to it on exact arguments, ignoring the `toolSummary` field `agy` adds.
`agy/turn.ts` then streams an ordinary tool call under the OpenCode tool name and ends the step with `tool-calls`, while the `agy` process holds the MCP call open.
OpenCode runs the call as it runs any model's: permission rules and prompts, `execute.before` and `execute.after` hooks with guard's review and input repair, progress updates, and declines.
Bridged rows carry plain tool names and metadata, so plugins that read rows, such as [Compact](#compact) and [Question](#question), handle them like native rows.
The next step's request carries the result, and the waiting `agy` process gets it as the MCP answer and streams the rest of the turn.
Messages OpenCode adds after the result, such as a steered user message, follow it in that answer after a note.
Each bridged call takes its own step, and a second call made while one waits gets a retry message.

`agy` fails an MCP call after 3 minutes, and MCP progress notifications do not extend that limit.
When a result takes over 170 seconds, as when a prompt waits on the user, `agy/turn.ts` cancels the `agy` turn.
The next request resumes the `agy` session in a new process and sends the late results as text before any new user messages.
That path also delivers results after an OpenCode restart.
When OpenCode stops running a session whose turn still runs or waits, as after a decline or a stop, `agy/server.ts` cancels that turn, and `agy` stops the turn's open commands.
It acts on the session's next `session.execution.*` or `session.deleted` event.
A request whose results do not answer the waiting call, or whose history no longer points at that `agy` session, also cancels it and starts over.

Permission checks for `agy`'s own tools run under the step's assistant message ID, which `agy/server.ts` takes from the session's next `session.step.started` event after a `primary` request starts.
The gate refuses such a call when that ID has not arrived within 30 seconds of the call, and refuses every call in compaction, title, and generate requests, which have no assistant message.
A result whose text passes 8 KiB is written to `/tmp/opencode/output/<session-id>/<call-id>.txt`, and `agy` gets the head and path within 8 KiB.
Each turn budgets 180,000 UTF-8 bytes for prompt text because `agy` truncates the wrapped message at 192,000 bytes.
Replay reserves space for the whole latest message, then fits the first and newest earlier entries into the remaining space.
Prompt text still over budget spills to `prompt-<id>.txt` in the same output directory, with the head and path inline.
`agy/shim.ts`, `agy/hook.ts`, and the gate's `--check` runs start Bun with `--config=/dev/null --no-env-file`, so a repository's `bunfig.toml` cannot preload code.

When the request offers Code Mode's `execute`, the bridge lists it as `mcp_opencode_execute` with the host's description and a `code` input, and OpenCode runs it as its own `execute`.

The host caches each provider's SDK and language models for the server's lifetime, keyed on provider, package, and variant settings (`core/src/aisdk.ts`).
Both native checks load `agy/hook.ts`, `agy/calls.ts`, and guard from disk, so they refuse marked commands even when a cached provider's catalog lacks `mcp_opencode_shell`.
An older cached gate cannot check unmarked merges against the host's pending release, so do not use that variant for a release.
The gate and the modules it imports, `agy/calls.ts`, `agy/finish.ts`, `agy/tools.ts`, `agy/turn.ts`, and `agy/prompt.ts` included, load once per SDK, and every Gemini model with the same `effort` shares one SDK because its key leaves out the model.
Their edits reach only an `effort` that no Gemini model has used since the server started; to reload a used one, run `/restart` in the TUI.

Known gaps:

- Shell permission text comes from guard's parser and drops quoting.
  - That is equal or stricter on current rules, though a rule written against a quoted form may not match.
- A symlink retargeted between approval and file open is not caught.
  - Formatting shares this race: a command running at that moment can swap the file between the last check and the write.
- `edit_file` and `write_file` check a symlink's own path, so an edit through one can reach a file the rules deny.
- Gemini edits show their diff as plain text, without OpenCode's coloured diff view.
  - A diff that takes over 200 ms to compute is replaced by a line saying it is too large to show.
- A formatter that saves late or fails partway can overwrite an edit, as it can after OpenCode's own `write`.
  - If the disk stalls for over 20 seconds during the formatting write, that write can also replace a newer edit to the same file.
- A file that is not valid UTF-8 stays unformatted.
- When a hook fails or runs out of time, the file may be formatted or not, and the agent is not told.
- If the hook fails while the bridge reads a rule file or after it hands the file over, the agent misses that file until the bridge sends it again.
- Nested rules are not added for files outside the project, and rule files over 64 KiB are skipped.
- A rule repeated after a restart or compaction appears twice if the conversation is later replayed.
- A command still running when a bridged call ends the step gets a row that says so.
  - Its later output reaches the agent, but not that row.
- A stalled turn with no command open still fails after 10 minutes.
- OpenCode retries a step that failed on either limit, so the agent may start the same command again.
- `agy`'s profile stores each turn's MCP config, including its token, and bridged results.
  - Guard hides and denies that profile for every agent, except `antigravity-cli/brain`, where `agy` saves overflowed tool output that lanes read back.
- Pasted images are not resized.
- A failed bridged call reaches `agy` as a plain result, since the host lowers error results to text before the provider sees them.
- A result that comes back after 170 seconds reaches `agy` as prompt text, while `agy`'s own history records that call as cancelled.
- MCP cancel notifications are ignored.
- The plugin's `permission.assert` for `agy`'s own tools cannot be cancelled, and a `reject` reply also rejects every other request on the message.
  - Stopping the turn rejects it, retrying for up to 5 seconds in case the host has not yet shown it.
- The tool-row rewrite finds Gemini messages through `ctx.session.context`, which loads from the latest compaction boundary.
  - Gemini rows behind a provider replacement window (`native.messages`) would be missed; no plugin returns one today.

## Guard

`guard/server.ts` enforces host-side guardrails across native tools, shell commands, and web fetches.
The shared tool checks live in `guard/review.ts`, called from `tool.execute.before` and by the [agy](#agy) plugin.
If a check itself fails, such as on a symlink loop, that hook refuses the call with the error, and the agent's turn continues.
Every refusal from that hook carries `refused: "guard"` in its metadata, so [stored tool calls](#tool-calls) can tell it from a tool that failed.
`guard/review.ts` blocks `opencode_worktree_remove` for child agents (`build/*`, `verify/*`, `review/*`, `scout/*`) and blocks `shell` for `scout/web` and `verify/browser`, giving Gemini lanes an in-turn denial on `run_command`.
The credential gate covers recognized Claude `.credentials.json`, OpenCode `auth.json` and `service[-…].json`, Firefox profiles, and `agy`'s profile outside `antigravity-cli/brain` in shell arguments, native `read`, `write`, and `edit`, and `grep` pointed directly at a file.
Native tools also block `opencode.db` and its `-wal` and `-shm` files.
Native checks expand `~`, resolve relative paths against the session directory, and check realpaths.
Shell checks also resolve literal operands and redirect targets against the command's cwd and every literal `cd`/`chdir`/`pushd` destination, checking realpaths only for credential-like basenames; variables, globs, substitutions, and runtime-built paths are not resolved.
Credential basenames used as text can also reject when resolved against those candidate directories.
`cd` is allowed; the guard folds one leading `cd <literal path>` into `workdir` after checking that the directory exists.
It rejects `grep` and `glob` roots at or above home or inside a hidden path, and checks commit-message shape.

Shell commands and scripts may [read the OpenCode database directly](#sessions).
When a command names the live database, the guard checks its text, including inline scripts, for SQL against `credential`, `account`, `account_state`, `control_account` or `env_secret` and for reads of `machine.home-key`.
Queries may exclude the machine key with `!=`, `<>`, `NOT LIKE` or `NOT GLOB`.
The guard skips these text checks only when every command in the call handles text, as `git commit` and `rg` do.
It still refuses direct attempts to copy, dump, move or overwrite the database.
It does not inspect saved scripts or resolve runtime-built paths.

Every agent runs the same unified shell `inspect()` checks in `guard/policy.ts`.
`rm`, `find -delete`, and `find -exec rm` require paths inside `/tmp/opencode/`, written literally or through variables assigned earlier in the command, absolute or relative to a known `workdir` or `cd <dir> &&` target.
`rm` is checked behind any command (`noglob`, `busybox`, and others) except subcommand-style `rm` under `docker`, `podman`, `nerdctl`, `kubectl`, `npm`, `pnpm`, `yarn`, `bun`, `cargo`, and `brew`; any `rm` inside a `find -exec` segment is handled by the `find` check (allowing `{}`).
For `rm`, this includes quoted, unchanged variables from `mktemp -d` under `/tmp/opencode` earlier in the same command; templates must not contain whitespace.
They reject `..`, trailing slashes, and top-level globs; `xargs rm` is denied, and other deletion goes through `trash -- <path>`.
Every agent except `collab` may run recognized read-only Git commands or Git in self-contained scratch repos under `/tmp/opencode`, subject to path and config checks; mutations in real repos are denied.
Denial checks evaluate every plausible reading of a command without wrapper option tables, scanning options across `--` without value-arity assumptions and matching abbreviated long options by prefix (such as `env --chd=`).
Because words behind any command are scanned, `echo git push --force` asks or denies and `echo rm …` denies; data heredocs still do not count as commands.
When a runtime-expanded word might be a command name only because a preceding wrapper flag's value arity is ambiguous, the denial names that flag and how to disambiguate it (`--` before the command, `--option=value`, or dropping the flag).
The parser inspects nested arithmetic, including command substitutions and base prefixes, within its eight-level nesting limit.
It also walks literal script bodies passed through `flock`, `watch` (even with a later `-x`), and `strace`/`ltrace -o '|cmd'`, and always unwraps `unshare` and `uv run`, denying unknown or chroot starts it cannot see.
Unrecoverable script handoffs (including `xargs -I` with a shell body and `find -exec sh -c '…{}…'`), active `trap` bodies, and `parallel` are rejected for every agent except `collab`.
The guard rejects `git push` and `git send-pack` calls whose repo paths (`-C`, `--git-dir`, or `--work-tree`) or arguments expand at run time; write them literally or through variables assigned earlier in the command.
`guard/forge.ts` stops every agent from posting to GitHub or Gitea outside [Publish](#posts).
It reads `gh`, `gt`, `tea` and other forge CLIs, HTTP clients, `refs/for/` pushes, inline scripts, `ssh` commands, Code Mode scripts and fetches, and the `run` and `terminal` tools.
Reads pass, and so do edits that change only labels, assignees, milestones or projects, and `gt issue move`.
It also refuses `opencode api` calls that write, because an answer sent that way would pass for the user's.
It can't see into saved scripts or text built at run time.
For `collab`, guard refuses any other branch push or `send-pack` from a repo under `~/LeadPier` or `~/trend`, forced ones included, and tells the agent to offer it with `publish`.
A repo counts as under them when its working tree, Git directory or common directory is, so a linked worktree elsewhere is covered too.
Pushes there that the form can't express still raise OpenCode's own prompt, such as branch deletes, tags, `--atomic`, `--no-verify`, `--push-option`, a URL as the remote or a name with other characters.
A bare name counts as a tag when `git tag --list` finds it in the repo, or when that lookup fails.
Pushes over `ssh`, and forced or destructive pushes in other repos, raise that prompt too.
In any repo, guard returns a push that sits behind a command it can't read through, such as `noglob git push …`, and asks the agent to run it plainly; it allows the words after `echo`, `rg` and similar text commands.
It also allows the operands of `git` and `gh`, except after subcommands that run them, such as `git submodule foreach` and `git bisect run`.
For `collab`, only the push checks read the bodies of `watch` and `flock`, and other scripts that every other agent is refused, such as `find -exec sh -c '…{}…'` and `zsh --norcs -c`.
Where that script's directory is unknown, any push in it is returned.
Scripts given to `trap`, `alias`, `script -c`, `su -c`, `parallel` or `tmux` count too, and so do pushes through `git for-each-repo`.
These checks read only scripts written in the command itself.
It returns a push to the agent with the fix, without asking, when it cannot tell the local repo (including a glob or `~user` in its path, or a `cd` behind another command), when redirects (including named fds like `{x}>`) or a `git-core` helper path hide it, or with `-c` or `--config-env`; other pushes pass this guard.
For every agent, it denies more than one `git push` or `git send-pack` per command, and any push that does not name both a remote and a branch or refspec.
On `push`, `--tags` counts as the refspec, and `--repo` names the remote only when no positional operand follows, as in Git.
The push parser walks each subcommand's Git option table in one pass, accepting unique long-option prefixes, `--no-` forms, `--`, and `--end-of-options`, and denies unknown, ambiguous, or valueless options instead of guessing.
These denials add to the `collab` refusals and prompts above, which still apply to pushes that pass them.
For all agents, including `collab`, it denies Git options that run a program (such as `--upload-pack`, `--receive-pack`, `--exec`, or `rebase -x`, and their abbreviations) and dangerous `git -c`, `--config`, and `--config-env` settings (including short clusters like `-4c` and abbreviations like `--conf=`).
For all agents, it denies `git pull`, `git rebase -r` (`--rebase-merges`), and `git merge` except a bare `--abort` or `--quit`, or `--ff-only` with one commit and only non-merging display or verification flags.
These checks cover Git in command position, including `sh -c`, `env`, and `git-core` helpers, not words such as `origin/git-merge`.
They read command forms, not repo state or history, so finishing an already-started merge with `git commit` stays a `COLLAB.md` rule.
For all agents, `systemd-run` requires `--collect` (`-G`) or a `CollectMode=` property; use `-p CollectMode=inactive` to retain failed units deliberately, accepting hyprd health alerts.
It also denies `systemd-run` unit names starting with `cogikyo-` (`-u`/`--unit`), protecting the voice-loop bus rights granted to `cogikyo-voice.scope`, which Cullyn's key creates.
For every agent, it denies recognized shell Grok launches, `opencode api` calls, and shell commands or Code Mode `execute` scripts naming `reset_rate_limits` or `rate-limit-reset-credits/consume`, the routes that redeem banked usage resets; the user redeems resets in the provider UI.
The permission `evaluate` hook also denies these routes by URL for Code Mode fetches and each redirect hop, and by command for automation shell actions.
Shell matching is text-only, after decoding `%XX` escapes and dropping quotes and backslashes, so a command that builds the URL at run time still gets past it.
The read routes, `oauth/usage` and `rate-limit-reset-credits` without `/consume`, stay allowed.

`guard/surfaces.ts` keeps every agent away from what only Cullyn may approve, type into or stop:

- **Runs:** the `cardrun` program except `cardrun list`, `~/.local/state/run` and the runner's sockets.
- **Services:** starting, stopping, signalling or editing `cardrun-*`, `ganglia-*` and `turnkey*` units.
  - `systemctl` may read them with `status`, `show`, `cat`, `is-active` or `list-units` and common options, and logs stay allowed.
- **Desktop input:** `wtype`, `ydotool`, `dotool`, `xdotool`, Hyprland's command socket, and `hyprctl` except to read.
  - `hyprctl clients`, `monitors`, `getoption`, `locked` and the like stay allowed, and so do screenshots.
- **Terminals:** `kitty`, `kitten @` and Kitty's sockets, plus `tmux` and `screen` except to list or read.

It follows `cd`, `workdir` and links to the file an argument really names.
It's an early refusal and not a boundary, since a shell can always spell a command another way.

`guard/sudo.ts` rejects `shell` calls to `sudo` without `-n` or `--non-interactive`, and points to [`run`](#run).
It adds the same pointer when shell output says sudo needed a terminal or a password.

For every agent, it denies shell assignments of `GOCACHE` or `GOMODCACHE`, or of `XDG_CACHE_HOME` on a `go` command, since a per-task Go cache starts every build cold.
For every agent and tool, it rejects inputs naming nonexistent default XDG user dirs relocated by `user-dirs.dirs`, except fields used to find or fix stale references and `subagent` prompts, and lists the configured dirs in the denial.
Use `x` for X search, `tools.opencode.sessions` inside `execute` for history, `session_create` for new sessions, and `session_role` for session roles.
Prefer `workdir`; V2 resolves each remaining `cd` argument against it, so chained relative changes can cause false external-directory prompts.
The `context`, `compaction`, and `generate` hooks describe parallel calls and the single zsh shell environment, including temporary files under `/tmp/opencode/` and deletion through `trash -- <path>`.

For `review`, `review/*`, `scout`, `scout/*`, `verify`, and `verify/*` (`confinedReads`), `paths.ts` runs symlink-safe `confine()` on native `read`, `grep`, `glob`, and file-backed `diagram` calls against the full hide inventory; other agents use the narrower credential gate in `policy.ts`.
The inventory is sorted and deduplicated, includes `opencode.db`, `opencode.db-wal`, and `opencode.db-shm` together whenever any of them exists, and hides `agy`'s profile whole while keeping `antigravity-cli/brain` readable (`kept`).
`confine()` walks symlinks hop by hop and refuses hidden paths and `/proc`, `/sys`, and `/dev`; recursive `grep` and `glob` calls also refuse home and its ancestors.
For every agent, including Gemini's bridged calls, `guard/server.ts` wraps `grep` and `glob` to drop results under this hide inventory by lexical path or realpath, so searches may start above hidden paths.
When screening drops truncated results, reruns stop after 3 rounds or a 30-second budget and return the screened results marked truncated.
An inventory entry that cannot be resolved or listed is hidden as a whole subtree; a symlink beneath an unlistable or unresolvable hide is not followed.
Unlisted secret stores remain readable, so the inventory needs maintenance.

For `review`, `review/*`, `scout`, `scout/*`, `verify/source`, and `verify/decide` (`publicWeb`), `webfetch` is replaced by `fetch.ts`: public HTTP(S) on ports 80/443, with connect-time DNS vetting, connected-peer checks, and checks on every redirect.
`verify/general` and `verify/test` keep the host's `webfetch`.
`fetch.ts` rejects non-public addresses and local interface prefixes, including locally assigned public ranges.
HTML conversion runs in a killable Worker (`convert.ts`) using `html.ts`, a verbatim copy of OpenCode v2.0.29's `packages/core/src/tool/html-markdown.ts` that requires `htmlparser2` 8.0.2.

Guard also adds `tools.web.fetch` (`web_fetch`), a pinned Code Mode tool that runs `fetch.ts` for every agent and returns `{ url, contentType, format, text }`, so one script can fetch many pages and return only excerpts.
It asks the `webfetch` permission, and the `evaluate` hook admits a `publicWeb` agent's `webfetch` request only when its metadata is the object guard passed to `assert`, denying Code Mode's global `fetch()`.
The request's source can't separate it from a global `fetch()`, because Code Mode shows every request from inside a script under the `execute` call's ID.
An "always" reply re-evaluates other pending requests from copies of their metadata, so a pending guard fetch is not approved with them and keeps waiting for its own answer; today's rules allow `webfetch`, so none ask.
The [agy](#agy) bridge offers `web_fetch` only inside `execute`, since a direct one would duplicate `webfetch`.

`/tmp/opencode` is a disk-backed bind mount of `~/.cache/opencode-tmp` and survives reboots.
System tmpfiles (`system/etc/tmpfiles.d/opencode-tmp.conf`) remove unused entries in `/tmp/opencode` as root after 3 days.

`guard/harness/` compares the guard against a baseline rev with `bun`: `probe.ts` checks curated cases (`cases.ts`) and `prompts()` from `guard/sudo.ts`, `fuzz.ts` checks generated mutations, and `replay.ts <history.json…>` replays recorded shell calls.
Set `BASE` (default `cd7d96c1`), `OUT` (default `/tmp/opencode/guard-harness`), or `AGENTS` for `fuzz.ts` (default `collab,build/general,review/general`) to adjust a run.

## Cogikyo

`cogikyo/server.ts` registers only for plugin locations resolving under `~/cogikyo`.
After successful `edit`, `write`, or `patch` calls, it appends a **Public dotfiles** notice when a target resolves into `~/dotfiles`, following symlinks through helpers from `guard/paths.ts`.
Notices are deduplicated in memory per session and top-level dotfiles path within each location instance.

The plugin never blocks or changes the write; hook errors log `cogikyo: dotfiles notice skipped`.
Shell writes (`cp`, `tee`, `>`) are not covered.

## Run

`run` asks Cullyn to run 1 to 8 commands, from his phone or his desk, and returns a [question card](#question-cards) ID at once.
Use it for anything that needs root or his input, and `shell` for the rest.
Only top-level sessions can call it; a child returns the commands to its parent as a blocker.
If it fails before it asks for root, there is no second root tool: the agent reports the failure, and Cullyn can still use `sudo` in his own terminal.

The card shows every command in order, the reason and the directory. **Details** shows `expects`, which says what he'll have to type.
The commands take at most 1,500 characters together and the directory 512; a longer call fails before a card opens.
[Guard](#guard) checks each command as it would in `shell`. It refuses a push or landing that needs approval, which belongs to [`publish`](#publish).
For some other rules, the agent can [insist](#insisting-after-a-refusal).

- **Root:** when every command is `sudo` and plain words, one passkey tap approves the whole set.
  - Shell syntax, a `sudo` option or `expects` rules this out.
  - These commands can't read input.
- **Shell:** anything else runs in one terminal, in order, and stops at the first failure.
  - Each `sudo` inside asks him for its own tap.

### Insisting after a refusal

The first refusal gives guard's reason and its better way, and tells the agent to try that.
If nothing else works, the agent can call `run` again with `insist`, one line of at most 200 characters on what it tried and why nothing else works.
That opens a card whose question shows the reason, why guard blocks it and why the agent insists.
Together they must fit in 500 characters, or the call fails and says how much to cut.

`insist` counts only after a refusal of the same commands in an earlier message, in the same session and folder.
Opening the card uses up that refusal, so asking again starts over.
If permission is denied or the card can't open, the refusal still counts.
Refusals stay in memory through a plugin reload, and a restart forgets them.

Agents can insist on three kinds of command, and every other refusal is final and doesn't mention `insist`:

- `systemctl` starting, stopping, restarting, reloading, killing or resetting `cardrun-*`, `ganglia-*` and `turnkey*` units by name.
- `pkill` or `pgrep` with `-f` and one pattern, and `pkill` or `killall` on one of those units.
- `rm` on absolute or `~/` paths that aren't, don't hold and don't sit inside anything hidden from agents.

The whole command must match a shape in `guard/legible.ts`, with only plain `sudo` in front, and one final refusal makes the whole list final.

### Answering a run card

- **`Run it`** starts it from the phone.
- **Open**, at the desk, shows the runner's window. Enter there starts it, and Esc or `q` closes the window and runs nothing.
- **`I'll run it myself`** runs nothing, and the agent replies with the commands to copy.
- Any text or image is a comment: it runs nothing and closes the card.
- **Dismiss** also runs nothing, and tells the agent not to run it another way or ask again. A closed run card can't be reopened.

While a run is live, a line above the composer shows its command and whether it wants input, a password or a root approval.
**Open** shows its window, **Take over** moves typing from the phone to the desk, and **Stop** ends it.
When it asks for root, the window lists everything he would sign, then `p` approves with his password.
The window has class `opencode-terminal`, which `config/hypr/hyprland.lua` floats, centers and borders in red.

### Runner and result

Each card has its own `cardrun` process in the user unit `cardrun-<card ID>.service`, which holds the commands, the terminal and the result.
Its source is `cmds/internal/cardrun` in cogikyo, and the plugin runs the copy installed with `ganglia-lab`.
Every start first asks OpenCode whether the card is still open and which commands it was made from.
A settled card never runs, an edited one is refused, and nothing starts while OpenCode can't answer.
The runner saves the start before it runs anything, and never starts the same commands twice.
After a crash or reboot, a card nobody started still works; one that may have started reports `Lost: it may have run.`
`~/.local/state/run/<card ID>/` keeps the commands and the state, never output or a result.
Agents can write there, so a result exists only in the runner until the session has it, and a runner that dies first reports the run as lost.

At most 4 runs can be live and 8 unstarted cards can hold a process.
A later card still opens, and gets its process when one is free or he presses **`Run it`** or **Open**.
If he opens it early and it doesn't start, it goes back in the queue.

`run/watch.ts` follows each runner, records the start on the card and delivers the result once.
`question.answer` refuses **`Run it`** from every caller, because only the runner knows whether anything started.
A started run counts as work until its session has the result, so [Done](#done), [Park](#parking) and the [idle check](#idle-check) wait for it.
The result is a notice with source `run`: which command stopped it, its exit code and the last 6,000 characters of output.
If Cullyn typed into the run, the output stops at his first key.
If the session is closed or deleted, a desktop alert gives him the result instead, and the plugin retries until one of the two works.

Before you load a version of these plugins without `run`, wait until `cardrun list` prints nothing.
That version can't deliver a result, and a card still open there would never settle its runner.

```sh
~/.local/state/cogictl/organs/ganglia.lab/bin/cardrun list
```

## Retitle

`retitle/server.ts` renames a titled root after two new user messages of at least three words and a successful turn, at most once per five minutes.
Auto-retitle skips any tagged title, and manual retitle refuses a `REFUSALS` title (see [Sessions](#sessions)).
It asks the configured `title` agent's model for a two-to-four-word title naming the session's main work, keeping the current title when it still fits.
It generates the title without a temporary child session.
Auto-retitle leaves these titles alone:

- **Pinned:** the body, after any tag prefix, has capital letters and no lowercase letters.
- **Maintainer:** the root is an assigned Maintainer; its title is Title Case, so the role pins it.
- **User rename:** the body still equals `metadata.userTitle`, which the Sessions `setTitle` method records (see [Sessions](#sessions)).

It checks the title again in the session's write queue before saving, and drops the generated title when the title changed during generation.
An all-caps pinned title also adds the Orchestrator mode system text to the root; Maintainers keep title protection without Orchestrator mode.
Owners and PMs get both through their all-caps titles.
Counters live in memory, and the resulting title lives on the session.

Context comes from full stored session history, using the first two qualifying user messages, up to four spread samples, and the latest three.
The trigger and message context skip non-user items and messages under three words after removing image markers.

Generated titles are Title Case, at most four words, and at most 36 characters, so they fit on one sidebar line; words that already contain a capital keep their casing.

Every root title must be Title Case or all caps and at most four words, not counting a tag prefix, because desktop notices show it.
On each root creation, fork, or rename, the plugin fixes a casing-only miss in place.
A Maintainer's title must be Title Case: the fix lowercases an all-caps title first and keeps the capitals of a mixed-case one.
It runs only on those events, so a Maintainer titled in caps earlier keeps that title until its next rename.
It asks the `title` model to shorten a longer title to four words, sending only the current title, so `REFUSALS` sessions qualify too.
If that call fails, it cuts the title at four words instead.
A shortened all-caps title stays in caps, and the tag prefix is kept as written.
Untitled sessions and the `New session - <time>` fallback are left alone.
Every plugin copy sees each rename, so the copies share one in-process claim per session; a rename seen during a fix makes the claim holder check again.

`retitle/tui.tsx` adds `<leader>s` (`/retitle`) to retitle the root now with the same stored context, omitting the current title from the prompt.
A pinned title gets the new name in caps, and any tag prefix stays.
`<leader>shift+r` (`/caps`) pins the title by writing it in caps, or unpins it with a fresh Title Case title.
For a Maintainer, `/retitle` writes Title Case, and `/caps` refuses to pin; on a title still in caps it writes the same words in Title Case without the model.
The casing fix, `/retitle` and `/caps` save through the session's write queue and read the title again there.
When the title changed first, the fix is dropped and the command fails, so a newer name or tag stays.
Clicking the sidebar title copies the shown session's `Title (ses_…)` to the clipboard via OSC 52.
V2 has no sidebar-title slot, so the plugin hooks the native title node, which `retitle/title.ts` finds through private fields.
If that lookup breaks, one warning toast appears; retitle keybinds still work.

## Hyprd

`hyprd/tui.ts` loads the notification, pane-context, focus, and session-open plugins together.
`hyprd/events.ts` shares one `hyprd subscribe workspace view navigate` child per TUI across plugin loads and hot-reload generations.
It replays the latest workspace and view state to new listeners; navigation requests are not replayed.
Browser workspace controls, statusline animations, and `hyprd/open.ts` consume this bus.

`hyprd/notify.ts` sends permission, question, complete, idle, error, lane, and viewed events to `/tmp/hyprd.sock` using the TUI's Kitty pane identity.
Each notice except mail carries the root session's title, which hyprd shows as the summary.
Its detail becomes the body: the reply for `complete`, the first question for `question`, the action for `permission`, and the error text for `error`; idle reminders have none.
It needs `KITTY_PID` and `KITTY_WINDOW_ID` and follows child requests to their root.
Except for mail, desktop notices are limited to open sessions outside the focused view.
A [run card](#run) sends its `question` notice as soon as it opens; other cards wait until the session goes idle.
Successful children send a `lane` notice with the detail `<lane> done`; one-shot children use their agent name, such as `verify/test done`.
Root turns skip completion notices when no user message started the turn and all lane notices that woke it report `completed`, because each lane already sent its own notice; if the TUI has not loaded the start of the turn, the notice is sent anyway.
User turns, turns woken by failed or cancelled lanes, and turns woken only by other notices still send completion notices.
Root turns also skip the completion notice while a question or permission in the session's family is still waiting.
Titles and details use the first line containing a letter or digit, skipping Markdown rules such as `---`.
Enqueuing mail in the host inbox sends a `lane` notice unless the target is displayed and focused.
The title is the recipient and the detail is the mail-kind glyph, sender, and subject. Saving a receipt alone sends no desktop notice.
Only TUIs with both Kitty pane identifiers claim `$XDG_RUNTIME_DIR/opencode-mail/<mailID>` with an exclusive file create so at most one sends the notice; without `XDG_RUNTIME_DIR`, the directory is under the system temp directory.
Claim errors count as not claimed and suppress that TUI's notice.
Other notification deduplication and timers live in memory.

Every 60 seconds, the plugin checks each open root and its lanes for pending requests, with a separate reminder clock per root.
With tabs enabled, open roots are the roots of tab sessions; without tabs, only the displayed root is open.
Permission and question reminders repeat every 30 minutes on any open root until answered.
Only the displayed root gets idle reminders every hour, unless its title starts with a closed tag or its tree has running work or pending non-synthetic items.
Each root's clock pauses while Hyprland reports the screen locked and resets while the TUI is focused on that root, leaving other roots' clocks unchanged.
Clocks are dropped when their roots are no longer open.

`hyprd/context.ts` checks the displayed root, prompt text, tab count, and pending input on route changes and each second, publishing changes to `$XDG_RUNTIME_DIR/opencode/tui/<TUI-pid>.json`, with a heartbeat each minute.
Pending input covers current permissions and forms plus unresolved forms seen before navigation, whose partial answers remain in host memory.
It requires `XDG_RUNTIME_DIR` and `KITTY_WINDOW_ID`, records the process `start` time from `/proc/self/stat` and report time `at`, and removes the file on disposal.
It creates the directory with mode `0700` and the file with mode `0600`, then publishes by atomic rename.
Hyprd matches the record to a discovered TUI pane and checks the process start time before using it for [recycling gates, relaunch, and session-open confirmation](../../../cmds/cmd/hyprd/README.md#opencode).

`hyprd/focus.ts` reports renderer focus and blur through `hyprd/rpc.ts`, plus root-session changes and a 60-second heartbeat while focused.
It reports `focused: false` on disposal.
`hyprd/server.ts` emits each report as the ephemeral `rpc.hyprd.focus` event with `{ tui, session, focused }`, where `tui` is the TUI PID and `session` is the root ID or `""`.
There is no tool, key, or TUI slot.

## Sessions

Use `/role` in an open top-level session to preview the scope and title before assigning a role.
Roles grant no permissions. A fork does not inherit the original session's role.
Clearing a role keeps the title, and `/role` never changes [Focus](#focus).

Changing roles with `/role` or `session_role` sets the model and effort to the first Ctrl+M pick in `sessions/picks.ts` for every role.
A role given to [`session_create`](#launch) does the same at the session's first prompt.
Optional `${XDG_STATE_HOME:-~/.local/state}/opencode/role-defaults.json` overrides that baseline per role live without a reload.
It holds a partial JSON object mapping role keys (`owner`, `coordinator`, `task`, `ongoing`) to pick names from `sessions/picks.ts` (`astra`, `neon`, `opus`), deriving the model, effort, and pool from those picks.
A missing, unreadable, malformed, or non-object file falls back to the first Ctrl+M pick, and unknown keys or invalid values are ignored per role without failing the session.

Existing unsettled role sessions get their first check at the next prompt or idle inbox input, while settled sessions keep their current model even if role defaults change.
Automatic role routing and quota recovery exclude Anthropic Trend, but manually selected Trend Opus `xhigh` still counts as using the Opus default.
The plugin skips pinned sessions (`metadata.pinned: true`) and waits for a capped default to reopen.
Scope edits leave the model alone, and later model or effort changes from Ctrl+M, Lab, or `session_model` stick.

`sessions/server.ts` exposes read-only history queries over `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db` as `tools.opencode.sessions` inside `execute`, returning `{ rows, hidden }`.
Agents denied `execute`, such as `verify/browser`, get the direct `opencode_sessions` tool with rendered text instead.
The Code Mode catalog lists only the tools main sessions use often with their signatures; `sessions/server.ts` also unpins the host's image, video, worktree and session-move tools, and agents find the rest with `search`.
Queries default to 12 rows for `list` and 20 otherwise, accept `limit` up to 1000, and keep a 30-second subprocess deadline.
`since` and `until` bound `list` by update time, and `text`, `reasoning` and `tools` by creation time.
Code Mode strings stop at 50,000 characters with `…`; `text` and `part` rows include `length`, and `part` pages output with `from`.
A mail ID works as a `part`, and opens the message it was delivered in, along with any mail batched with it.
The direct tool keeps 800-character excerpts.
Host-visible tool output stops at 2,000 lines or 50 KiB; return counts, IDs, and short excerpts rather than raw rows from scripts.
Use `list`, `text`, `reasoning`, `tools`, `part`, or `activity` before raw `sql`.
`activity` takes a `session` and lists it and its visible descendants that have activity [Done](#done) waits on, root first.
Closed descendants count, and the caller's own running turn is not excused.
Each row holds only `id` and `reasons`: `busy`, `suspended`, `compacting`, `run` for a [run](#run) whose result hasn't arrived, `queued <type>` for inbox items, and `job <kind>` for running jobs.
Inbox types and job kinds outside the host's fixed sets read as `other`; titles, payloads, commands and job output never appear.
An empty first page means only that the visible tree is quiet, and an unknown session ID is an error.
It does not mean Done is eligible: Done has its own checks and still waits on hidden `REFUSALS` descendants.
`sessions/live.ts` and `activity` in `sessions/query.ts` own these conditions, and Done's member check reuses them.
Raw `sql` can read `session_inbox`, but only the fixed activity checks can read `job`.
Assistant item addresses are `<message ID>#<index>`; bare message IDs read non-assistant text.
The index follows the host's order: `session_part` rows by `ordinal`, then any inline `data.content[]` items.
Raw `sql` and `opencode-db` accept one bound `SELECT` or `WITH` over `session_v2`, `session_message`, `session_part`, `session_inbox`, `event_sequence`, `automation`, `kv` and `project`.
`sqlite_schema` shows only the allowed schema. The only table-valued functions are `json_each` and `json_tree`.
Both readers limit `kv` to plugin storage.

Scripts may open the database directly. Open it read-only with `?mode=ro` or `readonly: true`.
Select only `plugin:` keys from `kv`, which can also hold the machine key and push device secrets.

For quick reads, `opencode-db` is an optional shortcut that hides `REFUSALS` sessions, unlike a direct database query.
On Linux, `dctl setup home` links it into `~/.local/bin`.
Run it from any directory with `opencode-db [--scan] [--timeout 2m] "<SELECT or WITH>" [value…]`.
Use `-` for SQL on stdin. Each `?` takes the next argument as text.
It runs at the lowest CPU priority, so many calls at once leave the server and other work room.
Message and part reads require a bounded index seek, such as on `session_id` or a part's `message_id`, unless you pass `--scan` to the command.

```bash
opencode-db --scan 'SELECT session_id, data FROM session_message WHERE type = ?' user
```

The command streams one JSON object per row, without clipping strings, limiting rows or converting timestamps.
The deadline defaults to 2 minutes and accepts up to 10 minutes in `ms`, `s` or `m`.
Check the exit status before using the results: a timeout or query error can leave partial output and exits nonzero with a message on stderr.
Closing the pipe early with `head` stops the command quietly.

To see how long mail sat in idle sessions and what judge wakes cost, run `bun plugins/sessions/idling.ts [--since <time>] [--until <time>]` from `config/opencode`; it compares the last seven days with the seven before unless you set a range.

A title tag is an uppercase prefix such as `[CLOSED,FIX] ` or `[REFUSALS] `, defined in `sessions/tags.ts`.
It holds an optional state (`CLOSED`, `ARCHIVED`, or `RESEARCH`) first, then flags (`FIX`, `ISSUES`, `REVIEWME`, `TODO`, or `REFUSALS`), with at least one name.
Only tags with a state count as closed; unknown names or misplaced states make a prefix unrecognized.
Writes deduplicate flags in the order above; see [done's tag criteria](../skills/orchestration/done/SKILL.md#tags) to choose them.

`sessions/query.ts` hides `REFUSALS` sessions and their children and forks at every depth from both readers; the TUI still shows them.
The same filter covers messages, parts, queued input and event counters.
Both readers omit any automation or plugin storage row that mentions a hidden session ID.
Successful Code Mode queries return the store-wide `hidden` count; rendered text appends it when nonzero.
Direct session and part lookups refuse hidden targets.
Visible text results and query errors replace exact hidden-title copies with `[hidden by refusals]` before clipping or paging.
Plain-title copies are included only with at least two words and 10 characters, excluding default titles; matching is case-sensitive and covers up to two JSON-escape layers.

`sessions/server.ts` exposes `tools.opencode.session_tag` in Code Mode with optional lowercase `state`, `flags`, and `add` (at least one required).
It rewrites the title tag, keeps any `refusals` flag and the rest of the title, and writes nothing when the tag is unchanged.
Omitting `state` keeps the current one; `state: "open"` clears a `CLOSED` state and keeps the flags, and refuses `ARCHIVED` and `RESEARCH` sessions.
`flags` replaces flags, `add` adds (after `flags` if both are passed), and omitting both keeps them.
It refuses a `todo` flag on a session without a state, so it never writes an open `[TODO]` tag; to reopen a session flagged `todo`, pass `flags` without it.
It won't close another session that has a card open for Cullyn or a command he started, because he'd lose it and nobody would be told.
An open lane's [question card](#question-cards) counts too.
It also won't while that session's approved [set](#running-a-set) is running, because the rest of the set would never run.
It refuses another session flagged `REFUSALS` without echoing its title, and asks for a rename when the retagged title would parse as a different tag, such as a second bracketed prefix left in front.
Only top-level sessions can call it or be tagged; `sessionID` defaults to the caller, and a missing title becomes `New session - <ISO time>`.

For `/improve`, `tools.opencode.session_resolve` records one verified fix on another idle, state-tagged `ISSUES` root.
`sessions/issues.ts` appends `{ root, issue, evidence, at, clearSeq? }` to `metadata.issueResolutions`.
It deduplicates issue names case-insensitively within a root, ignoring inherited entries for other roots.
With `remaining: false`, `clearSeq` records the session event sequence expected after the history write.
If the title write fails, identical input can retry removing only `ISSUES` while that entry is last and the sequence still matches.
A newer event invalidates the retry, even if the title looks unchanged.

`sessions/server.ts` also exposes `tools.opencode.session_model` to switch a top-level session's stored model to a `provider/model#variant` ref.
It validates the ref against available models and starts no turn. [Mail](#mail) has separate wake rules.
With a [default model](#default-model) saved, a busy session or one with a staged undo switches once that settles.
Only top-level sessions can call it; it refuses child sessions and other sessions flagged `REFUSALS`.

Owners and PMs use `tools.opencode.session_role` to assign, change, or clear the role of a top-level session, including their own.
Any session can also make one it opens a Contributor or Maintainer, or itself when it has no role and no Owner or PM directs it.
For any other caller, the tool refuses Owner and PM without `requested: true`, which means the user asked for that role or approved it.
To give a new session its role before its first turn, pass `role` to [`session_create`](#launch) instead.
It takes `{ sessionID, role, term?, scope?, requested?, under? }`, where `role` is `owner`, `coordinator`, `contributor`, or `null` to clear.
Use `contributor` with `term: "task"` for a Contributor delivering one result or `term: "ongoing"` for a Maintainer handling recurring work until retired.
Other roles reject `term`; `scope` is required unless clearing.
It returns `{ sessionID, role, term?, scope?, title, renamed, park? }`.
Like `/role`, it checks the title and role again right before saving and fails as stale if either changed.
A title that doesn't match the role's naming is renamed, and `renamed` reports it.
Clearing keeps the title, and so does passing `under` with the role and scope the session already has.
An Owner takes one joined word in caps, a PM takes `NAME PM` in caps, and a Contributor or Maintainer takes the scope in Title Case.
Title Case keeps a word that already has a capital, so write an acronym in a mixed-case scope; a scope in all caps is lowercased first.
A Maintainer keeps a mixed-case title that matches its scope apart from capitals.
`under` names the top-level session this one works under and saves it as `metadata.origin`, so the session follows its [Focus](#focus).
It refuses a loop, a child session, another session hidden by `REFUSALS` (including a fork), and any move that would turn Focus off.
The link and the role save in one write.
If the target becomes hidden by `REFUSALS` before the reply, the call fails without saying whether they were saved.
Only top-level sessions outside automation runs can call it.
It refuses child, closed, archived, and research targets, and other sessions hidden by `REFUSALS`, including forks.

A PM saves the order of its sessions with `tools.opencode.session_order({ sessions })`, most important first, and Lab shows that order on the app's page.
Each call replaces the caller's own list in `metadata.sessionOrder`, and an empty list removes it.
It takes at most 40 open top-level sessions and refuses repeats, the PM itself, and sessions flagged `REFUSALS`.
Losing the PM role removes the list.

The `sessions` RPC's `models` method returns the `picks` from `sessions/picks.ts` with default `variant` and `variants` from the model list, leaving out a pick whose default is unlisted or that has more than eight variants.
Each pick's `label` is its short label from `picks`.
Its `setModel` method takes any listed model and switches to the model's default when `variant` is omitted.
For the `claude` pool, it uses the same `pool.ts` rule as `ctrl+m` across accounts that list the model and variant: main accounts first, then Trend when they are capped.
It refuses with the declared errors `child_session`, `refusals`, `model_unavailable`, or `variant_unavailable`.
Unlike `session_model`, it also refuses forks and children of `REFUSALS` sessions, as `sessions/query.ts` hides them.
Its `catalog` method returns every listed model for the phone's search, with the main accounts folded into `claude` and a provider named `claude` ignored.
It caps the list at 200 entries, replaces an invalid name with the model ID, and sends no variants for a model with more than eight.
Its `context` method returns `{tokens, limit}` for up to 200 roots, as the statusline measures them, with `limit` set to the root model's `ladder(model).target` scale; roots with no measured turn are left out.
`models`, `setModel`, and `catalog` read the model list of the location the request names in `location[directory]`.
Its `setTitle` method takes `{ sessionID, expected, title }` and renames an open root for the phone without starting a turn.
`expected` is the full current title with its tag prefix; the method refuses with `stale` when the stored title differs, or when the session is closed, archived or in research.
`title` is one line of one to four words and at most 36 characters, with single spaces and no tag prefix.
The method keeps the session's tag prefix, applies the [Retitle](#retitle) casing rule for the session's role, and returns the saved title as `{ title }`.
It refuses with `invalid` when the cased title breaks those limits, and records the saved body as `metadata.userTitle`.
It also refuses with `invalid` when the cased title would leave an active Maintainer in all caps, as `X` or `V2` would.
It changes no role, scope, model, Focus, tag or park, and it shares the per-session write queue with role changes and auto-retitle.
It refuses a child with `child_session` and a session hidden by `REFUSALS` with `refusals`.
Its `providerStats` method reads the [step table](#step-table) for rolling `24h` and `7d` usage per raw `providerID`: root sessions, subagents, assistant steps, tokens, and cost.
It leaves out `REFUSALS` trees and their forks as `sessions/query.ts` does, and the messages a fork copied from before it was created.
It runs in a short-lived Bun subprocess killed after 8 seconds.
Each window keeps at most the 16 providers with the most tokens, sorted by ID.
Its `dashboard` method reads the same table for Lab's six periods, with a 30-second limit.
Its `messages` method takes `{ sessionID, limit, cursor, steps }` and returns a session's messages newest first, as `GET /api/session/{id}/message` does, with only what ganglia reads.
It leaves out files, reasoning and provider data, and every tool's output except the text of `questions`.
It keeps tool input only for `questions` and `workflow`, and tool metadata only for those two and `mail`.
It returns `{ data, cursor: { next } }`, and its cursors are OpenCode's own, so a reader can carry on from one there.
A page holds at most 25 messages whatever `limit` asks, since the read runs on OpenCode's main thread.
With `steps: true` it holds up to 200, each with only its status, outcome, times, model and tokens, plus the metadata of a subagent's notice.
`live: true` marks a newest reply that is still being written; the store can lag behind it, so read it from `GET /api/session/{id}/message/{messageID}`.
It refuses an unknown session with `missing`, and one hidden by `REFUSALS` or with a deleted ancestor with `refusals`.

### Step table

`sessions/steps.ts` keeps one row per OpenCode assistant step or Grok CLI turn in `${XDG_STATE_HOME:-~/.local/state}/opencode/steps.db`.
`providerStats` and `dashboard` read IDs, times, models, token counts and cost from it, with no titles, directories or message text.
The `source` column tells `opencode` steps from `grok` turns.

> [!CAUTION] Don't delete `steps.db`
>
> - It holds the only copy of undone and deleted steps, and of Grok turns whose files are gone.
> - It remembers which deleted sessions were hidden, so their children and forks stay hidden.
> - Its change numbers start over in a new file, and a copy that followed the old one refuses the new one.

Every run takes the write lock and checks `~/.grok/sessions/*/*/usage.json`.
`sessions/grok.ts` reads only changed files and updates a Grok session's turns after the whole file passes validation.
A turn the new file lacks is marked `reverted`.
Missing or malformed files leave stored turns intact.

Grok turns add tokens and the CLI's dollar cost to `xai/grok-4.7` at `endedAt`.
They don't add sessions, subagents, steps or work time.
The CLI includes cache reads and writes in input and reasoning in output, so the importer subtracts them before counting them separately.

The run then updates OpenCode steps and answers from one read-only snapshot of the session store:

- **Changed sessions** are those whose event `seq` or `time_updated` moved, ordered by their last saved `time_updated`.
  - If a session has stored steps and its last check finished, only steps past its saved `seq` are read.
  - It gets a full comparison by ID, row position and `time_updated` otherwise, or when `seq` is missing or went backwards, or an active step is gone.
- **Vanished sessions** keep their rows, marked `deleted`.
- **Unfinished steps** are read again on every run.
- **Every session** comes due for a full comparison after a day while active, or after a week once a full check ran at least a day after its `time_updated`.
  - Active sessions run before settled ones, oldest check first, until a run has compared about 1,000 steps.
  - A larger session is still compared whole in one run.
  - No further session starts once 1 second of the 4-second budget is used.
  - Sessions still due when a run stops wait for the next one, and the run still answers.
  - An old session deleted and re-imported within minutes could miss a step for up to a week.

Forks and prices are worked out when the table is read, so a price change also applies to old steps.
Hidden sessions are worked out on every run over every session the table has seen, so a later `REFUSALS` flag also applies to old steps.
Cursor steps with all zero token counts are `unreported` once finished and `deferred` while unfinished.

Token counts and times are stored as safe integers, because one other value stops a reader that expects whole numbers.

- A **count** is rounded, and one past the largest safe integer becomes 0.
- A **tool time** that isn't a safe integer becomes -1, which means the start is unknown.
- A **stream or finish time** that isn't a safe integer is stored as missing.
- A step whose **creation time** isn't a safe integer above 0 is left out, like one that doesn't parse.

A run stops updating after 4 seconds and saves what it has, even partway through a session.
If changed sessions are still left, or the daily check stopped partway through one, it fails with `step table still building` instead of returning partial numbers.
The next run continues with the sessions that have waited longest.
A build from scratch takes about eight runs.

#### Change numbers

`sessions/changes.ts` gives every change to a row the next number, so a reader can copy the table by asking for rows whose `rev` is past the last one it has.

- **A step** is one row per ID and is never deleted.
  - An undone step, or one that no longer parses, keeps its last values with `removed = 'reverted'`.
  - A step whose session is gone gets `removed = 'deleted'`.
  - A rewrite with the same values keeps its `rev`, and `rev` 0 means not numbered yet.
- **A session** row stays after the session is deleted.
  - It gets a `rev` when it becomes hidden, but none if it was hidden when first seen.
  - `first` is the first number given to a step of it that may be copied.
- **`meta`** holds the file's random `epoch`, the last `rev` given out, and `behind`, the work the last run left over.
  - `orphans` counts the live sessions the upgrade hid because their parent or fork source was already gone.

Saves use `synchronous = EXTRA`, because a power cut can undo the last save under SQLite's default.
The next run would then give out numbers that a reader has already copied.

> [!IMPORTANT] Add a migration when a change alters what a row holds
>
> - Raise `version` in `steps.ts` and upgrade stored rows in the same transaction, without dropping any.
> - To parse old steps again, set `stale = 1` on their rows; runs work through them without holding back an answer.
>   - Limit that update to `source = 'opencode'`, because nothing parses Grok rows again.
> - The plugin refuses newer versions without changing the file.

#### Hour packs

`sessions/packs.ts` saves a finished hour's rows as compressed columns in `packs (hour, data)` the first time a read needs them.
A pack is deleted once its hour is more than 31 days old.
The current hour is always read straight from `steps`.
Packs hold the rows themselves, so forks, hidden sessions and prices are still worked out at read time, and packs never touch `rev`.

- **Triggers** (`packs_insert`, `packs_update`, `packs_delete`) drop an hour's pack when a row is added, replaced, removed or changed in `position`, `removed` or any packed column.
  - A change to `rev` alone leaves packs in place.
- **Layout checks** compare `sqlite_schema` against the expected table and trigger text, which carries the watched columns and format number.
  - If any of the four objects is missing or differs, the run drops all three triggers and `packs` and recreates them in its transaction.
- **Deadline fallback** starts no new pack past the 4-second budget and reads remaining hours straight from `steps` inside the transaction.
- **Reads** finish before the transaction commits, and totals are added up after both databases close.

> [!CAUTION] Never drop `packs` while its triggers remain
>
> - Every write to `steps` then fails, which stops the record.
> - To roll back, revert the plugin and leave `packs` and its triggers in place.
> - To remove them, drop all three triggers and the table in one transaction.

#### Tool calls

`sessions/calls.ts` keeps the tool calls of each finished step in the `calls` table, so a reader can copy them with the step.
A row holds the step's ID, its agent, the calls as JSON, how many there are and how many failed.
A call holds its tool, status, times, error type, exit code and sizes, but never its arguments, output or error message.

- **No row** means the step's calls haven't been read, such as while it's still running or when it was undone first.
  - Steps of a hidden session and steps a fork copied aren't read.
  - Showing a session again gives its steps new change numbers, so they're read then.
- **Saving a row** gives its step the next [change number](#change-numbers) in the same transaction.
- **A step** keeps its first 1,000 calls, and a value outside the reader's limits is left out or stored as `other`.
- **A tool or agent name** is `other` until it has appeared in a completed call from a session outside `~/LeadPier` and `~/trend`.
  - A session counts as inside if any directory it has ever had is there, or if one is missing or isn't absolute.
  - A name that becomes known later doesn't change rows already saved.

Each `dashboard` refresh starts one run in its own process, after it has answered.
A run reads the session store without holding `steps.db`, then takes the write lock to save up to 500 steps at a time.
It stops after about 15,000 steps or 30 seconds, and the plugin never has two running at once.
A failure never reaches the Dashboard, and the same one is logged again only after a run has succeeded.

The plugin's run saves new steps only.
Its last write puts the refresh's finish time and length in the one-row `call_refresh` table, where a missing `ms` means the refresh failed.

> [!IMPORTANT] Load history outside OpenCode's server
>
> - The plugin never loads history, because hours of extra reading and writing there could slow every session.
> - Before each run, check `call_refresh` and wait while refreshes are failing or slow.

From `config/opencode/plugins`, this command loads one run of history:

```bash
bun sessions/calls.ts <opencode.db> <steps.db> history
```

It prints `{"saved":15000,"done":false}`, or `{"error":"…"}` with exit code 0 when it fails.
Run it again until `done` is true.
It can overlap the plugin's run: if one has moved the progress, the other's save is refused and its next run carries on from there.

New steps still come first, then history, newest changes first:

1. It reads the sessions outside `~/LeadPier` and `~/trend`, which fills the list of known names.
2. Only then does it read any step from those two, new ones included.

Progress is saved with each group, so a run that is killed loses at most the group it was reading.
One killed while saving can leave a journal behind, and a read-only reader then fails until the next refresh clears it.

To send every saved step again, raise `round` in `calls.ts` and run the same command until it's done; it gives each one a new change number before it goes on with history.
The table is created without raising `version`, so older plugin code still opens the file.

### Default model

Apply on the Dashboard saves one default model for every open top-level Collab session.
Until the first Apply, nothing is saved and every session keeps its model.

- **Idle sessions** switch right away, and no turn starts.
  One whose folder isn't loaded yet switches when it loads.
- **Busy sessions** finish the current reply and every queued one on the old model, then switch.
- **New sessions and forks** start on the default.
  A new session keeps its own model if `session_create` was given one, or if it was created with a different model than Home shows by default.
- **A model picked for one session** stays until the next Apply.
- **Child, closed, archived, automation and `REFUSALS` sessions** are never switched.
- **A session with a staged undo** switches after the undo is cleared or committed.

A session stays put while the default has no open account, and the switch is tried again at its next prompt or idle.
[Quota recovery](#quota-recovery) can still move a session.
It returns to the default once that has room again.
Claude and OpenAI caps are tracked live, but other providers' caps come from the usage cache, where a stale reading would send every turn back to a spent model.
So on those providers it also stays off the failed model until the reported reset, or for 10 minutes if none was given.
A later Apply or pick of that model overrides the wait.
Role defaults don't apply to these sessions while a default is saved.

**A Claude default** either uses the `claude` pool or names one account.
On the pool, the main accounts count as one model, so a session never switches just to change account.
A default on the pool never puts a top-level session on Trend.
A default that names `anthropic-cullyn`, `anthropic-personal` or `anthropic` (Trend) pins sessions to that account:

- **Sessions on any other account** switch to it under the rules above, and new sessions and forks start on it.
- **While it's out of room**, a session on a Claude account with room stays there, and any other session takes the pool's choice.
  - It doesn't follow the pool's ranking after that, since each move costs the session its prompt cache.
  - It returns at its next prompt or idle after the account reopens, including when failover moved it mid-turn.
- **Changing only the Claude account in one session** isn't a pick, so the session returns to the named account.
  - A Claude pick saved through `setModel` still means the pool, or Trend if the pick named Trend.

Room comes from the [lanes](#lanes) picker, which treats Trend's 5-hour window as full at 90%.

Two cases can still give one reply on the old model before the session switches:

- A session cut off by a host crash still reads as busy until its next reply ends.
- A session with no agent can be woken without a prompt, such as by mail, before its folder has loaded.

`sessions/align.ts` does the switching, and `sessions/choices.ts` keeps the default and each session's pick under `${XDG_STATE_HOME:-~/.local/state}/opencode/reply-defaults/`.
Picks come from the host's own history of model switches, so they survive a plugin reload or host restart.
In a new session, the terminal can switch to Home's model by itself before the first prompt, so such a switch isn't read as a pick; pressing Esc on the first prompt can rarely hide a real pick of that model.

> [!WARNING] Switch a top-level session's model with `assign`, and create one with `starting`
>
> A plugin that calls `ctx.session.switchModel` directly on one of these sessions is recorded as the user picking that model.
>
> A plugin that creates a session and wakes it without a prompt must create it on `starting` from `sessions/align.ts`, as Done's Retro does, or its first reply can use the old model.

The `sessions` RPC reports the state to Lab through `orchestratorDefault`:

- `null` means this host can't do the switching, or the saved default can't be read.
- `{ active: false }` means nothing is saved yet.
- Otherwise it returns the default, its `revision`, `next`, and `account` when it's known.

`next` is the model each requested session should have, even after it has switched.
For a default that names a Claude account, it shows that account even while it's out of room.

`account` is the usage card a new session on the default would use now: `anthropic`, `anthropic-personal`, `anthropic-cullyn`, `openai`, `openai-trend` or `agy`.
It can change without changing `revision`.
It's left out when nothing is open, when no open OpenAI login has a current weekly reading, when the default uses another provider, or when reading it takes more than 500 ms.
An older session with no saved OpenAI login uses the [active connection](#openai-guard) instead, so its login can differ from `account`.

It reports `null` when a method it needs is missing, when a session it prompted or saw start went idle more than 5 seconds ago without an end event, or when a switch reports success but the old model is still stored.
The next end event or clean switch restores the saved default with the same revision.
One session failing to switch for any other reason leaves the default active.

While it reports `null`, `setModel` accepts a missing revision and saves the pick for when the default comes back.
If the saved default can't be read, picks work as if nothing were saved, and `setOrchestratorDefault` refuses with `unsupported` and leaves the file alone.
The first call after it can be read again starts saving those picks, so `next` can be out of date in that one reply.

A session with no agent uses its folder's default agent, which is only known once that folder's plugins have loaded.
`orchestratorDefault` waits up to 8 seconds for that, then logs the folder and leaves only its sessions with no agent out of `next`.
Later calls skip that folder until it loads, and a pick there fails at once instead of counting as uncovered.
`setModel` and `setOrchestratorDefault` first wait for the folder they are called in, so they accept models that only its `opencode.json` defines.

`setOrchestratorDefault` returns once the default is saved, without waiting for sessions to switch.
It and `setModel` refuse with `stale` when `expectedRevision` isn't the current one.
For a session the default doesn't cover, such as one running another agent, `setModel` takes an empty or missing revision and refuses any other.

### Quota recovery

After [Claude account failover](anthropic/README.md#usage-caps-and-failover) or [OpenAI login selection](#openai-guard), `sessions/recovery.ts` handles confirmed rate and usage limits on primary Collab and child requests.
Only children try the same Claude model on Cursor before the shared queue.
Recovery retries the same step on the first available `xhigh` pick in `sessions/picks.ts`, skipping models that failed this turn.
Root recovery excludes Anthropic Trend.
Children use [lane restrictions](#lanes) and stay in the same session and workflow step.
It preserves pinned sessions and user changes to the model or variant.
It stops the model switch if the failed step already produced text or called a tool.

An [OpenAI guard](#openai-guard) interrupt first reaches the host as a transport read failure.
The host retries on the same model, so Astra stays on Astra when another login has room.
After partial output, the host records the failed reply and starts a new one.
The retry keeps the history through the last local tool that ran and drops any trailing partial output.
That settled interrupt does not prevent a model switch if the retry finds every login closed.

When recovery moves a role session or the default is capped at the first check, the plugin records the current model and effort.
The next input with room on the role's default provider switches it back, unless the model or effort changed in the meantime.
The plugin checks user prompts before admission.
Synthetic input such as mail only triggers a check while the session is idle.

Native usage and quota errors qualify directly.
The OpenAI guard's local 429 carries `insufficient_quota`, which the host reports as `provider.quota` even without a retry delay.
For a rate-limit error, Claude must have exhausted account failover, or another provider must have asked for a delay longer than 30 seconds.
Short bursts keep the host's retry policy.
For `agy`, only the explicit `RESOURCE_EXHAUSTED` notice with code 429 qualifies; a refusal does not.

If no pick remains, a failed root can [park](#parking) until the first known reset from a fresh, capped usage window, with `resume: true`.
This park sets no alarm: at the reset it only shows as due in `parked`, and someone must release it.
An Owner or PM gets a work `wait` until that reset instead, which has its own alarm.
A retry delay alone cannot set a wake time.
Pending input, running children, and text or tools since the last input prevent automatic parking.
If a child cannot switch safely, the host sends its usual error report to the parent.
The context hook asks the parent to check prior work before continuing.
Recovery never parks or replaces a child.

### Jobs cut off by a restart

If the server dies during a background job, the next server leaves the job's notice in the session's inbox without starting a turn.
`revive/jobs.ts` then starts one turn for an idle root session, so it learns that the job ended.
That turn covers all of the session's notices from the restart, and no job gets a second one.
One folder searches for these notices at startup, and after that looks only at the session whose job just ended.
Each folder tells its own sessions, because no other folder can see their permission prompts, and one that isn't loaded gets loaded first.

Sessions that are parked, stopped, closed, archived or run by an automation stay as they are.
So do sessions with other input or a [question card](#question-cards) notice waiting, an open form or permission prompt, a staged undo, an active or paused goal, or a ready `you` step.
Their notices wait for the next turn, as do any from before the current server started.

### Parking

A parked session is set aside with a reason and a wake condition; the [park skill](../skills/orchestration/park/SKILL.md) says when agents park.
The [Mail](#mail) plugin calls unread mail “parked” even when the session itself is active.
The Open list, `parked`, SESSION PM and the Lab bridge read `park` in top-level session metadata.
Parking adds no title tag and leaves the states and flags in `sessions/tags.ts` unchanged.

```ts
type Park = {
  why: string; // short reason shown in lists
  next: string; // exact next step on return
  note?: string;
  checkpoint?: string;
  wake: Wake;
  resume: boolean; // true: next is already-approved work
  at: number; // ms epoch when parked
  by: string; // session ID that wrote the record
};

type Wake =
  | { kind: "manual" }
  | { kind: "wait"; at: number; timer: string; lapses: number }
  | { kind: "time"; at: number; timer?: string } // ms epoch; timer: alarm ID
  | { kind: "soak"; at: number; timer?: string } // ms epoch; timer: alarm ID
  | { kind: "usage"; provider: string }
  | { kind: "blocked"; on: string; condition?: string; request?: string }
  | { kind: "qa"; on: "desk" | "phone" }
  | { kind: "check"; command: string; cwd?: string }
  | { kind: "dependency"; on: string; automation?: string; human?: true }
  | { kind: "review"; on: string } // who or what is reviewing
  | { kind: "work" }
  | { kind: "personal" }
  | { kind: "backburner" };
```

`sessions/park.ts` owns the record and wake schemas, wake glyphs and tones, list labels, and notice text; `sessions/wake.ts` builds records and judges wakes.
Each metadata update replaces the whole map, so writers spread it (`{ ...metadata, park }`), as `lanes/server.ts` does.

`tools.opencode.session_park` takes `{ sessionID?, why?, next?, note?, wake?, resume?, handoff?, ask?: true, clear?: true, expectedAt?, evidence? }` and returns `{ sessionID, park?, receipt? }`; `sessionID` defaults to the caller.
A set needs `why`, `next`, and `wake`; only `clear: true` can omit them.
A set also refuses another session with a card open or an approved Publish set running, as `session_tag` does.
`why` fits one line of 120 Unicode code points and `note` holds up to 32 KiB, like a chat reply.
The notice sent with every request while parked and the park record in checkpoints show only a longer note's first 500 characters; `parked`, the tool result and the clear notice carry it whole.
Clearing another session or any `blocked` link requires the current `park.at` as `expectedAt`.
Clearing `blocked`, `dependency`, `check` or `review` by tool also requires evidence.
An active Owner or PM can end any other visible open session's park, including a live `blocked` link, unless Cullyn [stopped that session from Lab](#stopping-a-plan).
They must always give evidence saying why.
For everyone else, only the owning session can clear a script-backed dependency.
Clearing an unparked session returns no receipt and changes nothing, except to retry a wake it is still owed.
The tool accepts `at` as an ISO string or epoch ms and stores it as ms.
`resume` is always true for `wait` and defaults to true for `usage`, false otherwise.
It rejects an unknown usage provider ID or one with no weekly window, a blank `dependency.on` or `review.on`, and a `blocked.on` that is not another existing top-level session or is flagged `REFUSALS`.
Only top-level sessions can call it or be parked; it refuses closed, archived, and research sessions, and other sessions flagged `REFUSALS`.

An active Owner or PM can't be parked by any route, except by its own work `wait`.
Giving a session either role drops any pending Park offer.
It also ends a deliberate park and wakes the session once, but leaves its own work `wait` alone.
The role is saved but the park stays if Cullyn stopped the session, it has a staged undo, or the role came from another session that is closed or hidden by `REFUSALS`.
`session_role` reports the outcome in `park`.
Setting the same role again retries a release that failed.

Without `ask`, any other root may park only itself, on `blocked` or on `time` or `soak` 1 minute to 366 days ahead.
Cullyn wants to stay in the loop for any hold that another task or a clock will not clear.
Every other kind, and any park of another session, needs `ask: true` or an accepted handoff, even when Cullyn types park.
`sessions/decision.ts` also admits a Park menu pick on the caller's own session.
It checks that Cullyn's own latest message, just before the calling assistant message, carries the pick with a matching kind.
Only a pick the TUI or Lab menu sent with `metadata.parkMenu` counts; pasted picker text does not.
Automation, peer prompts, proposal feedback, mail and child results never count.
The agent must still verify that Cullyn chose the exact terms.
The [quota recovery](#quota-recovery) path checks its own evidence separately.

An assigned Owner, PM or Maintainer can [accept a handoff](../skills/orchestration/park/SKILL.md#accept-a-handoff) by linking a sender that isn't an Owner or PM to itself with `blocked`.
The caller supplies `handoff`, the direct mail ID, only on that call.
The server matches the sender’s completed mail tool call to the delivered letter, excluding completion replies and injected requests.
The caller verifies what the sender needs and accepts responsibility for that specific result.
Neither a role nor a mail delivery triggers a park.

The handoff must follow the last consumed handoff, user input, decision, release and delivered completion.
The target’s `metadata.parkHandoff` records the send time and assistant sequence.
Clearing a deliberate park advances that cutoff so an earlier mail cannot restore it. Forks drop the cutoff.
Another open Owner, PM or Maintainer addressed in the same or a later message, or an unanswered ask in either direction with another open peer, requires review.
Proposals, self-parks and accepted links share the quiet-tree, decision and workflow checks.
A self-park also fails after a dismissal, decline, Change, Double-check or Continue answer since Cullyn's last message.
All three leave deliberate holds, dismissals, delayed workflows, Publish holds and unfinished goals alone.
A ready `you` step in an active workflow is progress, not a pending decision, so it does not block a park.
A park leaves the workflow's state unchanged.

`sessions/ask.ts` stores `{ form, park, by, at, version: 2 }` in the target’s `metadata.parkAsk`.
The draft starts no alarm, proof, peer request or checkpoint.
The server checks for existing decisions, permissions, dismissals and deliberate parks before offering and again at settlement.
Another root and its children must be quiet. A self-offer opens after the turn succeeds.
The server checks the whole tree for activity and open questions.
It checks live forms and permissions on the root and in loaded child Locations without starting old worktrees.

The target Location handles the answer even if the caller’s Location unloads.
On startup, the Sessions plugin loads Locations with pending offers and checks each `parkAsk` again.
After a reload, eviction or restart, it reuses the matching form or restores a missing one with a new ID so the phone can show it again.
The terms and deadline stay the same.
A time or soak offer closes at its deadline without parking.
If a reply arrives as it closes, the server still honors Continue, Double-check and Change.
Unloading a Location does not count as a dismissal.

The **Park** form has `metadata: { kind: "park", version: 2 }` and one custom single-select field.
The TUI and Lab show the wake type, the reason that will appear in Parked and whether work resumes automatically.
**Details** shows the exact condition and next step. In the terminal, press `d` for Details or `c` for Change.
The server checks the stored answer against the exact form, root and draft before applying it once.
New input, a new turn, a move or closure withdraws the offer without recording a refusal.

- **Park** alone confirms (`park:<formID>`). It leaves a receipt without waking the session.
- **Change** sends feedback for a revised proposal. **Double-check** asks whether the hold is still needed.
  Both resume the session without granting permission and require fresh confirmation to park.
- **Continue** skips the hold, resumes only approved work and suppresses another offer.
- **Dismiss** or Esc hides the offer with a brief **Undo** before declining silently.

Both clients reserve the form’s exact action values for picks. Plain `park` and `decline` are feedback.
Unversioned offers keep their original **Confirm** and **Don’t park** buttons and edit rules.
On those forms only, the terminal treats typed `park` and `decline` as picks and Lab rejects them as edits.
Other legacy edits arrive as synthetic `change` notices, like v2 Change feedback.

The TUI and Lab menus call the `sessions` RPC's `park` method with `{ sessionID, kind, detail?, note?, at }` in the target location, where `at` is the submission time in epoch ms.
`sessions/request.ts` checks the pick twice under the session writer and acts only if both checks agree:

| Route      | When                                                                                                     | Effect                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `parked`   | `manual`, `work`, `personal`, `backburner`, either QA kind, or an exact `time` or `soak` on a quiet root | Saves the park as a direct request, then the quiet checkpoint and a `Park confirmed` receipt; nothing wakes |
| `proposed` | The same quiet root with `tomorrow`, `tonight` or a bare `YYYY-MM-DD` date                               | Opens the v2 review; only Cullyn's Park saves it                                                            |
| `queued`   | Any other kind or timing, or a session that needs its own context                                        | Queues the park skill prompt once with `delivery: "queue"`, which wakes the root; returns `messageID`       |

Exact timing is a single duration, such as `2h`, `in 3 hours` or `one week from now`, or `YYYY-MM-DD HH:MM` local time that exists on the calendar.
A word amount needs a space before its unit, so `am`, `and` and `oneh` are not durations.
Clock times, weekdays, combined durations and impossible dates such as February 30 queue.

Maintainers need their own context before parking.
Other sessions need it for an open lane, a root blocked on them, open mail, a stored workflow, an unfinished goal, running work, an undelivered unpark return or carried wait lapses, or carry-forward the checkpoint cannot vouch for.
That carry-forward check needs the last assistant message to be a reply with text that finished with `stop`.
Only succeeded idles and compactions may follow it, and the turn must have ended before the click.
A standing file may be missing or readable; an unreadable one, or one with a `## Regroup` marker, queues.
The router never writes or quotes the standing file, and the existing quiet checkpoint carries it with mail and the last reply.

`why` names the pick, such as "Picked Work in the Park menu"; it never uses the note or the title.
`next` cites that reply by the checkpoint's own timestamp: "Review the 2026-12-18 09:58 reply, standing notes and later input before any work."
When the standing file is over the checkpoint's 16,000-character cut, `next` also recommends a regroup; nothing starts one.
The note is stored unchanged, `resume` is always false, and no route calls a model.

It refuses `child_session`, `refusals` for hidden sessions and their forks and descendants, and `stale` for everything else that blocks a pick:

- An Owner or PM, or a missing, closed, archived, parked, reverting or moved session.
- A pending Park review, a pending Publish or workflow offer, or an open question.
- An open form or permission anywhere in the root's unclosed tree.
- A hold that the prompt would supersede, such as a dismissed park, a delayed workflow or a question kept open.
  - Holds still waiting in the inbox count, since `resume: false` notices stay there until a turn delivers them.
- A click more than 5 minutes ahead of the clock, input or mail newer than the click, a repeat of an admitted request, or any change between the two checks.

These checks run before the root counts as busy, so the pick refuses instead of queueing a prompt that could withdraw, bypass or supersede them.
A refused request changes nothing and never becomes a prompt.
Just before any change, the router checks its 20-second budget and newer input again; a spent budget is an error with no change.
That budget covers only the checks: once a change starts, the call waits for it, so a slow host can still outlast the caller's 30-second timeout.
A failed review offer is an error, not a fallback to the prompt.
The TUI shows fixed copy for any error and never the raw error or the note.
The prompt hook skips the session writer for the message the router is admitting, so queueing from inside the writer cannot deadlock.
Neither menu executes a command.

In the TUI, a parked session shows a bar above the input with the reason and an **Unpark** button, unless a form or permission prompt has replaced the input.
The button and `/unpark` release the viewed session's park at once, without a confirmation, and appear only while that session is parked.
Like `/park`, they are hidden for closed sessions, sessions with a staged undo and `REFUSALS` sessions. `/park` is also hidden for Owners and PMs.
They and an `unpark` [question card](#question-cards) share the `sessions` RPC's `unpark` method, which takes `{ sessionID, parkedAt }` and returns `{ held }`.
The method counts as Cullyn's explicit release, so it clears any kind of park, including `blocked` with its blocker still open, and reaches sessions in any directory.
Call it only for his own action. Agents use `session_park`, which has its own clearing rules.

- `parkedAt` must match the current `park.at`; a changed, ended or unreadable park returns `stale`.
- A staged undo also returns `stale` before anything is cleared, because the host would not wake the session.
- A stopped session stays parked and returns `stale`. Reply there to resume it.
- Children return `child_session`, and hidden sessions return `refusals`.
- `held: true` means a session hold still applies after the release.

`sessions/unpark.ts` clears the park and saves the owed wake as `metadata.parkWake` in one update, then sends one notice that gives the session a turn.
A `session_park` clear by an Owner or PM and a new Owner or PM role take the same path, and the notice says who did it. No other `session_park` clear wakes the session.
If another session did it, only that notice gives its name and reason; `metadata.parkReturn` leaves them out.
On startup, the plugin sends any wake a crash left behind.
A wake from another session is never sent while either one is hidden by `REFUSALS`; it stays owed until a later retry or startup.
An owed wake is dropped if Cullyn has since stopped the session, unless it came from his own Unpark.
Repeating a call for a park it already released returns the first result, sends nothing and leaves a newer park alone.

Only Collab can set a short work `wait` on its own session, and it cannot replace a deliberate park.
Explicit peer holds keep their requested wake condition, such as `blocked` or `dependency`.
`sessions/wait.ts` schedules one native alarm at the requested time (at least one minute ahead) or in 30 minutes by default.
The `Waiting` receipt and notice give the reason, recheck time and next step.
New results, including a failed job or a peer's reply, clear the wait for reassessment and take priority over a simultaneous alarm.
Without a matching alarm, a `standard` or `update` letter that passes the [wake check](#wake-check) and starts a turn can clear the wait on its own.
If the alarm arrives with that letter, the deadline still counts.
The letter does not reset the count of consecutive alarms afterward.
Storing mail does not clear a wait, nor does `standard` or `update` mail that joins a turn something else started. Automation notices, even with `work: true`, wait until it ends.
Collab ignores stale alarms. An internal `Ask check` does not reset the count.
After three consecutive alarms the tool refuses another wait and directs Collab to `questions` with `wait: true` if still blocked.

`sessions/proof.ts` registers one route before saving a dependency:

- **Blocked:** `on` is the peer's session ID and `condition` names the exact result.
  - A stopped peer can't take the request. If the peer is parked, the receipt says the request waits for it to unpark.
  - The server checks for cycles at proposal and registration and serializes blocked writes across roots.
  - The server stores one `info` request and saves its ID as `wake.request`.
  - Only the current saved park can wake an eligible idle peer for that request.
  - If the save is unconfirmed, check `parked` before retrying. Do not send a second request.
  - The peer must receive the request and verify the exact condition before replying.
  - Only delivered `info` from that peer with `replyTo` set to `wake.request`, `completed: true` and evidence in `body` can clear the link by mail.
  - The server rechecks the park timestamp, condition and request ID against the current link.
  - Progress, acknowledgments and replies to older requests do not qualify.
  - A live link also allows Cullyn’s explicit release, an Owner or PM ending it, or a retraction by the blocker with evidence. A retraction wakes the session only if the blocker is an Owner or PM.
  - For a missing, closed or unreachable peer or a legacy link without `request`, verify the result before clearing.
    The parked root, an assigned Maintainer or a session acting on Cullyn’s current instruction can then clear it too.
- **Dependency:** set `human: true` for Cullyn's signal or register a fresh self-owned `Park proof` code automation.
  - The [park skill](../skills/orchestration/park/SKILL.md#observable-conditions) specifies the authorized check and result contract.
  - Admission checks the owner, condition, recurring schedule and unused active ID in the host `automation` table.
  - Release requires a matching delivered run, a successful terminal receipt with that message ID, and nonblank `state.proof`.
  - The host can wake the session before committing the receipt.
  - In that case the same context waits outside the session write queue and rechecks on the existing mail sweep, without another prompt.
  - The script stops with `done: true`. Early release or replacement cancels the matching unfinished check.

The server matches identities and receipts. Agents verify the substantive evidence before proceeding.
No plugin runs commands or code from park data.

`tools.opencode.parked` takes `{ kind?, due? }` and returns `{ rows }`, each `{ id, title, directory, park, due, because }`, where `because` is one line PM can relay.
It skips sessions with a tag state or the `REFUSALS` flag.
Due rules by kind:

- **wait:** never due here; PM skips these.
- **manual** and **backburner:** never due; PM follows the [park skill](../skills/orchestration/park/SKILL.md#pm) to decide when to bring them back.
- **dependency:** due only for PM repair when a registered check is unhealthy or stopped without a handoff.
  - A scheduled check's first counted failure and an in-flight proof do not trigger the alert.
  - A failed or interrupted delivery still needs repair, even if the proof remains queued.
  - The alert is not proof. Keep the hold until verified delivery or explicit release.
- **review:** never due; someone other than Cullyn is checking the work, and Cullyn, an Owner or a PM clears it.
- **work** and **personal:** never due; PM waits for Cullyn to say he's back on paid work or on personal time, matching any narrower scope in `why`.
- **time** and **soak:** due once `wake.at` has passed; soak marks a wait for data to build up before a measurement.
- **usage:** due on overclock, or when every current weekly window of the provider is `spare`.
  - A window without a verdict counts as not spare.
  - Each Anthropic account is its own usage provider, so the record names one account's ID.
- **blocked:** due for PM verification when the blocker closes or disappears. Closure does not prove completion.
- **qa:** `desk` is due while the Hyprland desktop is unlocked; `phone` is never due here and shows on the phone's Parked list.
- **check:** never due here; PM reviews the authorized read-only test and runs it through the guarded shell.

A user message without `metadata.automation`, including `/regroup`, clears only that session's park.
A `time` or `soak` park set through `session_park` or the menu arms one native `Park time` alarm at `wake.at` in `sessions/wait.ts`; an automatic [quota park](#quota-recovery) arms none.
When the plugin verifies that alarm's delivery at or after `at` by its own clock, the park clears as "time reached" and the session gets a turn; `resume: false` leaves a session hold.
An earlier Run now is ignored.
On startup, reopen and unarchive, the plugin checks the host's alarm records: such a park still ahead keeps or adopts its matching alarm or gets a new one, and the session's extra `Park time` alarms are deleted.
It never arms a quota park or re-arms an overdue one, which stays parked for PM.
A fork drops `park` from the new session.
Release grants no approval and leaves release freezes intact.
PM wakes matching focus holds only with `resume: true` and an approved `next`.
It leaves the rest parked and brings them to Cullyn once as a group.
For parks other than `wait`, the notice carries the reason, condition, next step, resume policy and optional note.
It tells the session to handle mail without resuming, and to check and clear the park first if mail shows it is over.
On release, a new notice carries the handoff and any explicit clear evidence.
`resume: false` brings the decision to Cullyn. A wake grants no approval.

`sessions/notices.ts` adds a wait or park notice to a root's messages when its text changes, after the newest message and its tool results.
Later requests repeat it in the same place, which keeps the cached prompt before it.
The newest notice is the current one, and a last notice says when no wait or park applies any more.
If compaction, an undo or a fork removes the message a notice followed, the next request adds any current notice at the end.
The transcript does not show notices; they live in plugin storage under `notices/<sessionID>` until the session is deleted.
If that storage fails, the current notice still goes out, but notices can move or drop out, so the cache may be rewritten.
Gemini also gets the current notice in its system text each turn, because `agy` can trim or summarize messages; the message is what reaches a turn already in progress.

While any park other than `wait` applies, no workflow step dispatches, even with `resume: true` or after a mail wake.
After an actual clear, `resume: true` continues the already-approved, unchanged `next`, and a `wait` holds nothing.
A park with `resume: false` is a **session hold**, the only way to freeze a workflow.
While a hold applies, `subagent` admission and step links refuse `step` launches, and automatic revive stays off.
The [Ask check](#idle-check) drops only its ready and `you` step nudges; workflow status still shows progress, and real requests still count.
One-shot children still launch.
The hold outlasts the clear until Cullyn's next own input or until he starts a workflow.
His input includes a message, a card he answers and a real Publish approval or change.
Mail, automation, dismissals, **Not now**, restarts, `sessionOrigin` peer prompts and incidental wakes do not end it.
Scope-specific holds and authorizations stay as they were, and a wake or clear alone grants nothing.
The session acts within the actual scope of Cullyn's instruction, answer or started workflow, asks under **Asking** only about a `next` that is still unapproved, and respects his decisions and deferrals.

Open and Recent sort sessions without a tag state into groups; the first match wins:

- **Waiting:** a pending form, [qualifying question](#question-cards) or permission prompt in the tree.
- **Running:** mid-turn, or with a child mid-turn.
- **Waiting:** in Open only, a session parked for desktop QA (`qa · desk`) keeps its monitor icon and park search terms.
- **Parked:** all other parks, including desktop QA in Recent. The wake icon and its color indicate the kind, and search matches `why`.
  - Work waits and set times both show as **Scheduled**, with one icon and color.
  - Work waits show a shortened reason and local recheck time, with a weekday or date for later days.
  - Search also matches the kind label: manual, rechecks <time> or on any result, until <date>, soak · until <date>, usage · <provider>, blocked · <peer title>, qa · <device>, check, dependency · <on>, external review · <on>, work, personal, or backburner.
- **Idle:** updated less than 7 days ago; footers lead with "workflow 3/7" for an unfinished stored workflow.
- **Stale:** updated 7 or more days ago; PM re-evaluates or respawns these by hand, except Owners and PMs, which may stay idle.

Each Waiting row shows one decision mark in the gutter, the first of these the session tree holds:

| Decision   | Mark                     | Label before the project |
| ---------- | ------------------------ | ------------------------ |
| Done       | green checkered flag     |                          |
| Permission | orange `!`               |                          |
| Publish    | cyan tray arrow          | Push, Deploy or Post     |
| Park       | bright blue pause circle | Review park              |
| Question   | purple `?`               |                          |

These marks are pending requests.
A ready `you` step alone does not make a row Waiting; the session asks its card under **Asking**.
With two or more, the row adds a circled count after the label, or a 9+ circle above nine.
Each form counts once, whatever its fields, and so does each permission prompt.
`ctrl+e` expands the selected row to list each decision kind with its count, and again collapses it.
`tab` filters both pickers to one present kind at a time, in the order above, then clears the filter; the title names it.
A filtered row leads with the matching decision, even when another would lead.
Search also matches decision words, such as publish, push or review.

Open sorts Waiting in the table's order, then sessions without a decision.
Each TUI tracks these requests from startup, so both pickers list Waiting at once, then recheck it with the server.
Recent puts permissions first, then other requests and the remaining sessions.
Search matches the group name and the detail line, so "parked usage" or "stale" filters.

Both pickers and the sidebar title show a session's [role](#sessions) in the title itself, from `looks` in `sessions/dither.ts`:

| Role        | Title in the pickers | Dots after the title          |
| ----------- | -------------------- | ----------------------------- |
| Owner       | orange first letter  | orange peaks                  |
| PM          | sky `PM`             | sky lines that split and join |
| Maintainer  | blue                 | blue rings                    |
| Contributor | plain                |                               |
| None        | italic               |                               |

- The dots are braille characters, up to 13 cells in a picker and 8 in the sidebar.
  - They shrink to the free space, and under 4 cells they don't show.
  - They sit after the title because OpenTUI can't draw an image or pattern under text.
- A closed, archived or research row keeps its faded title and draws its dots in that color.
- The selected row draws its title and dots in the selection's text color.
- In the sidebar, Owner and PM titles keep the plain text color.

While a top-level session without a tag state is parked, `sessions/tui.tsx` prefixes its sidebar title with the wake glyph and tints it in that wake's palette color, keeping the tint across theme reloads.
A parked Maintainer's title takes the wake color instead of blue.
Unpark, session switch, or plugin cleanup restores the role's look or the plain title.
Like `retitle/tui.tsx` and `artifact/tui.tsx`, it hooks the native title node through `retitle/title.ts`'s private-field lookup, so a host layout change silently leaves the title unstyled.

`sessions/tui.tsx` binds `ctrl+o` to Open and `ctrl+r` to Recent; `sessions/open.tsx` serves both pickers.
The `ctrl+r` opener does not fire in modal dialogs except from Recent or Open.
`<leader>shift+return` sends `/done` with no arguments to the root session.
`/archive` and `/research` set the root session's state to `ARCHIVED` or `RESEARCH` without running `/done`, keeping its flags, then open Home in its directory so the next prompt starts a new session.
`/refusals` toggles `REFUSALS` on the root session, keeping its state and other flags, and stays in the session.
`cli.json` sets the native `open.menu` and `session.list` bindings to `none` and `session.rename` to `<leader>r`; `/open` and `/sessions` still open the native dialogs.
The plugin omits native pins, quick-switch hints, and direct opening by pasted `ses_` ID.

Open lists only top-level sessions across all projects, excluding closed sessions even from search results.
Recent lists only the current directory's sessions, including closed ones.
Both pickers group open sessions as [Parking](#parking) describes.
Both split Idle into Contributors, Unassigned (no valid role), Maintainers, PMs and Owners, in that order.
Within those priorities, Open with hyprd favors the caller's workspace, then workspace number; rows on the caller's workspace are bold.
Recent and Open without hyprd favor pending input and non-`REFUSALS` sessions with parked mail.
Within each rank, both pickers sort newest first by last update, or by when the session became idle in Idle groups.
Idle footers show elapsed idle time in the statusline's context-pressure colors, from blue under 15 minutes to pink at three days or more.
If the idle timestamp is missing, both pickers use the last update for ordering, age and color.
Recent adds a Closed group last, newest first.
It draws 50 closed sessions, then more as the selection nears the last one; a search covers them all.
A query adds the rest after the host filters, and clearing it drops them before, so neither draws every row at once.
Closed titles are muted, with `RESEARCH` titles in a faint scout blue, unless selected or current; rows retain pending-input and running markers.
In both pickers, an envelope after a session title marks parked mail for open, non-`REFUSALS` sessions.
The marker and mail ranking share one `mail.parked` RPC request on opening, refreshed by [Mail](#mail) instead of querying each session's inbox.

In Recent, `ctrl+d` deletes and `<leader>r` renames the selected session.

Selections in Open and Recent use [`hyprd open`](../../../cmds/cmd/hyprd/README.md#opencode): focus an existing TUI, navigate locally on the target workspace, or open in that workspace's agents Kitty.
Without Kitty pane identity or a hyprd socket, selections navigate locally; other routing failures show an error toast.

The plugin relies on host behavior beyond the published types: extra option fields such as `titleView` and `gutter`, the search input taking focus, selection preservation with a defined `current`, the `modal` mode after dialog replacement, and a home route carrying `location`.
If the host stops forwarding the extra row fields, rows degrade to plain titles without muting or status markers.
Review the selection and navigation assumptions after an OpenCode update.

## Launch

`launch/server.ts` adds `session_create` to the `opencode` Code Mode namespace, so agents call `tools.opencode.session_create` through `execute`.
Inputs are `directory`, `title`, and optional `prompt`, `agent`, `model` (`provider/model#variant`), `role`, and `requested`; the directory must be absolute or start with `~` and must exist.
It creates a top-level session with session metadata `origin` set to the caller's session ID and its model set at creation before the first turn, then sends `prompt` as the first message to start a turn.
Through `origin`, the new session follows the caller's [Focus](#focus).
`role` takes `{ role, scope, term?, requested? }` and creates the session with that role, so its first request already loads the role file.
It follows the [`session_role`](#sessions) rules and stores the same `metadata.sessionRole`, but takes no `under`; use `session_role` to move the session under another one later.
A title that doesn't match the role's naming is renamed, and the result returns the new title.
An invalid role or name fails before any session exists.
So does a title with a closing state or `REFUSALS`, or a call from an automation run.
`role.requested` means the user asked for that Owner or PM role or approved it; the outer `requested` covers only opening the session.
Without `agent`, the session uses the configured default primary agent; a named agent must be a visible primary agent at that directory.
Without `model`, the session uses the calling session's model; an explicit `model` is validated against available models via `sessions/model.ts` and sets `pinned: true` in session metadata so Anthropic first-turn ranking skips that session.
Only top-level sessions can call it, and the new session is not a lane.
The guard's `opencode api` denial points here, but the plugin does not ask for permission through `ctx.permission.assert`.
Callers pass `requested: true` only when the user asked for that session or approved it.
Without it, the tool needs a `prompt` and refuses every caller except an Owner or PM.
The new session then gets `unasked: true` in its metadata, and a note after its prompt says to only read and plan until the user runs its plan.
An unasked Owner or PM can't open others that way until its own history holds a workflow approval.
Owners and PMs created before this marker existed are not limited.
If the prompt fails, the error names the created session, so the agent does not retry and create a duplicate.
There is no persistent state, key, or TUI slot.

## Artifact

Leave a root session unattached by default.
The agent attaches without asking when the session itself owns one lasting ticket, PR or deliverable, such as a site, directory or file.
Reading files, mentioning links and delegating work do not establish ownership.
PMs and other cross-ticket sessions attach only an aggregate view the user explicitly chose, such as **LeadPier Kanban** for **LeadPier Issues**.

An attached session shows one centered sidebar row under its title, an anchor glyph and the artifact name in the theme's interactive color; a click opens the first link (see [Slots](#slots)).
While the row shows, it removes the host's blank line under the title through `retitle/title.ts`'s private-field lookup and restores it when the row goes, so a host layout change can leave the blank line in place.
`/artifact` lists the links, then the other sessions attached; the first link opens like the row, later links open with `xdg-open`, and a session opens in place.

The `artifact` tool, for root sessions only, shows the artifact, links, and other sessions with `{}`, or lists existing names when unattached.
`attach` with optional `links` binds the session, moving any earlier binding; a new name needs `links`, and links change only when given.
Switch only when ownership changes or the user asks.
`detach` removes the binding; artifact records are never deleted.
`slot` sets or, with `null`, clears this session's Firefox slot, alone or with `attach`; the description says to set it only when the user asks.

Reuse an existing name for the same destination.
For a new name, identify what opens rather than copying the session title: prefer `LeadPier #74` over `LeadPier #74 Payment Settings Scope`.
Use one line of 1 to 34 display cells without `/` so the name fits beside the anchor in the 42-cell sidebar.
Older names still work and wrap when needed.
A link is an http or https URL or an absolute path.

Plugin KV holds `artifact/<name>` as `{ links }` and `bind/<sessionID>` as the artifact name, or as `{ name, slot }` while a slot is set.
Other sessions are found by scanning `bind/`, hiding sessions that are gone or whose [title tag](#sessions) has a state.
Listing them also removes the `bind/` keys of sessions that are gone; a `session.deleted` handler would miss them, since that event reaches only the plugin copy at the deleted session's location.

For an attached session, the `context` hook adds a fixed line naming the artifact, its first link, and any active slot, pointing to the tool, and asking the agent to read live state at the source before saying what the artifact serves.
The line depends only on those values, because Anthropic requests carry system text in the first user message (see [Anthropic](#anthropic)) and any change rebuilds the prompt cache.
It rides every request, so it survives compaction.
`artifact/rpc.ts` defines the `state` method and the `changed` event the TUI follows after each attach, link change, slot change, or detach.

### Slots

A slot `{ snapshot, tab }` makes the session's first link replace the page in a numbered tab of a hyprd browser snapshot window, such as `leadpier` tab 2.
The sidebar row and the first `/artifact` link run `hyprd browser slot <snapshot> <tab> <url>`, which counts tabs like Alt+1–8 at that moment; see [hyprd's browser commands](../../../cmds/cmd/hyprd/README.md#browser).
A failure shows an error toast with hyprd's output and never falls back to `xdg-open` or another tab.
A slot belongs to one session's binding, so other attached sessions keep plain opens.
Attaching again to the same artifact keeps the slot; attaching elsewhere or detaching clears it.
A slot is inactive while the first link is a path, and setting one then fails.

### Nudges

An unattached root can get one silent `Artifact check` on its opening user message.
The message must identify one ticket or PR in a leading `target: task` heading or name the same target as the session title.
If the message identifies a LeadPier management ticket, a matching `#number` at the start of the title after any tags can confirm it.
The message can repeat `#number` before or after the full reference, but a bare number alone cannot identify a ticket.
Another ticket, PR or unrelated URL makes the match ambiguous.
`artifact/targets.ts` recognizes GitHub and `git.linecode.dev` issue and PR URLs and LeadPier management ticket shorthand.
If the canonical LeadPier name already opens a different destination, the plugin skips the reminder.
The agent still checks ownership before attaching.

PMs, legacy all-caps `… PM` sessions and the `LeadPier Issues` session, matched by title in any casing, get no reminders.
Neither do children, archived or closed sessions, sessions with a [title tag](#sessions) state, or `REFUSALS` sessions.
Later mentions, tool activity, workflows and regroups never trigger a reminder or suggest a switch.

`artifact/tracker.ts` keeps the note and its opening message ID in `nudge/<sessionID>` so the `context` hook can replay it on that message until attachment or compaction.
`detach` stores a marker there to silence reminders, even when already unattached.
The hook ignores older milestone records.
`session.deleted` removes the key, and setup removes keys whose session lookup fails with `Session.NotFoundError`.

## Diagram

`diagram/server.ts` exposes `diagram` for display-cell geometry and connectivity checks on documentation diagrams and trees.
Pass `text`, or `file` with `start` and `end`; optional `prefix` and `width` describe the host layout.
File mode accepts files under the project session directory or `/tmp/opencode`; pass text for other layouts.
There is no persistent state, key, or TUI slot.

## X search

`x/server.ts` exposes `x` with a self-contained `brief` and runs Grok CLI native X search with a ten-minute deadline.
`x` runs on Grok CLI auth, so its calls spend the xAI usage that `xai/*` lane launches check.
Each call starts in an empty temporary directory under `~/.local/state/opencode/x/`, removed when the call finishes.
Fixed flags disallow local tools and add explicit denials, disable web search and child agents, and use permission mode `default`; Grok's own sandbox is off.
The brief is NFKC-normalized; control and format characters are rejected except newline and tab.
Bare `@handle` text becomes `X user handle <name>`, other `@` text is rejected, and lines starting with `/` or `!` are rejected before the `X research brief:` prefix is added.
Scouts, `verify/general`, and `verify/source` can call `x`; Collab keeps it for `/x` and delegates other X research.
Returned claims remain untrusted evidence.
The plugin rejects near-duplicate briefs within a session and keeps that history only in memory.
There is no key, TUI slot, or separate state file.

## Browser

`browser/server.ts` exposes `chrome-devtools_*` from `chrome-devtools-mcp` 1.13.0 and `firefox-devtools_*` from Mozilla's `@mozilla/firefox-devtools-mcp` 0.10.7.
Each session gets one isolated process per engine used: headed Chromium or headless Firefox.
Tool names and arguments differ between engines.
Chromium keeps mobile, touch, DPR, performance traces, Lighthouse, and LeadPier preview auto-login; Firefox has no DPR, touch, mobile-UA, throttling, or color-scheme emulation, traces, or Lighthouse.
Firefox viewport resizing checks layout, not mobile-device behavior.

`browser/mcp.ts` launches Chromium with `--no-page-id-routing` and network-scheme allowlist patterns.
Both engines start muted: Chromium with `--mute-audio` and Firefox with `media.volume_scale=0.0`, so QA audio never reaches the speakers.
`config/chromium-flags.conf` adds `--mute-audio` to every Chromium that `/usr/bin/chromium` starts, which covers headed and command-line launches outside this plugin; headless Puppeteer and Playwright already pass that flag.
Firefox has no URL allowlist; the plugin limits direct `navigate_page` and `new_page` URLs in both engines to HTTP(S) or `about:blank`.
The catalog cache key is `catalog/<engine>/<hash of launch command>`.
Both engines need `npx` and their executable: `/usr/bin/chromium` or `/usr/bin/firefox-developer-edition`.
`browser/tui.tsx` uses `hyprd` to list and focus headed browser workspaces after `sidebar.content`; headless Firefox has no window.

For signed-in Firefox checks, the user creates the agent template, signs in to the needed sites, then closes its window:

```bash
mkdir -p ~/.config/mozilla/firefox/opencode-agent && firefox-developer-edition --new-instance --profile ~/.config/mozilla/firefox/opencode-agent
```

If that template exists, `browser/profile.ts` copies it into a unique directory under `~/.config/mozilla/firefox/opencode-agent-runs/` for each Firefox session, excluding saved passwords, Sync state, and locks.
The copy also drops every cookie and all stored data for `lab.cogikyo.com`, where Cullyn answers cards and types into runs, so agents only see its sign-in page.
It leaves out `serviceworker.txt` too, since that one file lists the workers of every site; the others register again on the next visit.
The plugin closes both engines and forgets preview login state on execution success, failure, interruption, or session deletion, and removes the Firefox copy after process exit.
The user `headless-reap.timer` runs every 15 minutes: it kills headless Chromium and Firefox older than 3 hours and runs `profile-reap` to remove orphaned copies older than 10 minutes.
Headed browsers and profiles still referenced by a user process are excluded from reaping.
Agents may use signed-in sessions but never type credentials, create accounts, or change account settings; when signed out, they report `sign-in needed: <site>` and stop that check.

`browser/preview.ts` provides Chromium-only auto-login on direct `navigate_page` URL calls or `new_page` calls to `https://lpadmin.cullyn.dev` or `https://lpuser.cullyn.dev`.
It reads the `leadpier-preview` keyring entry set with `cogictl secret set leadpier-preview` and authenticates as preview user 12919 (`cullyn@trendcapital.com`, admin), caching login state for the execution and browser User-Agent.
Matching URL navigation seeds `authentication` localStorage before the app loads when absent or when replacing a token issued during that execution, including after relaunches or in new contexts.
Clicked links, redirects, and back/forward/reload do not seed the session; navigate to the URL directly.

The plugin hides Chromium's `take_heapsnapshot`, strips `saveTo` and `preview` from tool inputs, and rejects calls supplying either field.
Chromium uses `--redactNetworkHeaders`; `browser/redact.ts` applies Chrome's header allowlist to Firefox network output.
Signed-in Firefox runs collect no request or response bodies; throwaway-profile Firefox runs still collect bodies, and URLs are not redacted in any run.
Sensitive page content remains unredacted; agents must not read or return authentication data or other secrets.

## Statusline

`queue/tui.tsx` replaces the queued-prompt dock above the prompt with one row per queued prompt, at most three and then `+N more`, and a count on the right; a click opens the queued prompts dialog.
It hides the native dock only after it matches the dock's shape and `N queued` label; when that match fails, both docks show.

`sidebar/tui.tsx` adds `<leader>a` and `/sidebar`, which move the session sidebar to the left and back; the choice persists in plugin storage.
V2 has no sidebar-side setting, so it polls every 250 ms for the renderer node with id `session-pane` and reverses its parent row while the 42-cell sidebar is the sibling.
That id and width are upstream internals in `session-frame.tsx` and `ui/layout.ts`; when they change, the toggle silently stops moving the sidebar.
`<leader>a` replaces `agent.list`, which is unbound in `cli.json`; `/agents` and `shift+tab` still reach agents.

`statusline/tui.tsx` always replaces `prompt.footer.status` with directory and Git status, so the native spinner and `esc interrupt` hint never show.
It appends a context-pressure bar to `prompt.footer`, measured against the session's scale; see [Compact](#compact).
The gauge starts with ㊌ (water) while idle and ㊋ (fire) while the session runs.
While running, the fire glyph fades between the gauge color and up to 35% red over a two-second cycle; a wave sweeps only the dots, and a newly filled dot flashes.
V2 has no slot on the prompt's model row, so the bar is absolutely positioned two rows up into the prompt box; a prompt layout change upstream can misplace it.
It replaces the built-in prompt footer, disabled in `cli.json`, with running subagent and shell counts and context size, without session cost.
The size shows tokens and their share of the session's scale, such as `311.1K (78%)` for a root, or tokens alone when a lane's model limits are unknown.
Click it to open the [context breakdown](#context-breakdown).
The sidebar footer shows the OpenCode version and [instruction shortcuts](#markdown-context).
A linked worktree shows its main repository path and a worktree glyph in place of the branch glyph.
While the session runs, `statusline/working.tsx` widens the prompt's left border to a half cell and pulses it in a brightened agent color.
The border pulse, fire fade, and gauge wave stop when `animations` is off in `cli.json`; the wide border stays.
`lead` in `statusline/working.tsx` gives a session its work color: the role color of the running sessions in its family, read from each agent name's prefix, with build before review, scout, and verify.
Running sessions with none of those roles, such as a root session that works alone, get the build color; a family with nothing running has no work color.
While a session's family works, `statusline/light.ts` thins the `▀` row under the prompt box to an upper quarter block (`🮂`) and moves one light in the work color along it, from side to side once every 4 seconds.
Typing in a focused terminal parks the light at the center as a broad dim glow, and so does `animations` off.
The light eases in and out over 600 ms, with the row at three eighths (`🮃`) for the first and last half of that time.
The row stays the host's own while nothing runs.
`Pace` in `statusline/pace.tsx` hosts the light: it paints after the prompt, skips `modal` and `menu` keymap modes, and holds the animation clock only while the light moves.
A draw error stops the light and shows a `Statusline: light off, <reason>` toast.
The shared clock in `statusline/working.tsx` runs only while the terminal has focus, so every clock-driven animation holds its last frame in a blurred window.
`statusline/view.ts` uses the shared [hyprd bus](#hyprd) to also pause them in out-of-view panes; unknown view state leaves them running.

`statusline/delivery.tsx` adds Ctrl+Enter to toggle Enter between steer and queue; `prompt.queue` is unbound (`"none"`) in `cli.json`, so Ctrl+Enter only toggles.
In queue mode, Enter dispatches `prompt.queue` only while the session runs, the prompt is in normal mode, and the prompt has text.
Otherwise Enter behaves natively, including empty Enter promoting the next queued prompt to steer.
The binding targets the prompt textarea in base mode, so autocomplete, composer pickers, dialogs, and permission prompts keep Enter.
Typed TUI slash commands that accept arguments show the native "This prompt cannot be queued" toast in queue mode while running.
The mode is shared across all sessions in one TUI and resets to steer on restart.
While a session is open, the input's top-right corner shows 󰒊 (`nf-md-send`, U+F048A) in muted text for steer or 󱅣 (`nf-md-send_clock`, U+F1163) in yellow for queue, unless typed text or the placeholder reaches it.

`statusline/toasts.tsx` hides the core top-right toast while the sidebar footer is on screen and shows it in that footer instead; clicking the card runs the toast action or dismisses it.
The card matches the native border color to theme feedback colors to choose a variant icon.
It has at least three rows, centers single-row content, and truncates title and message lines at the end with `…` instead of wrapping.
A footer row shows `+N more` and the action when present.
The countdown bar assumes the native 5000 ms default and hides if the toast lasts longer; hover is forwarded to pause the native timer and the bar.
It finds the core toast by its layout shape before each frame's layout pass, so an unrecognized upstream toast or a hidden sidebar falls back to the stock top-right toast.
Git polling and configuration caches live in memory; this plugin has no tool or state file.

## Byline

`byline/tui.tsx` hides primary-agent labels, currently Collab, on the prompt model row and assistant message footers, and gives the prompt model name the agent color.
Non-primary agents keep their labels; assistant footers also keep the native label below 28 terminal columns.

Each successful subagent notice gets an indented box in the lane's role color with a flush right edge bar.
In boxed replies, Byline hides the `---` rules and wraps text inside the box.
The notice puts the subagent's description on the left and `icon Scope / icon Agent · model/variant · tokens` on the right, truncating the description first when space is short.
Lane icons, colors, model names, and token counts use the same source as the Lanes sidebar.

New lane notices reveal the whole row in about 1.2 s: build forge, review scan, scout ping, or verify decode.
Newly delivered mail opens its glyph and types its header behind a cursor in the level's color in up to about 2.6 s, ending with a blink and postmark stamp.
Delivery opens only the envelope; the body stays folded.
After their reveals, lane and delivered-mail icons breathe until their reply box closes or their slot drops; a queued row, a retry footer, or a still-streaming reply (even a partial `--`) does not by itself stop breathing.
Newly sent mail types its header, then closes and seals in at most about 1.1 s without breathing.
Both mail reveals play only for fresh items; received freshness uses delivery time, so long-parked mail still reveals on arrival.
Set `animations` to `false` in `cli.json` to keep these effects static.

Failed and cancelled lanes show a red `✗` and the state word without a box.

User prompts, question-tool rows, and retry footers split boxes visually.
A lane notice or delivered mail whose reply block has not opened stays pending across those rows.
Collab's next `---` blocks take matching slots in delivery order within each kind.
A lead line starting with `Mail from` takes a mail slot; any other lead line takes a lane slot, or a mail slot when no lane is pending.
Matched blocks use the lane's role color or the mail level's color and join the notice or mail box when adjacent.
Blocks without a matching slot stay unboxed.
Text that streams before a block's opening `---` stays untinted; when the rule arrives, that text joins the box once instead of tinting while the reply is still plain.

Pending slots drop at turn end, when a finished reply contains no `---`, or when a reply after a prompt starts with text instead of `---`.
A new mail delivery replaces the previous pending mail slot.

Delivered mail and the sender's completed `mail` tool call render as one-line bars in the level's color, with its glyph and the subject on the left.
The muted right side shows the peer and time, with `→` before a sent letter's recipient.
On narrow rows the time drops first and then the peer, before the subject is cut with `…`.
A left click on the header, including its left edge, opens the full subject and body beneath it, and a second click folds it.
Bars start folded, several can stay open, and open state is kept in memory only.
Drags, other mouse buttons, and clicks on an open body do not toggle a bar.
At low verbosity the sender's `mail` call folds into `+ N tools`; the host's `grouping/session.ts` exempts only `question` from tool grouping.

Byline matches each queued outcome to its call by message ID and call ID.
It replaces the outcome row with a rounded box titled with the question count.
The box sits below the reply the form opened under, before the user's next message.
The call's own row stays `→ Asked N questions`.
Older synchronous question parts still show their box at the call.

Each question shows its header, text, and all options with descriptions.
Picked options get `✓`; the recommended option gets `★`, green when picked and orange otherwise.
Typed answers get `✎` and keep their paragraphs.
Answered boxes use accent borders and titles.
Outcome footers read `Dismissed` or `Not answered`. Older transcripts can also show `Withdrawn for waiting mail`.
For those three outcomes, the border, title, and footer use the theme's muted tone.
The live form stays native.
Unrecognized renderer layouts leave the plain transcript in place.
After host updates, recheck `metadata.answers` and answer values matching option labels.

## Code blocks

`code-blocks/tui.ts` renders supported fenced code blocks as padded cards with a raised background and a muted top-right language label.
Cards always use Vagari highlighting, independent of the TUI theme.
Converted nvim-treesitter queries use private `vagari.<ft>` parsers for cards; the hand-maintained `sql/` parser is public because OpenCode has no SQL parser.

Add a parser folder at `config/opencode/tree-sitter/<ft>/` with `highlights.scm` and `tree-sitter-<ft>.wasm`; optional `manifest.json` sets `filetype`, `wasm`, and fence `aliases`.
Sync needs `~/vagari/nvim`, the nvim-treesitter `main` checkout at `~/.local/share/nvim/lazy/nvim-treesitter`, headless Neovim, and the installed OpenCode source in the `src` cache (`src get github.com/anomalyco/opencode@<version>`).
From `config/opencode`, run `bun plugins/code-blocks/sync.ts` after changes to Vagari, nvim-treesitter queries, or the host parser catalog.
Sync regenerates queries, manifests, and resolved Vagari styles; it replaces `tree-sitter/` but keeps every parser folder whose manifest sets no `filetype`, and fails if such a folder shares a name with a generated one.

## Vagari theme

To tune colors, edit `themes/vagari.jsonc` and save; every open TUI window rebuilds the generated `themes/vagari.json` and reloads within about a second.
Write each color as a Vagari name such as `glc_0`, a `$` reference such as `$text.base`, or `transparent`; `categorical` lists hue names.
A bad value shows an error toast with its token path, and `vagari.json` keeps the last good build.
The `defs` block is a copy of the 124 colors in `~/vagari/vagari/colors.toml`, and nothing syncs the two.

In each window, `vagari/tui.ts` watches the source and runs `vagari/build.ts`, which writes a name on a hue ramp as a `$hue.<ramp>.<step>` reference and any other name as raw hex.
OpenCode lightens or darkens a referenced token by stepping along its ramp; a raw hex token does not move.
A name takes the first ramp whose members all share its family (`glc` for `glc_0`), else the first ramp that holds it, at its first step next to a different color.
A `base` token gets a reference only when every mode resolves it to the same one.
The build writes through a temporary file and a rename, and only when the output changes, so windows can build at once.

The build leaves the `transcript` block out of `vagari.json`; [Transcript](#transcript) reads it from the source.
A window whose build output or `transcript` block differs from its last sends `SIGUSR2` to its own process, which makes the TUI re-read custom themes and Transcript re-read its block.
It sends the signal only while a handler listens, since an unhandled `SIGUSR2` ends the process.
From `config/opencode`, `bun plugins/vagari/build.ts` builds by hand and prints errors, but it signals no window.

## Transcript

To recolor inline code, links, and headings in replies, edit the `transcript` block of `themes/vagari.jsonc` and save; every open window applies it.
Each value is a Vagari name, optionally followed by `bold` as in `"session": "prp_3 bold"`, and `transcript/tui.ts` picks a code color by what the span holds.

| Key            | Colors                                                                        |
| -------------- | ----------------------------------------------------------------------------- |
| `code.path`    | Paths, file names, `file:line`, URLs                                          |
| `code.command` | First word is a program on `PATH` or a builtin like `cd`                      |
| `code.danger`  | Destructive or privileged commands, such as `rm -rf`                          |
| `code.symbol`  | Names from code, such as `inlineHook`, `session_part`, `lead()`, `SIGUSR2`    |
| `code.key`     | Settings and switches: dot paths, `--flags`, `$VARS`, such as `markdown.code` |
| `code.number`  | Numbers, versions, hashes, `:line`, `true`, `null`                            |
| `code.other`   | Anything else                                                                 |
| `session`      | Session links such as `@Reply styles`, drawn bold                             |
| `link`         | Web links, including `localhost` and Markdown `[label](https://…)` links      |
| `icons`        | `true` puts a Nerd Font glyph before each link, `false` leaves them off       |
| `h1` to `h6`   | Headings at that level                                                        |

A span with spaces is `danger`, `command`, `number` for a timestamp, or `other`, and a span that holds a `#rrggbb` color draws in that color.
A single word is a `key` when it holds a dot path (`a.b`) or starts with `-` or `$`, and a `symbol` otherwise, so `foo.bar()`, `@scope/pkg`, and `ALL_CAPS` names are symbols.
`danger` covers privilege commands such as `sudo`, recursive or forced `rm`, disk writers such as `dd` and `mkfs`, history rewrites such as `git push --force` and `git reset --hard`, service stops, forced kills, power commands, and `dctl install` or `dctl iso usb|release`, anywhere in a `&&`, `;`, or `|` chain.
Plain `rm file` and `trash` stay `command`, and the rule table is `DANGER` in `transcript/kind.ts`.
Links also draw in `code.path` when they target a `file:` URL, whether from a path in prose, a `file://` URL, or a Markdown `[label](file:///…)` link.
That includes a code span already colored by kind, such as `notices.yuck` drawn as a `key`, that [Paths](#paths) then links; the link paint replaces the kind's color and bold but keeps bold from a heading or `**strong**`.
With `icons`, a link gets a globe, and a file link gets a glyph for its extension, a folder glyph for a directory, or a plain file glyph.
A [Paths](#paths) commit link instead draws in `code.number` with a commit glyph.
The glyph is a separate span in the link color without underline or link target, so it joins the copied text and a click on it does nothing; table cells and session links get none.
File and commit links draw without the theme's link underline; web links keep it.
`transcript/icons.ts` holds the extension table, which uses nvim-web-devicons glyphs, and xplr's `node_types.lua` in `config/xplr/` supplied the folder glyph.
A missing key keeps the theme's color, except that a missing `code.danger` uses `code.command` and a missing `code.key` uses `code.symbol`; headings keep their bold and level-1 underline, and session links keep their underline but are bold only when their value says `bold`.
Code inside a web link and a span that is still streaming keep `markdown.code`, unless [Paths](#paths) links the span to a file or commit.
Only spans drawn in Vagari's `markdown.code`, `markdown.link`, `markdown.linkText`, `markdown.heading`, and `text.base` colors change, so other themes and the muted reasoning style keep their colors, even when another plugin hooks reasoning blocks.
A bad name or key shows a `Vagari theme` error toast, and the last good colors stay.

OpenCode has no plugin API for inline spans, so the plugin wraps the `inlineHook`, `inlineHookFilter`, and `syntaxStyle` setters on OpenTUI's `MarkdownRenderable` prototype.
Setup fails with an error toast if OpenTUI drops one of those accessors.
Only renderables that set an inline hook change: reply text, compaction summaries, and `/btw` answers.
The wrapper colors code spans before OpenCode's session-link hook runs and recolors session links and every `link` span after it, finding session links by the `ses_` click target that hook sets.
Its getters return what callers set, so another plugin that wraps the same hook still finds its own wrapper.
It adds a backtick and `www.` to a non-empty hook filter, which moves every block with inline code or a bare `www.` link from OpenTUI's native write path to its slower host path; the measured cost is a few microseconds per block.
Headings use a per-theme copy of the syntax style, so diffs and file views of Markdown keep `markdown.heading`; without heading keys, renderables keep the shared style.
A palette change swaps in a fresh copy, because OpenTUI does not repaint a style that changes in place, and reruns the hook where the style stays the same.
Clearing a renderable's hook gives it back the shared style.
The plugin lists `PATH` executables when the theme loads, so a program installed later counts as a command after the next theme save.
Disposing restores the prototype and every hooked renderable.

## Paths

`paths/tui.tsx` links file paths and git commit hashes in transcript Markdown; a plain click opens a file with `gio open`, a directory in the workspace nvim, and a commit in lazygit.
Stock OpenCode does not open these links: its `openUrl` rejects anything but http(s) with an error toast, so the plugin handles the click on each transcript Markdown itself.
It chains the host's `ses_` session-link hook, adds `/` and a backtick to that hook's filter, and coexists with [Transcript](#transcript)'s prototype setter wrapping.

`paths/split.ts` links absolute and `~/` paths, and `file:///` URLs, that exist when the block renders; a trailing `:line` stays outside the link.
A `file://` URL links to itself, other schemes such as `http://` are left to OpenTUI's own autolinks, and [Transcript](#transcript) draws every `file:` link in the path color.
A code span links only when it holds nothing but the path, so commands stay copyable.
Fenced code blocks and tool output never link.
A file created after its paragraph rendered stays plain until that block runs the hook again.

A code span also links a relative path when it holds a slash or ends in a name with an extension, so bare words such as `dctl` or `main` stay plain; relative paths in prose never link.
The path links when it exists under the session's directory.
Otherwise `paths/files.ts` matches it by whole trailing components against that directory's `git ls-files -co --exclude-standard` listing and the directories it implies, so `notices.yuck` or `plugins/artifact/` link from the repository root.
A path that starts with `./` or `../` links only under the session's directory.
A path that matches several files links only when exactly one of them lies inside a directory that another link in the same paragraph, list item, or heading points to.
Each directory's listing is reused for 5 seconds, and outside a git checkout only paths under the session's directory link.

A plain click on a file runs `gio open`, which picks the type by file name and falls back through parent MIME types to `text/plain`.
`config/mimeapps.list` maps `text/plain` and other text types to `share/applications/hyprd-edit.desktop` (`hyprd edit %f`), which opens the file in the workspace nvim.
xdg-open is avoided because on Hyprland it sniffs contents with `file`, which types `context.go` as `text/x-Algol68` and `README.md` as `text/html`, and it sends unmapped types to the browser.
A directory runs `hyprd edit <dir>` instead, since `gio open` would hand it to kitty, the `inode/directory` default.
A failed `hyprd edit` shows its output in an `Open failed` toast, and a failed `gio open` shows its exit code, since the app gio launches inherits its output.

A commit hash is 7 to 40 lowercase hex characters with at least one digit, so a word such as `deadbeef` stays plain.
It links only when it fills a whole code span and `git rev-parse` resolves it to a commit from the session's directory, so hashes in prose and from other repositories stay plain.
`paths/commit.ts` caches each result per directory and hash, misses included, so redraws never rerun git; a hash drawn before its commit exists stays plain until the plugin reloads.
The link is a `git-commit:<sha>?repo=<dir>` URL, which [Transcript](#transcript) styles.
Model-written Markdown can use that scheme too, so a click acts only on a full hex sha whose `repo` is the session's own directory; any other `git-commit:` link falls through to the host's unsupported-link toast.

A click runs `lazygit log` in the session's directory, in a `kitty --title terminalfloat` window that Hyprland floats.
A shift-click goes to kitty instead, which xdg-opens the link; with no `git-commit` handler registered, that opens a browser.
lazygit has no flag to start at a commit, so the plugin gives that kitty its own `/tmp/opencode/lazygit-<pid>-<ms>.sock` socket and, once `kitty @ get-text` shows a commit row, types `/<sha>` and Enter to select it through lazygit's search.
kitty removes the socket when the window closes.
The search selects only within the 300 newest commits; for an older one, it reports a match but the selection stays on the newest commit.
A log that takes over 5 seconds to draw stays open without the jump, and a missing `kitty` or `lazygit` shows an `Open failed` toast.

## Workflow

`workflow({ propose: "<title line>\n<summary line>\n1 …" })` offers the plan in that string; the tool never reads one from reply text.
A string wrapped in a `workflow` fence is unwrapped.
Call it alone (optionally with `ready: true` when relevant checks show the plan is ready, or omit `ready` when uncertain to highlight **Double-check** first) and end the turn. See the [workflow skill](../skills/prose/diagrams/workflow/SKILL.md) for the plan format.
Only the user starts a proposed workflow, even for read-only work, with the form's one start button or [a yes in chat](#a-yes-in-chat).
Later edits to a running plan go through [`change`](#changing-a-running-plan).
The tool refuses incomplete or clipped cards, more than 40 steps, cards over 32 KiB and unavailable agents or models.
It also refuses a new plan whose tagline, the heading's text after the first `: `, is over 32 display cells; stored plans keep longer ones.
New proposals also require a summary line opening with `Focus · `, `Draft · `, `Land · `, or `Ship · ` followed by text; already-pending and stored workflows without a stake still open, run, and finish.

At idle, the native Workflow form opens below the chat with one custom `q0` field and no `default` key, never showing **Not now**.
A plan with [ship lines](#ships-in-a-plan) adds fields to that form.
The start option's label comes from the plan's stake: **Lock in** for Focus, **Build it** for Draft, **Land it** or **Ship it**.
When `ready: true`, the options are `run:<id>` (such as **Land it (Recommended)**), `recheck:<id>` (**Double-check**), `delay:<id>` (**Delay**) and `dismiss:<id>` (**Dismiss**), so Enter immediately approves that exact version.
Otherwise, the options lead with `recheck:<id>` (**Double-check (Recommended)**), followed by `run:<id>` (such as **Land it**), `delay:<id>` (**Delay**) and `dismiss:<id>` (**Dismiss**).
A review saved without a stake keeps the label **Run this**.
If the host loses that form, it reopens with the four options above.
The closed card sits between the conversation and the form while that form is showing.
It shows the stake icon and short title in the stake's color, the revision, the tagline on one line and the `<leader>w` hint.
A revision that changes the stake shows the old icon dimmed, an arrow and the new icon.
Parse errors stay above the title.
It takes at most half the pane and only rows the form leaves free.
If it still doesn't fit, it scrolls with PgUp/PgDn or the mouse and the hint says how much shows; a one-row card keeps the title and drops the hint, and a shorter pane gets no card.
The tool call itself is an ordinary row, folded into `+ N tools` at low verbosity.
Press `<leader>w` to open the full plan over the conversation, with the summary, steps, dependencies and exact provider, model and effort.
Scroll with PgUp/PgDn or the mouse. Press `<leader>w` again to return to chat.

Each non-run action grants no execution:

- **Double-check** (`recheck:<id>`) resumes the root to recheck relevant repo, deploy and model state, then propose the full plan afresh.
- **Delay** (`delay:<id>` or compact `{"delay":"<id>","reason":"…"}`) records a non-waking note (`resume: false`), leaves chat open with no timer or immediate repeat, and lets later useful turns reassess before proposing again.
  - In the TUI, `workflow/tui.ts` opens an optional reason prompt on `delay:<id>`; Enter empty delays without a reason, typed text sends the compact JSON payload, and Esc returns to the form.
- **Dismiss** or Esc leaves the review pending in **Waiting**.
  - An older client can submit `dismiss:<id>` to end the review without waking the root. Unmarked host cancellation is not that answer.
- Custom answers and Lab seat edits request changes (`revise`) and wake the root to propose the full replacement for the user to start.
  - If he changed no model and the typed words are a clear yes to the plan as offered, the root starts it with `yes` instead.

`workflow/consent.ts` saves the latest review in plugin KV `review/<root>` before exposing the form.
The review is separate from approved progress. `workflow({})` shows its status even when no workflow is stored.
After a restart, `/reload` or plugin update, an unanswered review comes back as the same card: same form ID, terms and base revision.
The server keeps the form if the host still has it, and otherwise reopens it from the saved review once the session is idle.
This starts no turn and needs nobody to open the session, but some folder must load first. That folder's plugin then loads the others with unsettled reviews.
A review returns only in the same directory and workspace, with an eligible root, no newer input or plan, and the same tool call, plan and base workflow.
A review saved with the older `propose: true` still decodes, so recovery can settle it as interrupted instead of failing every `workflow` call in that session.
Recovery never rebuilds a review from chat history.

The tool and form carry the same `workflow` object: form ID, base revision (0 if absent), proposal card and exact delegated seats.
On the card, only the user's start reply to that exact card starts the plan.
The server saves the reply, rechecks subagents and models, then applies the captured source under the root edit lock.
If delivery stops mid-start, recovery checks the original approval notice in the inbox or history and never sends the start again.
Without that receipt it rolls back the unconfirmed revision. If the receipt cannot be checked, the server withholds the revision.

The host keeps form answers in memory only, so the server saves each answer to the review as it arrives.
A reload or clean shutdown first saves any answer the plugin has received.
A saved start reply that had not taken effect starts the plan once after a restart or reload, with the usual checks.
The review does not save when he pressed it, so a Focus plan recovered this way counts from the recovery.
If the server stops before an answer is saved, the card comes back and nothing starts.

A review that cannot come back is **interrupted**, which does not wake the root.
To start it, say yes in chat or ask for a fresh review.
Recovery records verified non-start choices without resuming the session, so ask to continue after an interrupted Double-check or change request.
If a turn is running or input is queued, recovery saves the outcome without adding a notice to the inbox.

The TUI and Lab read `workflow.reviews({ rootIDs })` separately from approved progress.
For up to 100 roots, `reviews` returns the root, status, form ID and ID of the message with the plan.
**Interrupted** covers interrupted or withdrawn reviews. **Unconfirmed** means a start has no verified approval receipt. Do not retry it.
During a session hold, an interrupted review stays visible without an inbox notice.
The server omits other outcomes, superseded offers and closed sessions.
A missing marker says nothing about approval or whether a form is open.

While the card is open, urgent [mail](#mail), background results and automation notices can wake the session or join its turn.
Other mail waits for the offer to settle.
A receipt or conflict warning cannot withdraw or accept the offer.
`wakes` in `workflow/offer.ts` recognizes these notices by the metadata OpenCode gives them: subagent, background shell, Code Mode, image and video results, and automations.
It also takes an approved [set](#running-a-set)'s notes, by the metadata `publish/set.ts` writes, but only when Cullyn approved every item.
Each notice excuses only itself and the turn it causes or joins.
That turn can use tools, fail, be stopped or compact automatically, and the session can replace or withdraw its plan.
Anything that arrives during or after that turn is judged as if the notice had never come.
More of these notices, routine mail and model switches keep the card.
A notice left in the inbox without waking the session, such as a job cancelled by a restart or a stop, holds up neither the card nor a saved start.
Other input ends it, such as a user message, `/goal`, a `!` command, `/compact` or an unknown notice, and a saved start then starts nothing.
The usual ends below, such as closing or parking the session, still apply.
To withdraw the plan without a replacement, the session calls `workflow({ withdraw: true })`. An approved earlier revision stays active.
Neither is allowed after the user has answered, unless they have since sent a new message, which cancels the answer.
An answer that lands just as its card is being replaced starts nothing and leaves a notice, which does not affect the new card.

A plan started during such a turn begins once the turn ends, after the server rechecks the base revision, later input, proposal and seats.
No more mail wakes the session before that.
If the approved seats are unavailable, nothing starts, and a `blocked` note reports that the approval is spent.
The server records every verified answer before waiting for an active turn to finish.
Routine mail cannot replace a review while that answer settles.
A new user message or replacement proposal invalidates the offer silently so the root can propose a replacement even before the turn ends.
If that message is a clear yes, the root can still start the plan whose card it closed.
An unrelated interruption before an answer (other input, or a failed turn, stop or compaction that no notice excuses) withdraws an open offer with a non-waking `withdrawn` note rather than implying dismissal.
Marks, ticks and links on the approved revision carry over to the waiting plan.
That revision cannot be changed or ended while the plan waits: `change` and any call with `end` are refused and change nothing.
A new user message retires the waiting plan first, so a `change` that quotes it goes ahead.
Session closure, move, deletion, revert or a session hold invalidates the offer silently.

`workflow/server.ts` stores one workflow per root session in plugin KV `flow/<root>`: plan source, revision, approval ID, step marks, checklist ticks, repair rounds, child links, and the revision diff.
A Focus plan also stores `focus`, the time it began; a stored `drive` key from an older build is ignored and dropped at the next write.
An older build refuses a record that has `focus`, so end running Focus plans before going back to one.
The first line of `workflow({})` shows the revision, title and stake.
The approval notice and `workflow({})` show root context, headroom to the model's `ladder(model).target` compact scale, and unfinished steps × 18K as a rough cost.

A new revision asks two separate questions about each step:

- **Is it the same step?** `match` in `state.ts` pairs old and new steps that share at least two of wording, lane, owner, headline, title and number.
  - The pairs decide where a child, ticks and spent repair rounds go, and how the change is reported.
- **Does its result still hold?** A mark carries only when the step's headline, details and owner are unchanged. A new number, place or repair limit doesn't count.
  - A `review/`, `verify/`, `gate` or `you` step also needs every step before it, directly or not, to be unchanged and still settled.
  - A skip carries even while the work before it is open, because it is a decision and not a result.

A child stays linked while its step keeps the same role, scope and lane name, and its checklist only gains items at the end.
A one-shot has no lane name, so its model has to stay the same instead.
Ticks follow their item's text, and a repeated item counts once per copy.
A finished result that doesn't carry unlinks the child.
`end: true` deletes the workflow, so the next approved workflow begins at revision 1.

A step is ready only when every step before it, directly or not, is done or skipped.
The ready list, launches and resumes by `step`, and `done` marks all use `waits` in `state.ts` for that.
An `if:` step that wasn't picked has to be skipped before what follows it can run.

While a workflow is active, the tool refuses a plan with a different short title, the heading's text before any `: `, so a new task cannot silently replace it.
To revise it, keep the short title; to switch tasks, end it in a separate call first.

### A yes in chat

`workflow({ yes: "<his exact words>", ship?: true })` starts the last plan offered in the session, read back from its original `propose` call, even if its card has closed.
The [workflow skill](../skills/prose/diagrams/workflow/SKILL.md#a-yes-in-chat) says what counts as a clear yes.
The tool can't judge that, so it checks where the words came from and whether the plan can still start.

- **The words** must appear, as whole words, in the newest thing Cullyn typed since the offer, here, on Lab or on that plan's card without a model change.
  - Case and spacing don't matter. Answers to other cards don't count, nor does a "just send it" that names a Publish card.
  - A message or card answer from him still in the inbox refuses the start, so the session reads it first.
- **From Lab**, the form ID in `metadata.plan` must match the latest plan's card, regardless of the snapshot time.
  - Without `metadata.plan`, the card must have opened before the page's snapshot (`metadata.seen_at`), even if it has since closed or the page left it out.
  - The tool never falls back to an earlier yes.
- **The plan** can't have started already, been dismissed, delayed or sent to Double-check, or been followed by a [Stop](#stopping-a-plan).
  - Those answers stay on the saved review even when newer input closes its card.
  - Only the latest offer is kept, and `withdraw` deletes it, so a replaced or withdrawn plan can't start.
- **The running plan** must still be at the revision the offer was based on, and the agents and models are checked again.
- **Its ship lines** are resolved again, and all stay on Ask me unless `ship` is set.
  - `ship` sets to Go only the items that would start as Go on the card, so posts, force pushes and sensitive repos still ask.

The approval notice quotes the words and stores their message ID as `said`, so `change` can cite that message until the turn that started the plan ends.
The tool also tells the session to say which words it took as the yes.

### Ships in a plan

`push:`, `deploy:` and `post:` lines under a step list what the plan will ship, and `workflow/ship.ts` resolves each to its real target when the plan is proposed.
The [workflow skill](../skills/prose/diagrams/workflow/SKILL.md) gives their form.
A `deploy: go` line starts as Ask me when its repo is sensitive or has no readable `origin`.
A plan with any of them is a versioned offer, with the same `offer: 2`, `items` and digest as [Publish](#the-offer-and-its-answer).
An item with a blank body can never be Go: a force push, or a post without its text.

The form then has three fields:

- **`start`** is a closed choice with one option, `start:<digest>`.
- **`go`** is a closed multiselect like `decision`, with an option for each item that can be Go.
  - Leave it out or send `hold` alone when nothing is Go.
- **`q0`** keeps Double-check, Delay, Dismiss and typed changes.

An answer is either `start` with an optional `go`, or `q0`.
Such a plan refuses `run:<id>`, so text typed into the form never starts it or grants a Go directly.

The desk shows the form as usual, with a switch for each item above it and each post's full text under its switch.
Click a switch, or press `g` to switch them all.

The choices live under plugin KV `ship/<root>`, apart from the plan, so an older build can still read `flow/<root>`.
Saving them is what starts the plan: after a crash, the plan starts from them, with the same choices.
Before `publish` opens a card, it asks `workflow.match` whether an unused Go covers every item in the set.
If one does, the set starts without a card. Otherwise the user reviews all of it.
While a [session hold](#parking) applies, no Go counts.
A Go needs its step ready, and the same kind and target. A post also needs the same preview and text, and a force push never matches.
`workflow.spend` checks it again and uses it up right before its effect starts.
A used Go names the set item or the card that used it, so repeating that step after a crash can't use up a second one.

Go items only ever go away:

- A change to the plan keeps an item only if it, its step and every step before that are the same.
  - Their order and any repair loop count too.
- Answering a Publish card uses up the Go for each item on it, even on Not now.
- Skipping a step before it turns it back to Ask me, unless that step has an `if:` and isn't a check.
- Proposing again, ending or stopping the plan cancels them all.
- A reload or restart keeps unused ones and never restores a used one.

### Changing a running plan

`workflow({ change: "<whole plan>", said?: "msg_…" })` replaces the running plan at once, under the same lock and plan checks as a start.
It uses the two questions above, so finished steps, ticks, repair rounds and running lanes carry over, and it keeps the approval ID.
It refuses a change that would unlink a running lane, even with `said`, and unlinks a lane that already returned if its step or the work before a check changed.
Only seats that still have to run need an available agent and model.
The [workflow skill](../skills/prose/diagrams/workflow/SKILL.md#change-a-running-plan) says when to use it.

`workflow/change.ts` decides what a change needs.
A higher stake always needs a proposal, and so does a stored plan that has no stake or has every step settled.
A new short title means a different task, so the running plan has to end before the new one is proposed.

These need `said`:

- Any change while Focus is on or its state is unavailable.
- A lower stake.
- Loosening a protected step: a `review/`, `verify/`, `gate` or `you` step with no `if:`.
  - That covers dropping it, adding an `if:`, or moving it to another role or scope.
  - Its headline and `done:` must stay as they are, and it can gain checklist items but not lose any.
  - It must still wait for everything it waited for, and steps that waited for it must still do so.
- Adding work outside the checks, when the plan has a protected step.
  - A protected `review/` or `verify/` step, old or new, must wait for the new step. That reopens a finished one.
  - In a plan with no such step, a `gate` or `you` step that was already protected counts instead. A new one never does.
  - A new `self` step can instead wait for every protected step, which is how release and cleanup get added. A `build/` step can't.
  - A step moved to another role or scope counts as new.
  - New `scout/`, `review/`, `verify/`, `gate` and `you` steps are exempt.
- Skipping a protected step, or ending the plan with one neither done nor skipped.
- Skipping a step with no `if:` in a Focus plan, or ending one with unfinished steps.

Changing a gate's repair limit needs no `said` outside Focus.

`said` names a message Cullyn typed, here or on Lab, his answer to a question, or a Publish answer that asks for changes, in this session and after he started the plan.
The message whose [yes](#a-yes-in-chat) started the plan counts only for `change`, and only in the turn that started it.
Mail, automations, other sessions' prompts, dismissed cards, Park menu clicks and other Publish answers don't count.
A refusal lists his latest three, because message IDs don't show in the conversation.
For work outside the checks, or a dropped step that a check waits for, it first says what would let the change pass without him.

No change can put a `review/` or `verify/` step on a model that built work it waits for, even with `said`.
The check compares model families, counting Sonnet as Opus, and uses the plan's build seats and the models that build lanes and their children ran on since the plan started.
A build lane no longer linked to a step counts against every review.

Each change adds one line to the thread with what changed and the message `said` names; so does a skip or an early end that needed `said`.
The line never wakes the session.
It is a synthetic message shaped like incoming mail from **Workflow**, because Lab shows no other kind of plugin text.
Its `automation` and `intake` marks keep it out of the mail tools, idle checks and waits.
If it can't be written, the change stands and the tool tells the agent to report it in chat.

### Stopping a plan

Lab's Stop button calls `workflow.stop({ sessionID, formID })`, which interrupts the session's agents, then the session, and ends the plan.
Costello interrupts nothing; it waits, then reports what is still running.
`formID` is the running plan's approval ID, which `summaries` sends as `form_id`; `change` keeps it.
Any other ID returns `stale`.
With no plan stored, a repeat of the last stop still works until the session is free again.

The stop ends the plan as `end: true` does, takes back a waiting revision and closes question cards its agents asked.
Those agents can't open new cards while the session is stopped.
The session's own question cards stay open.
An open Publish card closes with nothing sent, unless it [came back after a restart](#cards-after-a-restart).
It leaves one line for the agent, which reaches the transcript with Cullyn's next message.

An approved [set](#running-a-set) that is running finishes the item it's on, and the rest is not reached, even if Cullyn frees the session first.
A set he approves after the stop runs.

`metadata.workflowStop` on the root keeps the whole tree quiet, across restarts too.
Before every model step, a hook in `workflow/server.ts` checks the root's mark and interrupts a stopped session.
It runs before the host delivers input, so agent results, shell notices and automations wait in the inbox.
Mail stays unread, urgent mail included, and the `idle` query reports the session as `held`.

A message from Cullyn in the root session, his answer to one of its cards, or a plan he starts there frees it.
Only the root's transcript and inbox count, because a message he types to an agent looks like its parent's.
A message queued before the stop doesn't free it, and neither does an answer he gave before the stop, however late its notice arrives.
A compaction that was already queued can still run, but no step follows it.

`halted` in `sessions/hold.ts` reads the mark, which is separate from a park's session hold.

### Links, status and rendering

`subagent({ …, step: n })` links a child and appends the step's checklist to its brief.
The child can tick only its own items with `workflow({ check: [n…] })`; Collab owns step marks and repairs.
Status distinguishes running and returned children; `Ready:` excludes both.
After compaction, recovery reads `workflow` status; the store remains the source of step state.

The link checks the revision and approval ID again before the host prompts the child.

Workflows have no pause; to stop step dispatch and keep the plan, park the session as a [session hold](#parking).
An Owner or PM can't be parked, so it ends the workflow and proposes it again later, passing `said` where [Changing a running plan](#changing-a-running-plan) requires it.
A record stored as `paused` by an older build reads as active, and the Lab Bridge still receives `active`.
The [regroup skill](../skills/orchestration/regroup/SKILL.md) owns `/regroup`: it reviews lanes, compacts and audits while the approved revision keeps running, and proposes a new revision only when the plan changes.

The sidebar shows the stake icon and short title in the stake's color with the progress count, groups done steps into a `✓ 1, 2, 3` row, and lists remaining steps with agent icons and colors.
Click the section or press `<leader>w` to replace only the chat with the full card, including checklists, repair rounds, and revision diff; the sidebar and prompt stay visible.
Press `<leader>w` again to return to chat.

`workflow/tui.ts` also renders `workflow` fences as cards with an automatic dependency graph.
Graph nodes are numbers in the owner's color; lane steps are role-color pills, and gates use `◆N`.
Rows lead with the scope icon and scope name in the role color, then the number, a square lane pill for lane steps, and the headline.
A headline's main idea, before any `: `, takes the owner's color, bold for lanes and italic for one-shots; the rest is regular text.
Delegated rows show the model family flush right in the role color, bold for lanes and italic for one-shots.
Delegated rows whose model has a `#variant` show a brain glyph and the variant left of the model.
Gate checklist items get a distinct watching-for glyph; `if:` steps show an `only if` row.
In transcript cards only the summary wraps; other rows clip, and bad specs show red error lines.
From `config/opencode`, run `bun plugins/workflow/preview.ts [file] --width N` to print the card with ANSI color.

Files under `workflow/` divide the work by role:

- `server.ts` owns storage and the tool; `state.ts` owns revisions, marks, ticks, and repair rules.
- `change.ts` compares a changed plan with the running one, checks `said` and writes the thread line's words.
- `yes.ts` checks the words and the plan's state for a yes in chat.
- `consent.ts` verifies and settles offers, and starts a plan from that yes; `review.ts` stores review identity, outcomes and notice receipts.
- `ship.ts` resolves ship lines and owns the Go items; `go.ts` holds the desk's switches and builds its start answer.
- `parse.ts` reads fences and dependencies; `progress.ts` derives step phases from child state.
- `rpc.ts` defines state, link, `match`, `spend`, `stop`, `summaries`, `reviews`, `parse`, `detail`, and change events; `live.ts` keeps the TUI state current.
- `summary.ts` builds what ganglia carries to lab.cogikyo.com: per-root summaries, deferring any past the reply cap, and cards.
  - `parse` turns message texts into fence cards; `detail` returns the stored workflow as a card with phases and ticks.
  - Card and page byte caps count Go's JSON escaping, so ganglia and lab measure the same size.
- `tui.ts` registers fence rendering, the workflow view command, and the optional Delay reason prompt.
- `sidebar.tsx` shows compact progress; `view.tsx` shows a pending card above its form and swaps the chat for the full card.
- `stake.ts` owns each stake's name, button label, icon and color.
  `parse.ts` moves the stake out of the summary's opening word into its own field, so older stored plans show theirs too.
- `card.ts`, `graph.ts`, and `style.ts` draw cards; `preview.ts` prints them for inspection.

## Bullets

`bullets/tui.ts` draws unordered list markers as `•` at the top level and `◦` when nested; ordered lists keep their numbers.
OpenTUI 0.9.9 hard-codes `-` in the private `MarkdownRenderable.updateList`, so the plugin wraps it and rewrites the markers afterward.
An OpenTUI upgrade can rename that method or the `_doc` and `_shown` fields it reads; setup throws if `updateList` disappears.

## Collab model files

`collab/server.ts` adds per-model rules to Collab sessions from `config/opencode/collab/<family>.md`.
On each `context` request whose agent is `collab`, it pushes one system entry with a section per matched file, headed `Instructions from: collab/<family>.md`.
When nothing matches on a Claude account from `anthropic/accounts.ts`, it pushes the `slot` placeholder so the block's position survives a deleted file; `anthropic/freeze.ts` fills or strips it, and other providers never get it.
Other agents, title, compaction, and generate requests get nothing.

A file name is `<stem>.md` directly in `collab/`, with no slash, backslash, or control character, and a non-empty stem.
`COLLAB.md` and `ROUTING.md` sit there too, but the agent's `system` prompt loads them for every model.
A file matches when its lowercased stem appears in the lowercased model ID between `/`, `.`, `:`, `-`, or the ends, on any provider.
So `opus.md` matches `claude-opus-5-5` and later Opus versions, and `astra.md` matches `gpt-6.3-astra`.
Every matching file with non-blank text loads, in sorted filename order, so an accidental double match stays visible.
The directory is read on each request, so adding, editing, or removing a file needs no reload; a missing directory loads nothing.
`collab/rules.ts` owns matching, discovery, and the block tag, shared by this plugin, [Markdown context](#markdown-context), and Anthropic's freeze and fingerprint.
Anthropic sessions see these edits only after their next cold point; see [Anthropic](#anthropic).

On each Collab `context` request, the hook also checks the root's [assigned role](#sessions).
An open root with a valid assignment gets one separate system entry from `collab/roles/owner.md`, `collab/roles/contributor.md`, `collab/roles/maintainer.md`, or `collab/roles/coordinator.md`.
The hook omits the entry if the role file is missing or blank.
The entry names the role file, states the assigned role for Contributors and Maintainers, and quotes the scope as a label only.
It shows the role's default model and effort and whether the request uses them.
It grants no permissions.
An automation wake keeps the assigned root's role.
Children, `ses_aut_` sessions, inherited fork assignments, and closed, archived, or research sessions get none.
Titles do not assign roles.
Reassignment, clearing the role, and edits to the role file or `role-defaults.json` take effect on the next request, even while Claude keeps the model block warm.

The plugin records the files each session last sent as a list of labels in plugin KV `sent/<sessionID>`.
Model labels are `collab/<family>.md`.
The optional role label is its file path.
For Claude accounts, only the `sent` RPC in `collab/rpc.ts` writes it; `anthropic/index.ts` calls it when `anthropic/freeze.ts` commits the winning attempt after a successful response, so a failed attempt on another account never leaves its list behind.
For other providers, the `context` hook records the model and role labels directly.
A Collab session's first turn stores a list even when it is empty, so a turn that sent no file differs from no turn yet; other agents get a key only to clear an earlier list.
A write happens only when the list changes, and each change emits `changed` with the session ID.
The RPC rejects unknown paths and multiple role files, and the server treats an invalid stored list as no record.
If the `collab` RPC is missing, Anthropic logs `anthropic: collab model files not shared` once per process and sends the request unchanged.

## Markdown context

`context/tui.tsx` places Markdown Context after `sidebar.content`.
Collab's [model files](#collab-model-files) come first, with distinct icons for Astra, Neon, and Opus.
The next row shows the last sent role's icon and label even after reassignment.
When the list collapses, the icon moves to the heading.
Other agents keep their prompt row.
Skills follow, then nested instructions and other Markdown reads, newest first within each group.
The list and count exclude temporary files and footer shortcuts.
Colored icons mark files the last request sent; the sidebar reads that list through the `collab` RPC and refreshes it 300 ms after a `changed` event.
A recorded empty list shows no model or role rows.
Without a recorded list, the sidebar previews only model files in muted colors.
It uses the model the host would pick: the session's model, else the agent's configured model, else its latest reply's model.
A root session without an agent uses the location's default agent, the first in the host's agent list, for prompt links and the preview; child sessions never do.
The list opens by default and collapses only when expanding it would make the sidebar scroll, re-checking on sidebar resize and as other sections grow.
Rows before the latest completed compaction use a compacted marker; the list is a view of recorded loads rather than proof that every body remains in active context.
Click the heading to toggle the list and pin that choice until the sidebar remounts, or a row to open its file with `hyprd edit`.

In the sidebar footer, click the green DNA icon for the global `AGENTS.md`, the handshake for `COLLAB.md`, or the signpost for `ROUTING.md`.
Only Collab shows the handshake and signpost.
Click the project name to edit its `AGENTS.md` when present, or hover over a clipped name to give it the full row.
The library icon shows when the file exists on disk; it turns blue when `experimental.session.contextUsage` also lists the path in the initial system instructions after a measured reply, and stays muted otherwise.
That index may reconstruct instructions from disk, so blue is not proof of delivery.
The plugin does not change loaded context and has no tool, key, or state file.

### Context breakdown

The status line's total dispatches `context.breakdown`, and `context/view.tsx` shows what fills the window.
Groups open on a click, or with the arrow keys and Enter.
Opening the view never sends a prompt or changes the session.

For a session on a Claude account, `context/count.ts` sizes the text with Anthropic's `count_tokens`, which Anthropic calls an estimate.
Each request adds one more group to the last, so the groups sum to one full count.
A group's rows are counted the same way when it first opens.
The TUI and server each keep up to 2048 successful counts by content in memory.
Only requests in the same view or RPC share a count still in progress, so cancelling one read can't cancel the next.
Closing the view or leaving the session stops its Claude requests, but OpenCode may still finish reading the history and prompt.

Requests go only to `api.anthropic.com`, signed with the account that made the latest reply.
After a switch, the new account signs nothing until it has replied, because its first request already carries the whole conversation.
The counter reads that account's current access token and never refreshes or writes one.
It refuses to read a login where `OPENCODE_SESSION_ID` is set, as the [Anthropic plugin](anthropic/README.md#verification) does.

Another provider's conversation must never reach Claude, so the view checks these before it sends anything:

- The latest reply must be from a Claude account.
- That reply must be in the history OpenCode returns, which a staged undo across a compaction breaks.
- The prompt OpenCode returns must be for that same account, and the session must still be on a Claude model, because GPT models get different tools.

If a check fails, the view shows only the fields the provider reported for that reply.
Sessions on other providers show the same fields, and a zero field is hidden because it can mean "not reported".
A missing or expired login, a refused request, no network or no live prompt adds a short state above those fields and hides every count.
Only another click tries again.

`context/server.ts` exposes two read-only RPC methods for the same breakdown:

- `context.probe({})` returns `{}` without reading a session or counting anything.
- `context.split({sessionID, group?, window, prompt})` reads the session in its own directory.
  - The caller passes only `window.model` and `prompt` from `experimental.session.contextUsage` with `includeText: true`.
  - It returns the reply ID, reported fields and group totals, with rows for the requested group only.
  - A turn carries its user message ID and time instead of the snippet the TUI shows.
  - At most 200 rows come back, with a count and token sum for older turns.

The server counts only on request and stops its Claude requests when the caller disconnects.
It returns `reported` when the groups can't be matched, `none` without a measured reply, and `unavailable` when it can't read the session.
On `failed`, only a short reason accompanies the reported fields.

`context/breakdown.ts` assembles the text from these sources:

- `experimental.session.contextUsage` gives the system text and tool definitions, but only its text is used, never its token estimates.
  - Only a `live` prompt counts, because an `estimated` one has no tools.
  - `mail` is dropped for child sessions, because the [mail plugin](#mail) removes it after that call reads the tools.
- The model rules, role file and `subagent` roster are rebuilt here, because they join the request after that call reads it.
- Conversation is the counted opening message or checkpoint, plus the growth between the totals Claude reported for each turn.
  - A turn's row is that net change, so it has a sign and turns negative when Anthropic clears old tool results.

**`≈`** marks what the view rebuilds from the current files: every tool, the agent prompt, the model rules, the role file, and the Tools and Instructions groups.
Claude may have received something else, because [Anthropic](#anthropic) keeps sending the old text while its cache is warm, other plugins edit tool descriptions, and a role can be assigned after the last reply.

`AGENTS.md`, skills, the Code Mode catalog, the environment and the date are unmarked, because OpenCode normally stores the text it sent.
In two cases it returns newer text instead, and the view can't tell:

- An undo across a compaction was committed.
- The session was forked from before its parent's last compaction.

**Difference** is the status line's total minus every other row, and it can be negative.
It holds the counter's own error and text the view can't see, such as one-line notes and tool descriptions changed by other plugins, attachments and tool changes since the first request.

To add a counter for another provider, return one from `counterFor` in `context/count.ts`.

## Await

`await/server.ts` makes a `read` wait for the `shell` calls before it in the same step, so a picture or log the command writes is there and current.
Calls in a step otherwise run at once, and the next turn waits for all of them anyway, so this adds no time.
A shell sent to the background releases the read at once, and no read waits longer than two minutes.
The directory name sorts before `guard`, which matters: guard checks a confined agent's file as soon as it sees the read.
Code Mode calls and Neon's native tools are not covered.

## Shell environment

`env.ts` restores or clears `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` from supplied `HOST_` variables before shell creation, and removes `KITTY_*` so an agent's shell can't find Cullyn's terminal.
Before a `shell` call runs, it also rewrites `$rev:cmds/x` as `${rev}:cmds/x`, because zsh reads `:c` there as a modifier and drops the letter; `$file:t` and `$file:r.png` stay as written, and so do single quotes, comments and heredocs.
It is a standalone source module, not a plugin directory, so verify its load path when using an isolated launch environment.
It has no tool, key, TUI slot, or state file.

On Linux, `env.ts` also swaps the shell for the wrapper of the same name in `limit/`, `zsh` or `bash`, so each command from the shell tool runs in its own memory group outside the server's.
Commands for another machine arrive without a `PATH` and keep their shell.
[`agy`](#agy) runs commands with the `bash` it finds on `PATH`, so `agy/session.ts` puts `limit/` first there, and the wrapper takes it off again before the command starts.

Programs the server starts itself stay in its group, without these limits:

- scheduled shell commands, because OpenCode puts the original shell back after the hook
- shell snippets in slash commands
- formatters and worktree startup commands
- MCP servers
- the sessions and lanes SQL workers

`limit/zsh` holds the numbers: 8 GB for one command, 24 GB for all commands together, and a CPU weight of 20 for them all against 100 for a kitty tab.
The weight only matters when the processor is full.
The first command starts the `opencode-commands` user unit, and every command gets a child group there.
A new limit for one command applies to the next command.
For the other two, also run `systemctl --user set-property --runtime opencode-commands MemoryMax=… CPUWeight=…`, because the unit is already running.

- A limit kills one process, and the rest of the command keeps going.
  - When the command ends, `limit/report` adds a line to its output that names the limit.
  - A background process killed after that gets no line.
  - The line can be missing when files in memory filled the limit, because the kernel may kill `limit/report` too.
- When the group can't be set up, the command runs without a limit and its output says so.
  - If the user manager hangs before the unit exists, each command first waits up to 10 seconds.
- Anything a command starts through `systemd-run` or as a browser scope leaves the group, so these limits don't cover it.
  - Use `systemd-run --user --scope --collect -p MemoryMax=…` for a job that needs more, such as loading a large model.
- Files that commands leave in `/tmp` or `/dev/shm` live in memory and count toward the 24 GB until deleted.
  - `/tmp/opencode` is on disk, so only its cache counts, and the kernel drops that when it needs room.
