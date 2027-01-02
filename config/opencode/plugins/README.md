# OpenCode V2 plugins

- **Find a session:** [Open and Recent](#sessions), [history](#session-history), [topics: boards and channels](#topics), [desktop routing and reminders](#hyprd).
- **Control work:** [review a plan](#workflow), [manage lanes](#lanes), [park or resume](#parking), [stop a plan](#stopping-a-plan).
- **Resolve a request:** [questions](#question-cards), [mail](#mail), [run a command](#run), [publish](#publish), [finish](#done), [recover a local copy](#local-cleanup).
- **Check capacity:** [usage](#usage), [Ctrl+M](#anthropic), [default model](#default-model), [quota recovery](#quota-recovery), [context breakdown](#context-breakdown).
- **Change a plugin:** [checks and reloads](#checks-and-reloads), [version changes](#before-switching-dotfiles-versions), [restart recovery](#jobs-cut-off-by-a-restart).

## Checks and reloads

Plugin edits go live across sessions, but provider code can stay cached per variant until `/restart`.
Follow the [root editing and restart rules](../../../AGENTS.md#working-here).
OpenCode loads server and TUI entrypoints from source in immediate plugin directories.
`opencode.json` controls agents and permissions; `cli.json` controls terminal settings and built-in plugin exclusions.

`dctl update bun` installs plugin dependencies from `config/opencode/bun.lock` with `bun install --frozen-lockfile --ignore-scripts`.
Setup's `extra-bun` item does the same when a locked package for this platform is missing from `node_modules` or has the wrong version.

From `config/opencode`, run `bun run check` for type, lint and format checks.
For renderer changes, capture a real TUI in a pty with `uv run plugins/capture.py SESSION [--dir DIR] [--seconds N] [--keys TEXT] [--size COLSxROWS] [--out FILE]`.
Offscreen fixtures can miss host render nodes.

The TUI watches plugin sources, discovery directories and `cli.json`. The server watches its plugin modules.
After removing or renaming an export another plugin imports, check `opencode.log` for `not found in module`; long-running TUIs can keep failing to load the plugin until `/reload`.

**After a host update**, check behavior against the installed source.
Plugin types omit fields that reach native components, including `titleView` on `dialog.select` options.
Sidebar items sharing a placement appear in plugin directory-name order.
Sidebar, retitle, focus, and artifact keep named slash and palette commands in `mode: "global"` layers so they remain available during autocomplete.
Their four leader binds use separate base-mode inline layers, so they do not fire in dialogs and have no shortcut hints in the palette.

The server runs one copy of each plugin's `setup` per loaded location, but the copies can share one module.
Keep state that belongs to one location inside `setup`, because another location's copy can change or clear a module-level variable.
A copy's `ctx.event.subscribe` can receive other locations' session events, so a handler that acts on a session should first check that `event.location` matches `ctx.location`.
Pass `types` to every `ctx.event.subscribe`, naming each event the handler reads; without it, every copy re-checks a running script's whole call list on each update, which can use up the server's memory.
Execution and inbox events can omit `event.location`; `compact/server.ts` handles those with state that is safe to update in any copy.

## Lanes

Use `/lanes` to steer, interrupt, continue or open a child.
**Continue** sends `Continue.` without a completion notice to the parent.
Click a non-running child's status icon to close it, or use `/lanes-close` for all non-running children.
The TUI and `lanes_close` share the same check: neither can close a running child.

`subagent` reuses a child by `lane` name or `sessionID`.
Background launches return immediately and report completion, cancellation or error to the parent's inbox.
`lanes` lists direct children in immutable session ID order.
By default it includes open children (even unnamed ones) and current workflow links, including closed ones.
Use `sessionID` alone for one child or `all: true` for the full list; follow `cursor` for more.
Pages respect the 50 KiB and 2,000-line host caps. An oversized single row points to exact ID lookup with an output file.

One `lanes/history.ts` worker reads assistant history for the parent and all direct children and measures context for the page's candidates.
It times out after 60 seconds.

Closing hides the child, retires its name and denies it every permission.
Resuming by closed ID fails; reusing the name starts fresh.
Linked children close at workflow end or when they settle afterward. Unlinked children stay open.

Only `verify/decide` gets a `<decide-context>` after any step checklist.
It snapshots the parent's goal, repo, workflow and turn starters; clipped or unavailable context isn't evidence of absence.

Among Collab's children, `verify/decide`, `build/owner`, `review/entropy` and `review/issue` can launch one-shots within their frontmatter permissions.
These helpers need an explicit `model`, run in the background and wake their caller, not Collab.
They don't appear in Collab's list and can't delegate further (`experimental.subagent_depth` is 2).

### Choosing a lane model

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

`fallback` limits the shared queue by model ID without reordering it.
Use `[]` for user picks and councils to forbid Cursor and other models; linked steps always use `[]`.
Claude account failover still applies.
A direct `anthropic*` pick sets the starting account and implies `[]`.
Unless the user pinned that account on the workflow card, HTTP failover can still move a request on a cap or login failure.
Naming another account on resume doesn't move it.
The [HTTP account hook](anthropic/README.md#usage-caps-and-failover) handles request failover separately.

`laneFallback` is saved in child metadata before the first prompt.
Resumes can narrow it, never widen it. Unknown and retired IDs drop out without restoring the default queue, even if none remain.
A temporary pin suspends fallback without changing the list.

**Reviewer independence:** `restrict` in `lanes/pick.ts` filters only `review/` fallbacks.
It removes models used by `build/` agents in the parent or its direct children, including earlier models in the same lane.
Fallback requires explicit alternatives, at least one builder record and a model ID on every builder record.
If the history read fails, the launch stops. Retry the launch.
The caller must still check the initial model and full independence for this task.
Check `model`, `used` (all assistant model IDs, or `?` if unknown) and prior `agent` values for each relevant builder, excluding unrelated past work.

### Admission and failover

For a new session or child, OpenAI and Claude rank eligible accounts with fresh weekly readings by **weekly pace**.
Overclocked accounts come first, then the largest gap in percentage points: the share of the week elapsed minus the share used.
`usage/pace.ts` needs only the weekly usage and reset time, so it works from the start of the window without a burn projection.
Later turns, tool calls and resumes keep the account unless it needs failover.

Launch and idle resume check cached usage and report the tightest window's headroom and reset.
Except for protected logins and live cap marks, missing, stale or unusable usage counts as open with a note.
A fresh window at 100% closes that account or pool until reset unless a lower cutoff applies.

- **OpenAI:** either Cogikyo or Trend can admit the lane.
  The [guard](#openai-guard) includes newer live readings and rechecks before sending on its shorter interval.
  A protected login needs usage under two minutes old, no stop signal and every window below 99% for Trend or 100% for Cogikyo.
  Headroom is to that limit for the ranked login.
- **Claude:** a usage-cap 429 marks an account capped until reset, even without a fresh cache.
  Trend's 5-hour limit is 90% for lanes and headroom notes, 100% for HTTP failover.
- **Cursor:** `composer-*`, `grok-*`, `auto` and `default` use `C`; other models use `O`.
- **Gemini:** check the 5-hour `H` and weekly `W` windows. Colab units never cap a lane.
- **xAI:** check every usable window: credit `W`, monthly `M` and Grok Bot `G`.
  Only `W` is required for completeness. A full `M` or `G` still blocks that pick when `W` is missing.
- **OpenCode Go:** free routes (`opencode/deepseek-v4.1-flash-free` and `opencode-go/subq-savant-1.4-free`) use their own cooldown in `usage/free.ts` and never fall back to paid models.

An idle resume keeps the current account while open.
On a cap, every Claude lane tries another account that lists the same model and effort.
If none is open, unrestricted lanes try the same model on Cursor, keeping the variant if available.
Next they try the [quota recovery](#quota-recovery) queue.
The tool reports a substitution or returns an error when no permitted pick remains.
For an unrestricted new launch, that error lists other pools with headroom.
A running child takes steering input without a model override.

### Lane context

The `lanes` tool's `tokens` column uses the sidebar format for the latest assistant message with recorded usage since compaction and before any staged revert.
It shows `-` when no measurement is available, including just after compaction, or when the worker fails.

When a reader, reviewer or verifier fills its context twice on one brief, the parent gets one possible-loop notice.
It waits through open plan or push cards and retries at the next compaction. Builders are exempt.

Only Collab may call `lanes_compact`.
It runs each child's own model summary concurrently, waits for results and sends no follow-up.
It skips duplicate, missing, closed or running children, those with nothing new to compact and those with pending input or an unreadable inbox.
**Compaction can wake a child and run queued input.** Resume those lanes deliberately with `subagent` or start fresh.

## Topics

A topic is one named thing several sessions need to know about.
It has a tagline, one keeper, members, a board note for what's true now and a channel of posts behind it.
Use `tools.opencode.board` and `tools.opencode.channel` inside `execute`.

### Who can use topics

Only open, visible top-level sessions outside automations can write.
Their `scout/*` children can read only in the same space as their top-level session.
Other children can't, so reviewers form their own view first.

The caller's directory selects **work** under `~/LeadPier` or `~/trend`, including linked worktrees elsewhere.
Other checkouts use **personal** only if both the checkout and its main checkout pass `personal` in `guard/policy.ts`.
Topics stay in the space where they were opened.
Board reads, including history, omit subscription records for sessions now outside that space.
Reads leave out missing sessions and `REFUSALS` trees, including forks. If a topic's keeper or the author of its note is one of them, the whole topic is hidden.
Keep secrets out. These filters govern tool results, not direct SQL access.

### Board and channel calls

| `board` call                         | Result                                              |
| ------------------------------------ | --------------------------------------------------- |
| `{}`                                 | Topics with keeper, headline, age, end and counts   |
| `{ name }`                           | Note, blockers, member news, subscribers and levels |
| `{ history: name }`                  | Topic history, even after closure                   |
| `{ push: { repo, remote, branch } }` | Current notes that match a push                     |
| `{ post: { name, … } }`              | Opens a topic or rewrites its note                  |
| `{ keep: { name, to } }`             | Hands it to another session                         |
| `{ clear: name }`                    | Closes it                                           |

An Owner, PM or Maintainer opens a topic with its first note and becomes its keeper. Only the keeper can rewrite the note.

- Every note needs `headline`, `text`, `source` and `until`. The first one also needs `tagline` and `kind`.
- Choose `board` for a notice or `channel` for ongoing discussion. Prefer `snake_case` names for channels.
  - Both tools show boards in Title Case and channels as `#snake_case`. Pass the original name in calls.
  - Older topics with posts and no note count as channels. The rest count as boards.
- `until` is a future ISO time with a zone or Unix milliseconds, at most seven days away.
- `sooner` describes an earlier end in words. The keeper must close or rewrite the note then.
- `minor: true` skips member news for a rewrite, not subscriber alerts.
- A name close to an open topic's is refused with that topic's tagline, unless `distinct` says why it's separate.

`channel({})` lists topics by last post. Pass `topic` to read one, or `search` to find text across topics or within one.
Any session that can write can use `post: { topic, text, state? }`, `join` or `leave` on an open topic. Posting also joins it.
Use `remove` with a post ID to hide your own post from reads. It stays in history.

Pass `topic` to [`session_park`](#parking) to join an open topic in the same space and show the session as **blocked** there until it unparks.
Only an applied park joins. The board shows the blocking condition or park reason, never a check command.
Without `topic`, a member shows as blocked while it's parked on the keeper or another member in the same space.
A post with `state: "blocked"` does the same until that member posts `done` or leaves. An ordinary post doesn't clear it.

Names are lowercase, up to 48 characters. `text` takes 1,000 characters, `source` 300, and `headline` and `tagline` 160 each.
Reads return up to 20 dated rows per page, or fewer past 40 KB. Pass `next` as `offset` to read the `omitted` rest.

### Urgent work

Only the PM keeping the personal `urgent` channel can set `board.post.rank`.
Give one to three distinct, visible, open personal top-level session IDs in priority order.
Ranking a session doesn't join it to the topic.
Each rewrite replaces the list. Omitting it clears the order even on a `minor` edit.

Before sharing release capacity, read `board({ name: "urgent" })` for `note.rank`.
The topic list and matching push checks show `rank` on the row.
Only the current note counts. The order disappears on expiry, keeper transfer or loss of PM eligibility.
Reads omit ineligible sessions and leave `rank` out of history and news.

### Push check

Only notes with `repos` can match a push. Give up to six `{ repo, remote, branch? }` targets in the same space.
Omitting `branch` covers all branches. A note that overlaps another author's current one returns both.

Before a raw push or new [Publish](#publish) push offer, call `board({ push })` with a checkout path, named remote and destination branch.
The check matches SSH and HTTPS by host and project path without contacting the remote or storing its URL.
Weigh current matches or ask their authors. The usual push rules apply even if the check is empty or unavailable.

### Topic news

Mail's step hook adds news to a member's turn without starting one.
It skips notes and posts already covered by alerts.

- A member added by mail, a park or a handover gets the tagline, keeper and full note at its next eligible step.
  - Joining or posting on your own skips that note.
- After that, a turn's first step brings one line per batch of changes, when someone else rewrote the note or posted.
  - One changed topic shows its headline, the number of new posts and any new members.
  - Several changed topics share one line that names up to three and counts the rest.
  - It gives only the newest version and never the text of a post.

News goes only to sessions working in the topic's space. If it fails, the server logs the error and the turn goes on without it.

`board({ name })` shows each follower's last `heard` record, if any, since joining.
It gives the time in Unix milliseconds and the form: full `note`, one `line` or a `digest` naming several topics.
A record counts only after a later reply finishes without error.
`current` means the news covered the latest rewrite that wasn't `minor`.
A line or digest doesn't prove the member read the full note.

### Subscriber alerts

Subscribing doesn't join a topic. A tag never duplicates a subscription alert.
Quiet alerts arrive together next turn with text and reason.
Notices show urgent, important, then standard, newest first within each.
At 12 items or 24,000 characters, they count omissions and name topics to check in board history.

Pending user input, subagent notices and queued mail delay bells.
Leftover job notices delay bells only while the session runs.
Stops, parks, snoozes, open approval cards and open read pages silence bells.
Cards and pages also defer quiet alerts and member summaries until a turn after settlement.

Each receiver gets at most four bells hourly, one per topic every 10 minutes.
In any 10 minutes, bells reach at most 20 distinct receivers per topic, with 20 bells per author.
Depth starts at one, or one above the deepest bell the author received across this space in the past two hours.
Past depth three or any limit, alerts go quiet.

`board({ name })` shows subscribers, reasons, level mix, wakes and interruptions.
Both spaces count delivered `alert` rows by `effect`; `session` identifies the receiver.
`pulse` records only personal activity. Delivery doesn't prove reading.

Subscriptions end on session closure or archive, topic closure or expiry. Renewal never restores them.

### Keepers and reminders

`keep` hands a topic to another open Owner, PM or Maintainer in the same space.
If the keeper closed or the note expired, an Owner or PM can take over by passing its own ID. A Maintainer can't.

[Done](#done) asks you to hand over or close any live topics you keep before recommending closure or Cleanup.
[Compaction](#compact) lists the live topics you keep or follow, with their headlines and end times when available.

Mail's sweep sends the keeper one `important` letter per note version before it ends.
It comes when a tenth of the note's life is left, but at least 15 minutes and at most 12 hours ahead.
The letter lists posts and letters since the note, and members still blocked.
Look for what the note missed, then renew it with a new `post` or close it.
If the keeper closed, the reminder goes to the nearest open Owner or PM above it, or to nobody if there isn't one.

Once a note expires, its topic takes no posts, joins or mail and matches no pushes. Nobody is reminded again.
It stays on the board for seven days. After that an Owner, PM or Maintainer can reuse the name with a new tagline.
The new topic starts with fresh membership. Earlier notes and posts stay in `history`.
An imported topic that has posts but no note doesn't expire.

### Checked quotes

When a letter, note or post cites a `msg_` or `qst_` ID and has 12 or more characters in double quotes, `mail/quotes.ts` compares them.
A match with something Cullyn typed or answered adds a line, up to three:

`Checked: "<first words>…" is Cullyn's, <date and time> PT, <ID>. He's written 3 times there since, latest <ID>.`

- The tool puts proof above the first `Subject:` in a letter or just below the topic name in a full note.
  - Board and channel reads return it in `quotes`. A line in the sender's text proves nothing.
- It proves he wrote those words, not that he still means them.
- The count covers only that session. Letters keep the count at send time.
  - Notes and posts get a fresh check on read or delivery. History skips it.
- Matching ignores case, spaces, quote marks and Markdown emphasis, and treats `…` as a gap.
- No line means only that nothing was confirmed. The quote may be wrong, from another space, in a `REFUSALS` session or past the 10 ms limit.

### Storage and history

Topics live in `<host database>.commons.db`, beside mail's receipts.
`commons/events.ts` combines two append-only tables in `journal`, with one shared sequence.
`control` keeps subscriptions, cancellations, reactions and votes, including changes and withdrawals.
`event` keeps the rest:

| Kind     | Records                                               |
| -------- | ----------------------------------------------------- |
| `open`   | Kind, tagline and `distinct` if given                 |
| `note`   | Note, end, `repos`, `minor`, `rank`, level and reason |
| `post`   | Text, state, thread, version, tags, idea and level    |
| `remove` | Which post its author hid                             |
| `keep`   | The new keeper                                        |
| `join`   | Why: `mail` with letter ID, `park`, `post` or `self`  |
| `leave`  | Why: `self`, or `closed` when the session closed      |
| `close`  | A keeper closed it, or someone reused an expired name |

`board({ history: name })` pages through both tables newest first, across every time the name was used.
It adds letters that named the topic, from mail's receipts, and when news was `handed` and `seen`, from session transcripts.
`alert` tracks pending and delivered notices separately. Alerts don't count as member news.

The separate `look` table records the time, top-level session, space and topic for board and channel reads, including history and search results.
Lists leave no record. A push check counts only for notes it returns.
A failed record doesn't stop a read, and a read never joins a topic or changes its news.

To undo alerts and controls, revert alerts first, then controls. Keep `.commons.db`.
The previous topic plugin reads `event` and ignores `control`.

For a rollback past topics, keep the mail compatibility change so queued letters still match their transcripts.
That plugin sees only the older key-value rows (`board/<space>` and `channel/<space>`).
On upgrade, Commons copies missing notes and posts from those rows without changing them.

### Commons on Lab

`commons.snapshot({})` returns live personal topics and the Dashboard counts. `rpc.commons.changed` signals personal activity.
Poll as well: lookups, expiry, session changes and mail can change the result without a topic write.
The snapshot leaves out work, automations and `REFUSALS` trees, and checks both ends of each letter.
Closed and research sessions keep their posts but don't count as active members of a topic.
The snapshot uses `ongoing` for a Maintainer's role and `contributor` for a task Contributor.
Only the current personal `#urgent` note can carry `topics[].note.rank`.
Deploy the Lab reader before the plugin.
To undo, clear the order and confirm Lab stored the change before reverting the plugin, then Lab.

`handed` and `looked` count distinct sessions and show the latest record for each of the 20 most recent.
A session counts as having seen a note if it got the full note in news and finished a reply, or looked it up by board or push since that version.
Only a channel read at or after a post counts for that post.

`days` counts channel posts and reads, board reads and direct mail for seven Pacific calendar days.
Board and channel totals start on the first full day after recording began.
A push check counts as one board read even if it returns several notes.
`last24h.active` counts distinct sessions updated in the last 24 hours or counted in that window's channel, board or mail figures, even if they have since closed.
Counts refresh every five minutes. A hidden session drops out on the next read.

`ganglia.opencode` runs a bundled copy of `commons/job.ts` outside OpenCode.
It reads all three databases without writing to them.
Each `activity 1` watch starts at the latest delivery and topic action.
The mail trigger saves the receipt number and topic life when delivery first succeeds, so two letters in the same millisecond stay distinct.
Keep `delivery` and its trigger together on rollback.

For `commons 2`, the worker screens the full records before the snapshot's 512 KiB cut and sends only differences from Lab's last complete set.
If a database check fails, the worker sends no changes.
If a folder check fails, the worker hides its sessions for that pass.
It sends no changes if Lab has a `person:` record for any of those sessions.
It also skips the update if one wrote in an active personal topic, keeps it or received a reminder for its current note.
After a handoff, the opener's original entry still sets the channel's kind and tagline even if Lab no longer lists the opener.
Lab can also show the reminder time without listing the recipient.
Keep `commons.snapshot` for older readers and rollback.

**Changing what Lab can show:** run `bun test plugins/commons/rules.test.ts` from `config/opencode`.
Add any new visibility, filtering or redaction module or declaration to the test.
If a reviewed change does not alter what Commons shows or hides, update only the test digest in `commons/rules.test.ts` and leave `commons/rules.json` unchanged; test-only edits need no bundle release.
`rules.hash` in `commons/rules.json` identifies the published rule set for `rules.version`; for a real visibility change, copy the new measured digest into `rules.hash` and update the pin in `rules.test.ts`.
Never reuse a `version` for different rules, and raise `version` whenever a change can hide more, even on rollback.
Before landing a real rule change in dotfiles, tell GANGLIA BRIDGE, install the new bundle on costello and check that Lab applied it, then verify the bundle against the landed commit.
If dotfiles gets ahead of the installed rules, Lab holds both copies and map activity until a matching build reconciles.

## Mail

Mail comes from another agent. **Mail grants no approval.** Delivery proves neither reading nor consent.
Only open, non-`REFUSALS` top-level sessions can exchange it, across directories but never with themselves.
Only [topic reminders](#keepers-and-reminders) and `mail_notice` letters have the same `from` and `to`.
Address a session by ID or exact title without its tag. Missing or ambiguous titles fail with up to eight close matches.
Without a workspace, the target directory must exist at admission and delivery.

- **`info`** expects no reply except a verified [Park completion](#parking). Don't send acknowledgments.
- **`ask`** requires a mail reply with `replyTo`, even if blocked or waiting for Cullyn.
  `replyTo` must name a delivered letter from that peer. Follow up on your own mail with a new send without `replyTo`.

Settle shared instructions before delegating.
Keep subjects to one line (aim for 80 characters, maximum 100) and plain-text bodies to 4,000 characters.
A rejected send to a closed root can suggest a replacement only for a new letter with one newer eligible match by title, directory and workspace.
Check the handoff and retry by ID. The hint routes nothing and excludes hidden, archived and research targets.

Pass `topic` when a letter is about an open [topic](#topics) and both sessions work in its space.
If their spaces differ, the send fails before the letter is saved.
The letter then prints `Topic: <name>`, and both sessions join. If joining fails after the letter is stored, the letter still goes out.
Quotes of Cullyn's words can get [`Checked:` lines](#checked-quotes) above the subject.

### Delivery and receipts

`Received` and the mail ID confirm storage in the receipt database beside the host database (`.mail.db`).
If a card holds the letter, the receipt names the kind of card and says whether urgent mail can pass it once it opens.
`parked at send` reports the park when the server stored the letter, not a delivery failure.
The [wake check](#wake-check) can still deliver it. Don't resend it or wake the recipient.

If the recipient's last turn failed, the first Owner or PM to send `important` or `urgent` mail after the failure can get `delivery blocked by a failed turn`.
That warning goes to one sender, not to earlier correspondents or every lead.
Check the failure and coordinate the work before relying on a reply. Mail doesn't retry the turn or lift a hold.

A server crash loses nothing, but a power cut can lose, repeat or leave uncertain a letter from the last seconds before it.
Mail stays unread until the server can match it to a message in the recipient's transcript.
The text must match exactly, except that `mail/transcript.ts` accepts the header line with or without its older second sentence.
If delivery is ambiguous, the letter stays unresolved to avoid a second wake.
After a server crash, a letter missing from the target transcript becomes unread for redelivery.

Keep the receipt database across a plugin rollback.
`mail/archive.ts` scans each transcript once for letters without receipts, such as those from an older plugin, and later reads only new messages.
Its `roster` table keeps which messages hold them, never their content, so undo, deletion and `REFUSALS` always apply.
If a check reports `mail: checking legacy history; retry after the next sweep`, retry the check after the sweep. Large histories can take several sweeps.

The sidebar shows unread mail, including mail waiting at the target, replies owed and outstanding asks.
Click a row to open the peer. The sidebar requests updates without a folder because a session's directory may be gone.
Reading a preview in the TUI or Lab doesn't deliver the letter.
Delivered info and answered asks disappear, as do asks to closed, deleted or hidden peers.
Replies reverse the endpoints and identify the ask; only legacy history allows a later ask to cover an earlier one.

`mail.preview` returns up to 50 incoming rows, by level then newest first, and the body only for a listed receipt.
An unavailable or incomplete inbox is an error.
With **Load now** enabled, Lab can load even quiet mail while the session is idle or on its own work wait.
Automation notices load only at idle. Park requests and completions have their own rules.
An `unknown` result doesn't confirm delivery. Refresh the preview before trying again.
No external route can send new mail.

After host updates, recheck the read-only `mail/store.ts` queries against session, message, part and inbox schemas.
History is scoped by recipient or sender, so forks don't inherit mail.
See [Byline](#byline) for transcript controls and [Hyprd](#hyprd) for desktop notices.

### When mail starts a turn

The sender picks a `level`, which decides when the letter arrives:

| Level       | Target is working               | Target is idle                                    |
| ----------- | ------------------------------- | ------------------------------------------------- |
| `urgent`    | Joins at its next model step    | Starts a turn now                                 |
| `important` | Waits, then starts its own turn | Starts a turn now                                 |
| `standard`  | Waits                           | Starts a turn if needed now or when a timer fires |
| `update`    | Waits                           | Starts a turn only if needed now                  |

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

Before queuing a new [Workflow](#workflow) or [Publish](#publish) card, the session checks for `important` or `urgent` peer mail it can read on its next step.
If the tool says `No review queued`, read the mail, reconsider the offer and call the tool again only if the offer still fits.
This check leaves existing cards and approved work alone.

Before a session parks itself or offers its own Park card, it checks for pending letters it can read on its next step.
If `session_park` says `not parked`, read those letters and reconsider the wait before trying again.
For an Owner or PM self-park, every `update` counts.
For other quiet waits and your own Park offers, only replies from the proposed blocker count as updates to read first.

`mail/timing.ts` decides when `standard` mail starts a turn without passing the wake check for sessions that count as idle:

- **Claude, any role:** 5 minutes before the prompt cache expires.
  - `anthropic/held.ts` reports the deadline through `expiry` and deletes expired clocks.
  - Without a live clock, the letter waits for the next turn unless it passes the wake check.
- **Other models:** after 10 minutes, only for an assigned Owner, PM or Maintainer.

The server checks events and sweeps at startup and every 10 seconds.
`mail/mail.ts` supplies missing levels on legacy letters when reading mail or loading a receipt.
If compaction drops a delivered letter before a reply, the next safe step can restate it once with its original ID, without a new wake or authority.

Mail never interrupts a tool, dismisses a form or answers a permission prompt.
Delivery waits through decision handoffs, open forms, permissions, compaction and staged reverts.
Urgent mail can wake the session through an open [Workflow](#workflow) or [Publish](#publish) card.
The card stays open and other mail waits.
If another decision also holds the session, urgent mail waits too.
A [question card](#question-cards) stays open and answerable while the session handles mail.
An undelivered answer, closing or reopening notice blocks a wake, as do competing input, an execution claim or a failed or interrupted last turn.
A background job's leftover notice doesn't block a wake either if it starts no turn, as when a restart cut the job off.
It joins the same turn, ahead of the letter.
While a [park release](#parking) still owes its wake, mail starts no turn and **Load now** is refused for up to a minute, but mail can join the release's turn.

For mail delivery, [parked Owners and PMs](#owner-and-pm-checks) count as idle except during a work `wait`.
For other parks, the [wake check](#wake-check) decides which mail starts a turn.
A mail wake grants no approval. Only a matching Park completion can end a deliberate hold by mail.
Once a park ends, it no longer affects mail, even if a [session hold](#parking) still freezes workflow steps.

Code automations can save one notice per run for their own session with `tools.opencode.mail_notice({subject, body})`.
Notices are `update` mail, quiet even with `alert` or `!` in the text.
Add `work: true` only for real work that warrants waking an eligible idle owner once; that makes the notice `important`.
Neither form requests a reply, grants authority, supplies Park proof or releases a wait.
On `duplicate: true`, the first text and `work` setting stand. Return without new state so the next run can derive missing lines again.

### Wake check

When mail for an idle session wouldn't start a turn by itself, `mail/judge.ts` has Gemini Helium read each letter and decide whether to wake the session.

- **Idle mail rules:** it checks `standard` and `update` mail against the session's last reply and the last eight letters it sent.
  - A letter wakes the session if it can act on it now, or if it brings something the session was waiting for.
  - That includes the end of a hold the session put on another session.
  - Mail still unread after the session's next reply is checked again.
- **[Parked](#parking) mail rules:** it checks letters of every level once per park, against what the park waits for, even while the session is working.
  - A letter can wake the session if it needs action before the park ends or brings something the session waits for.
  - Any other letter stays unread until the park ends.
  - During a work `wait`, `important` and `urgent` mail start a turn without this check.

Automation notices, Park requests and completions never get this check.

The check skips sessions [stopped from Lab](#stopping-a-plan).
An open question card blocks neither the check nor the wake it starts.
For `standard` and `update` mail, an undelivered question notice or an open [Run](#run) card blocks the check.
If either appears during the check, it blocks the wake.
An unparked session is skipped while it can't be woken, or when other mail is already waking it, because that turn collects the rest.
`standard` and `update` mail that passes wakes the same session at most once in 15 minutes, and at most three sessions a minute overall.
A letter held back by either limit wakes its session once the limit lifts.
`urgent` and `important` mail to a parked session is never held back and doesn't count, nor do wakes that need no check.

A failed check retries after five minutes without holding up other letters.
The receipt database keeps each verdict and the last error even after a successful retry.
Change the judge model in `mail/judge.ts`.

## Question

### Question cards

Use `questions` for ordinary decisions under [Asking](../collab/COLLAB.md#asking).
For push, deploy, post or buy approval, call [`publish`](#publish) alone with the exact target and content, then end the turn.
Neither `question` nor `questions` can substitute for it, [Workflow](#workflow) consent, [Done](#done), [Run](#run) or [Park](#parking).

`questions` returns IDs for up to six cards immediately. Continue independent work.
Collab loads `recommended` before asking three or more.
Put scope and decision-critical risk in the question and short choices.
**Details** holds the reason, supporting context and option descriptions.
Label Lab image, clip and page links; the TUI shows them even with Details closed.
Opening a preview leaves the card open. An answer advances to the next card or clears the dock.
If a second answer loses the race, the card shows who settled it.

**Who can answer**

Set `approval: true` for Cullyn's approval or required review, including scope and permission decisions without a dedicated tool.
For attended checks, `check: "ready"` and `check: "verdict"` each imply both approval and wait.
Both approvals and checks require selectable `options`.
Ready is not a verdict. Leave screenshot choices out of verdicts.
A dismissed verdict waits for chat without another ask.
Plain chat never updates a question card automatically or grants its approval.
On Lab, **Reply → Send** with text or images and no pick records a custom answer without selecting an option.
In the TUI, required cards take replies directly in the composer. Use **Reply** for an optional card.

Before it settles a card as Cullyn's, the server checks with the app that sent the answer, dismissal or reopening.
Each one carries a `ref` that names its sender, and the sender must repeat the same input over its own socket.
A desk `ref` holds the TUI's process ID, which must run in a terminal of the login session at costello's screen.
A phone `ref` is confirmed by `ganglia-opencode`.
Anything else fails with `unconfirmed` and changes nothing, including an RPC or HTTP call from an agent's shell and a TUI over ssh.

A tap on the phone can arrive after he has dismissed the card at the desk and reopened it.
So `question.answer` and `question.close` take an optional `at`, the Unix ms when Lab stored the tap.
If the card was reopened after `at`, they fail with `stale` and the card stays open.
A settled card still fails with `lost`, and without `at` the reopen time isn't checked.

Answers arrive as notices, except on [usage limit cards](#quota-recovery), which control the wait directly.
First answer wins.
A parent can `answer` a child's ordinary card by ID with `choices` or `text`.
Sessions cannot answer their own cards or approvals, and a session's answer grants no approval.
Read chat first on the next turn. If it clearly answers an ordinary question, use `close` with `id` and `why` on your own or a descendant's card.
If work still needs the answer, point to the same open card. Honor refusals, deferrals and choices to answer in chat.

**Hide, dismiss or wait**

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

Set `wait: true` for a required answer. Once blocked, you can stop without polling.
Optional cards become **Required** when the asker's subtree goes idle.
After 15 quiet seconds all open cards become **Blocking**.
`question.list` and `question_list` report the effective wait; activity restores the original flag.
The idle Ask check counts an approval card only if it stores `wait: true`.
`approval: true` alone doesn't set `wait`. Run cards set both.
Sessions shows **Waiting** for blocking, approval or run cards only.

**Release another session**

Use `unpark` on a single-choice approval card for a visible, parked, open root outside your tree.
Use the exact option label as `choice`. The card records `park.at` and names the pick, target and any continuing hold.
Only the title can shorten to fit 500 code points. Stopped sessions and staged undos block release.
For your own root, Cullyn can send a message or use [Unpark](#releasing-a-park) when available.

Only Cullyn's pick of `choice`, from the desk or the phone, releases the park.
Another option, a custom answer, a dismissal, a session's answer or a park that changed since the ask releases nothing.
The plugin saves the answer first, then calls [`sessions.unpark`](#parking) and holds the asker's notice until it knows the outcome.
If the call fails, it retries for about 30 seconds, then on each one-minute sweep, for up to five rounds.
The saved card carries the pending release through a restart.
A refusal, such as an undo staged since the ask, is final and skips the retries.
The notice's `Unpark:` line gives the outcome and tells the asker not to clear the park.

#### Require a read

To have Cullyn read a write-up before work goes on, send the HTML with `cogictl preview FILE.html` from the session asking the question.
Add `read: { link, page, words }` to that card.
Use the link the command printed and the absolute paths of the HTML sent (`page`) and its Markdown (`words`).
If the write-up is about LeadPier or Trend and the session is outside `~/LeadPier` and `~/trend`, add `work: true` inside `read`.

The HTML must match a preview copy for that session byte for byte.
Send a changed page again and use the new link.
Both files must be UTF-8 without NUL, at most 2 MiB for HTML and 256 KiB for Markdown.
The words and card together must fit Lab's 1 MiB JSON line.

A read card sets `wait` itself and ends `context` with `[Read this first](<link>)` on its own line.
Only Cullyn can answer. He can type or dictate his reply directly in the composer.
Leave out `multiple` and either omit `options` or offer one clear next step.
An approval or live check needs exactly one option.
In the TUI, click **Read this first** on the open card or the underlined header above your answer to open the page again.

**A write-up beside a plan:** if the only decision is whether to start a workflow, top-level Collab calls `questions({ keep: { link, page, words } })` alone first.
Use the same files and work rule as for `read`.
The save offers the page in chat, without a question, a hold or an approval.
Then propose the workflow in its own call without repeating the link.
The page stays in chat even if the proposal fails or you dismiss it.

`keep` refuses an open read hold and requires a preview copy from this session with the page ID in its filename and the exact HTML bytes.
If the copy is missing or predates those filenames, run `cogictl preview` again and use its new link.
Report a failed save.
After an interruption, repeating `keep` with the same link, files and work folder preserves the original entry.

**While a read card is open**, `question/server.ts` refuses the asker's `publish`, `run`, `secret`, `build/*` subagents, new or changed workflow plans, and edits outside `/tmp/opencode/` except to its own standing file.
Shell commands, reads, scouts, reviews, mail and lanes already running go on.
Any answer or dismissal ends the hold, and so does closing the session.
A session has one open read card at a time, so asking a new one closes the earlier one.
The asker can close the card itself only after Cullyn has typed in that session since the card opened or reopened.
Gemini's own file tools skip `execute.before`, so the hold doesn't stop edits made with them.

**Kept copies** live under `~/.local/share/cogikyo/lab/write-ups/` on costello, in `YYYY-MM-DD-header/` or `work/YYYY-MM-DD-header/` for either work folder or `work: true`.
Only `read` cards and explicit `keep` calls save `page.html`, `words.md` and `card.json`.
Other preview links stay temporary.
If the save fails, the card doesn't open.

- `card.json` holds the page ID (`key`), session, question and full answer.
  When the asker closes the card after a chat reply, the copy includes the reply and its message IDs.
- For `keep`, `question.id` identifies the assistant message (`msg_`) that offered the page.
  The tool call ID stays in `call-id` on costello so the TUI can show the title once.
  There is no answer.
- Answer images stay on costello as `answer-1.png`, `answer-2.jpg` and so on.
  Lab gets their count.
- If the answer save fails, the plugin retries every minute from the ledger, which keeps settled cards for seven days.
  The copies don't expire.
- A `REFUSALS` tree gets no copies.
  Adding that flag later sends the tree's copies to the trash.

**To remove one at Cullyn's request**, run `bun plugins/question/writeups.ts remove PAGE_ID` from `config/opencode`.
It sends the folder to the trash and leaves just the page ID and date in `.removed/PAGE_ID.json`, so Lab knows to delete its copy.
Deleting the folder by hand won't tell Lab.

**Explain**, on every card but a run or a secret, sends a fixed sentence as his answer that asks for such a write-up.
In the TUI it takes a second press, as **× Dismiss** does, and a draft reply stays in the composer.

### Legacy form

The legacy `question` tool queues one form per session and returns immediately.
Make each question answerable later. Put the explanation in the final reply and end the turn.
The live form opens below the reply at idle. [Mail](#mail) waits for settlement.
Only calls actually run by OpenCode count, including bridged [agy](#agy) calls.
More than two questions require `recommended` loaded since compaction.
A refused call leaves no queued form.
Use the Effect API when wrapping forms: promise-API `editor.update` drops `form.created`'s location, so the popup never appears.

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

Without [Byline](#byline), the host shows the outcome as plain text.
After host updates, recheck wrapped forms publishing a location so the popup appears without a reconnect.

## Done

Collab calls `done` after preparing the work under **Finishing** in `COLLAB.md`.
The tool tells top-level Collab whether it queued a native **Finished** form or a close after Cleanup.
It returns cleanup notes for the final reply.

Owners and PMs can offer when their whole job is done. Maintainers offer only on request.
Collab judges whether Cullyn's message or card answer asks for Done.
The request survives idle, lane and shell results, restart notices, compaction and the Ask check.
Mail or automation replaces the request only when it wakes the session.
To request Done by mail, an overseeing Owner or PM must name `done` on the first line.
For a Maintainer, Done also checks that the sender is above it in the [reporting chain](#roles-and-model-defaults).

The first call after new input asks Collab to check for undecided suggestions, findings or choices.
Ask Cullyn with `questions` if any remain. Otherwise call `done` again.
Done reads the earlier call from the transcript, so a plugin reload doesn't repeat the check.
`/done`, Lab's **Close session…** and verified Cleanup and Double-check follow-ups skip it.

Active jobs, running lanes, compaction or pending input in the session tree block the offer.
At idle, `done/server.ts` rechecks eligibility and the completed call's `handoff: "done"` before opening the form below the reply.
The form carries `metadata.kind: "done"` and the tool reference so the phone bridge can verify the offer before marking it for Lab.

Done refuses `closed`, `research` and `archived` while a tracked copy still needs [local cleanup](#local-cleanup).
Collab still checks commits, landing, pushes and deploys under **Finishing** before offering.

The TUI highlights the recommendation.
Use the numbered choices, Enter to confirm the highlight or Esc to dismiss.
Lab marks the recommendation with a star.
Tap **Continue working** beside the split button to dismiss the offer.
Use the chevron to choose Done, Research or Archive, then tap the selected action to close.
Lab clears stale errors on the next Finished submission.

The bridge checks this order. Collab can recommend any choice except Retro:

1. **Done** (`closed`) closes completed work.
2. **Research** (`research`) closes with findings.
3. **Cleanup** (`cleanup`) asks Collab to remove only the listed leftovers and close.
4. **Double-check** (`recheck`) asks Collab to scout for unfinished work and offer again if ready.
5. **Retro** (`retro`) closes the session and requests a fresh review in `~/dotfiles`.
6. **Continue working** (`keep`) returns to message input without starting a turn.
7. **Archive** (`archived`) shelves the session.

Continue working, Esc and cancellation dismiss silently.
**Continue working** records `state: "keep"` and `wrong: true` unless Collab recommended it.
Agreement records `wrong: false`. Older outcomes lack the field.
If the latest stored outcome was wrong, the next check asks what was still open.
After dismissal, Collab needs a new request or, unless it's a Maintainer, materially updated work.
An open Finished card stays on screen through a plugin reload, and Done handles a reply sent during the reload once.
A queued offer that hasn't opened yet still expires after five seconds without a replacement plugin.
On OpenCode upgrades, check that `ctx.plugin.list().data` returns a new array only after setup finishes and that a plugin disabled by a transform error has `state.ref`.
New input can withdraw an unconfirmed offer without a Done note or an extra turn.
Withdrawal requires a new request.
The reply event, if received, must match the stored answer, and `done/settle.ts` checks that the offer still belongs to the same successful turn.
New input or a newer execution can invalidate the offer or stop remaining steps.

Cleanup and Double-check each send one note with `resume: true`.
Only Cleanup lets Collab skip the next form by calling `done` with `recommend: "closed"` in the turn it starts.
The server verifies the note against the original call and answered form at queue time and again at successful idle.
The host retains settled forms for 10 minutes.
The server skips automatic closure if proof expires or input, mail, compaction or idle intervenes.
Mail held behind the card arrives just before the note and doesn't void the tap, unless a turn already ran on it.
Even a lane or shell result after Cleanup requires a new card.
At tagging, a verified automatic close combines flags from both calls and removes duplicates.
An eligible call without proof queues an ordinary offer and inherits no flags from the original call.

Done, Research, Retro and Archive close without another turn in the source session.
Done rechecks the session and active work before tagging, preserves existing flags, then closes eligible successful direct lanes.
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

`done/resources.ts` records worktrees and scratch folders a root and its lanes used.
It watches tool events for native Gemini edits and commands as well as OpenCode tool results.
After a restart it checks the recorded message and call against the host's tool status.
Failed calls don't establish a lasting claim.
The tool result lists folders that still exist. A path alone never proves ownership.
The plugin detaches an unchanged artifact binding without deleting the artifact.
Collab handles [scratch](../skills/orchestration/done/SKILL.md#scratch) and its processes separately.

### Scratch sharing

`done/scratch.ts` saves visible session IDs, row stamps and top-level scratch folder names in `${XDG_STATE_HOME:-~/.local/state}/opencode/scratch/scratch.db`.
You can delete `scratch.db` when no check is running. The next check rebuilds it.
It drops hidden, deleted and inactive sessions.
It reuses names when the session identity, event counter, update time and message and part IDs still match.
When the counter advances it compares row IDs, update times and byte lengths before reading tool inputs again.
It always rereads recent rows and unfinished calls, and reads the whole session if the counter is missing or goes backwards.

### Local cleanup

Top-level Collab uses `cleanup` under [Local cleanup](../collab/COLLAB.md#local-cleanup).
In covered personal repos, Guard blocks raw Git and native worktree creation, including `--detach` (`-d`).
Use `cleanup` with a named branch for rehearsals, or `git archive` for read-only file checks.
Upstream clones under `~/.cache/src` are outside this policy.
Use `create` for a new branch with or without a linked checkout, or `attach` for an existing branch.
**Both actions remove the branch and checkout together on release** unless explicitly kept.
`list` shows your copies, incoming handoffs and deferred releases.
`handoff` freezes removal until the recipient accepts the same version or the sender uses `cancel`.
If the copy changes, cancel and issue a new handoff.
Use `keep` only at Cullyn's request, never to bypass an error.
`keep` and `unkeep` take `id` and `what`: `branch`, `checkout` or `both`.
A kept checkout still needs its branch. Keeping only the branch leaves the checkout to release.

**Visiting another root's checkout:** Unfinished calls, open sessions in the checkout and processes using the checkout or Git registration block removal.
For a tracked clean merged copy, past visits don't block it.
Idle lanes of the owner or a closed root can stay in the checkout.
For unique work, builds, writes and uncertain commands still count until the visiting root signs off or closes.
Active lanes in a tree that used unique work still block removal after sign-off, closure or handoff.
A completed inspection leaves no claim and clears no earlier use.

To sign off, move your sessions out of the checkout and wait for your lanes, jobs and checkout processes to finish.
In a new message, call `cleanup` with `action: "leave"` and the absolute `checkout` path.
Only the visiting root can end its own recorded use of that copy.
Owners, creators of registered older copies and pending handoff recipients cannot sign off as visitors.
`leave` removes nothing and grants no release. Later use blocks cleanup again.

`inspect` returns a `snapshot` for `release` by `id`.
**`release` can remove a merged copy immediately.** Fetch first when there's a remote.
Omit `branch` except when releasing both parts of a registered older copy.
Cleanup checks the main checkout's branch first, then `master`, `main`, `origin/master` and `origin/main` when present locally.
It doesn't fetch, push or certify delivery.
A clean copy counts as merged if a target contains its tip or matches every patch on its linear branch, including whitespace.
A conflict-free merge that adds nothing to the target tree also counts if the branch changed the tree since the merge base.
This covers squashes without treating a draft and its own revert as proof of delivery.
The snapshot records the matching ref and commit as `mergedRef` and `mergedOid`.
Removal verifies both in the Git transaction and names the target on the receipt.

After a local dotfiles landing, Publish tries to archive and remove the matching tracked copy if the publishing root owns it or its owner has closed.
Publish reports the result and recognizes a completed cleanup after a reload.
A blocker leaves the landing intact.

For unique work, pass the earlier message ID in `decision` and the full decision line verbatim in `reason`.
That line must explain the decision and name the absolute checkout path or the branch and tip.
It can come from earlier in the same turn.
Use `recommend: "cleanup"` with `preview` as a complete line in the Finished summary, unchanged.
Only `apply` in the verified Cleanup turn can remove that unchanged version.
Done alone never removes a Git copy.

**Leftover Cleanup:** Pass the Maintainer's root ID in `to` on `release` to defer a merged copy.
This records the release without removing the copy or transferring ownership. Use `cancel` to withdraw it.
The named Maintainer can `resolve` by ID as soon as the copy is free, even before the owner closes.
Done allows closing recommendations for deferred copies, pending handoffs and explicit keeps.

An active Maintainer may also `resolve` clean merged copies of closed, unheld owners without a deferral.
Under those conditions, the Maintainer may `unkeep` only after verifying that the owner added the keep because cleanup failed.
Never override a hold Cullyn requested. Leave the keep in place if its purpose is unclear.
For an unrecorded clean landing in a covered repo, `sweep` takes the absolute `repo`, local `branch` and absolute `checkout` if attached.
It archives and removes both. Dirty, unmerged, kept, protected or occupied copies cannot be swept.
An active visiting root, lane or job blocks a sweep even between checkout calls.
After a completed visit to a merged branch with its own commits, the Maintainer's sweep ignores only its current turn; jobs, queued work, active lanes and unfinished calls still block it.
On a zero-commit checkout, recorded use by any open or parked root also blocks it.

The tool checks for active use, locks, hidden index changes, sensitive paths and unknown files.
It checks protected paths inside ignored `node_modules/` and `.ruff_cache/` directories but omits those disposable directories from the archive.
It preserves recognized dependency symlinks and Python bytecode and stops on unknown ignored data.
Partial clones need review. Cleanup won't download missing objects.
Set local Git `cleanup.protect` to a branch name or `*` to exclude it.
Missing proof, an unrecognized repository layout or a competing writer can stop removal.
Leave the copy in place and report the reason.

**Older checkouts** outside the Maintainer sweep need a separate `register` call before visitors can `leave` or the owner can `inspect` and `release`.
Registration records one clean checkout without clearing visits, moving files or deleting a branch.
Only the creator's root or the root that received its release can register.
Wait until after any planned merge to register.
If the branch's merge status changes after registration, the proof no longer matches and the copy stays for review, even if you kept the branch.

The tool checks that `git worktree add -b` itself succeeded, even when other commands ran in the same shell.
It compares the call to the branch and HEAD reflogs and the birth times of the checkout, its `.git` file, Git's worktree directory and its `gitdir` file.
It refuses a switched HEAD or incomplete history.
An old path, a visit or a closed session proves no ownership.

Use the [worktree instructions](../skills/git/worktrees/SKILL.md#register-an-older-checkout) to choose the scope.
To hand off an unrecorded checkout, the creator sends `info` mail with subject `Checkout release` after the last change.
Use the absolute path and full commit ID in exactly one line: `I release PATH at FULLTIP, keep branch BRANCH.` or `I release PATH at FULLTIP and branch BRANCH.`
Only the recipient can register that copy.
Other mail from the creator in the same assistant message or later can block the handoff.
Any mail to the recipient blocks it except another exact release for a different checkout and unrelated branch.
Mail to anyone else blocks it if the subject or body names the checkout folder or branch, including inside a path.
The tool checks at registration and again before removal.
The recipient accepts by registering. The receipt quotes the whole handoff line.
Later use by the creator invalidates the handoff for unmerged work.
Only merged work qualifies after the creator closes.

For registered older checkouts, `register` and `inspect` list pending `visitors` by root and title with their hold and activity status.
Active calls or sessions in the checkout can block registration or removal without appearing in the list.
Ask each visiting root to `leave` when its work is done.
A `hidden` visitor still blocks removal without revealing the session.

If you need to close first, you can defer a **merged** copy with `release` and `to`.
Mail cannot reassign a recorded copy.
For both immediate and deferred `release`, repeat `branch` exactly if removing it and omit it if keeping it.

**Recovery and review** use the private archive beside the host database.
Run these commands from `config/opencode` with the same database as the server:

```bash
bun plugins/cleanup/cli.ts daily
bun plugins/cleanup/cli.ts review [REPO [BRANCH]]
bun plugins/cleanup/cli.ts inspect REPO BRANCH CHECKOUT
bun plugins/cleanup/cli.ts inspect REPO BRANCH FOLDER OWNER CREATION SCOPE [HANDOFF]
bun plugins/cleanup/cli.ts reconcile ARCHIVE
bun plugins/cleanup/cli.ts restore ARCHIVE DEST
```

`daily` reads creation, deferral and handoff records alongside session status.
`waiting` includes deferred copies and missed copies of closed owners, apart from explicit keeps.
It lists older paths without ownership proof separately.
At 80% disk use it lists merged archives at least 30 days old for separate duplicate review.
These are **unverified candidates**. Age and pressure never prove a duplicate.
Unique archives stay separate. No command prunes completed archives.
Use `review` to find an archive ID by absolute repository path and branch.
For a branch without a checkout, pass `-` for `CHECKOUT` in `inspect`.

The longer `inspect` checks whether an older copy qualifies **without registering or removing it**.
Use the folder name under `REPO/.worktrees`, the proposed owner's root session ID and the assistant message ID of the creation command.
For `SCOPE`, choose `checkout` to keep the branch, or `both` to check a merged branch too.
For a handoff, append the assistant message ID of the creator's outgoing mail, not the delivered letter ID.
Check `keep` and the returned proof against the intended release.
`registrable: true` means the owner can record the copy.
If `eligible` is false, the listed `visitors` still block removal.
Removal checks the visits and proof again.
A failed check leaves the copy in place.

**Restore** takes a new absolute `DEST` outside existing repositories.
It creates a detached checkout with the saved history, index and disk files, including untracked files.
Use `git log --all` there to see the saved commits, including earlier versions.
It does not reopen a session, deliver changes or update a remote.

Each project has one private Git object store. Each archive pins its own history and staged objects.
Earlier commits from rebases and amendments are recoverable when the reflogs still name them at archive time.
The archive stores disk changes separately and rebuilds unchanged files from Git.
Before removal, the tool restores the copy in private and compares it with the original.
While Git holds the refs, the tool moves the entire original checkout and registration into private quarantine alongside the archive on the same filesystem.
After saving the removal receipt on disk and in the ownership database, it deletes the quarantined checkout and registration.
The verified archive remains available by ID. Older archives can still have their original folders.

For an interruption, use the archive ID from `daily` with `reconcile`.
It can finish a receipt or put the original back at vacant paths. It never removes the branch.
If a path is occupied, leave both copies alone and restore to a fresh directory for comparison.

## Publish

Collab calls `publish` for a push or deploy that needs Cullyn's yes, every post in his name and anything that spends his money, under [Asking](../collab/COLLAB.md#asking).
One call offers a set of 1–8 `effects` in the order they run, and queues one **Publish** form per session for idle.

- **Push** and **Deploy** effects are `{ type, target, body }`, and their bodies follow the [shape below](#deploy-and-push-bodies).
  - The target is one nonblank line of at most 200 bytes.
- **Post** effects name the forge, the object and the exact text, as [Posts](#posts) lists.
- **Buy** is `{ type: "buy", target, body }` with the seller as `target` and the [body below](#buy-bodies).
  - It goes alone on a v2 card with `ask: true`.
- A body holds at most 16 KiB and an offer 64 KiB, with newlines and tabs as the only control characters.
  - The limits also cover the resolved targets and the details the server adds to a post, because his phone can't show more.

Invalid input fails instead of being trimmed or clipped, and an `execute.before` hook rejects extra properties before the tool runs.

Only a running top-level Collab can call it, and only one offer or running set can exist per session.
The form opens at idle only after the offering execution succeeds, with stored input and `{ handoff: "publish" }` metadata matching the completed local call.
Publish must be the last tool before idle or the next automatic message.
[Automatic messages](#cards-after-a-restart) leave queued and open offers in place, even through later background turns and reloads.
New input from Cullyn or a guest, a move or a deletion drops the offer and cancels an open form.
A model switch, an instruction update (a `system` message) or a compaction doesn't.

If the work is wrong or has changed, call `publish({ withdraw: true })` alone to take back the unanswered card.
This also works before the card opens and while he can still approve a closed card.
Withdrawal sends no note, uses no Go and leaves nothing for "just send it" to approve.
The session can offer a corrected set in the same turn.
If Cullyn already answered, his answer stands and approved work keeps running unless it [paused for a rebase](#paused-rebases).
If he types "just send it" while the session takes the card back, the server tells him to check for a new card.

When the server drops a card, one note names it, gives the reason and wakes the session.
His own message, `/goal`, `/skill`, `!command` or agent switch closes the card without a note, unless he also said "just send it" for that card and nothing was sent.
Closing, archiving or parking the session never sends one.

Interrupting the turn that made the offer drops it with a note, because the host records another session's interrupt the same way as his.
After an interrupted turn, the note waits for the session's next turn instead of waking it, so his Esc still stops the work.

### The offer and its answer

`publish/item.ts` binds the v2 answer to the form ID, root session and ordered items, including their Ask me settings.
Costello and Lab compute the same digest. All three repos share `publish/testdata/offers/` byte for byte.
Only the selected items run. A stale digest, duplicate or unknown pick, wrong order or `hold` alongside a pick invalidates the answer.
**Request changes** requires nonblank feedback and overrides any picks for the whole set.
Neither a change request nor **Not now** runs anything.

The server checks the stored form, the recorded answer and the offer before it saves the set.
Hiding the form leaves the whole set pending.

On the desk:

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
- **Other deploys and buys** go to the agent, which acts once and calls `publish({ report: { item, outcome, note } })`.
  - The result marks them as reported, since the server didn't check them.

The buy message tells the agent what to check before paying and what to do after an interruption.

A failure or an unclear outcome stops the set, and nothing after it runs.
After a restart, the server checks effects it started itself instead of repeating them.
One note then gives each item's outcome and exact target, and its `metadata.decisions` lists `approved`, `hold` or `changes` per item for the [Ask check](#question).
Every approval works once, so anything held back, failed or not reached needs a new offer.

The set saves each note it owes, with a fixed message ID, before sending it, so a repeat can't arrive twice.
A note that didn't arrive is sent again when the session next goes idle and after a restart, and the session can't offer another set until it has.
If the session is closed or deleted, a desktop alert gives him the result instead.
A deleted session's set is removed only after that alert goes out.

If a buy reached the agent but has no report, the first server restart ends the approval and sends the agent just one reminder to look for the order, never to pay again on that card.
A parked or closed session gets the reminder without waking up.
A plugin reload sends none.

OpenCode keeps an answered form only in memory, so accepting an answer doesn't mean it's saved.
The read-only `taken({ sessionID, formID })` RPC in `publish` and `workflow` returns `saved`, `open` while an answer could still be saved, or `lost`.
Costello and the desk card count an answer as given only once it's `saved`.

The phone gets progress through `publish.live` and `changed`, limiting each item's note to one line of 300 characters.
Notes for approved sets carry the states in `metadata.items`.

### Local landings

When a change in `~/dotfiles` needs approval to land, the local deploy target is `~/dotfiles master (OpenCode plugins)`.
It accepts changes to OpenCode plugin code and branches where every commit touches only `.md` or `.markdown` files.
If you're pushing too, put the push after the landing in the same set.

Landing cards from any number of sessions can be open at once, and he can answer them in any order.
His yes covers the commits on the card: their order, messages, authors, and the lines they add and remove.
It doesn't cover which master commit they sit on or the text around those lines, so a card stays open when master moves.
If the topic branch moves, the card goes away and a note tells the session.

`publish/landing.ts` lands one approved change at a time, in no guaranteed order.
It first checks that every approved commit follows the one before it and changes something, so a merge or empty commit lands nothing.
If master is still at the card's base, it fast-forwards to the approved tip.
If master has moved forward, the server does this instead:

1. `publish/replay.ts` cherry-picks the approved commits onto master in a temporary checkout under `~/.cache/opencode-landing`.
2. It compares each commit's message, author and diff with the approved one.
   - The same lines must change in the same files, in the same order.
   - If the three lines on either side of a change differ, the change still lands, and the note names the file.
   - In such a file, Git's heading for each hunk must also match, which is usually the top-level function.
   - Git's headings miss Markdown sections, JSON keys and nested functions.
     If master swaps two that look alike, a line can land in the wrong one.
3. It runs two checks in the checkout's `config/opencode`, in this order:
   - `bun node_modules/typescript/bin/tsc -p .` gets 1 minute.
   - `bun test --timeout=30000 plugins` gets 4 minutes, and one more try if it fails.
4. It saves the new tip in the set.

For either fast-forward, Git locks master at the expected commit before changing the index or files.
If another Git process holds the index or a ref, Publish releases its locks and waits briefly before retrying.
If another commit got there first, Publish starts over, at most three times.
While `git update-ref` holds the lock, `git merge --ff-only` updates the live index and files against a temporary detached `HEAD`.
Only then does the transaction move master.

Each test gets 30 seconds, because a busy machine can push one past Bun's default of 5.
If only the second test run passes, the note names the test that failed in the first.

When master moves forward, a replay can [pause for a mechanical rebase](#paused-rebases).
A rewritten master, a moved topic or a Git refusal to overwrite local changes, including untracked and ignored files, ends the landing instead.
The note gives the cause, and the change needs a new offer.
When it lands, the note names the approved commit and the one on master.
A replayed commit has a new ID, so the topic branch's own tip isn't on master.

A non-force push later in the same set follows a clean replay if it names the approved tip and goes to `master` on a remote of `~/dotfiles`.
It sends the commit that landed, even if master has moved again, and its note names both commits.
Right before that push, the server reads the remote's master, which must already have the commit the replay sits on.
That way the push adds only the replayed commits.
Nothing is pushed if the remote lacks that commit, if the server can't tell, or if the remote's master moves during the push.
When the server can tell which other commits the push would have sent, the note names up to five.
After a [paused rebase](#paused-rebases), only a matching push to `origin master` can follow it.

A plan's Go covers the same replay as a tap, even if master moved forward before the offer.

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

### Paused rebases

If master advances after approval, Publish can pause a local dotfiles landing or a [cogikyo push that follows master](#approved-pushes).
It pauses only if a cherry-pick conflicts or becomes empty, the replay changes different lines, or the isolated build or tests fail.
The item stays `started` and later items wait.
Sensitive and force pushes, other deploys, buys, posts and guest-limited sessions never qualify.
Any guest message in the session's history rules out reuse.

1. Rebase the approved work onto the master commit in the note or a newer master.
   Keep the same topic branch for a local landing.
2. Resolve only mechanical conflicts, including generated files and hashes, and rerun the checks.
   If behavior or risk changes, abandon the pause with `publish({ withdraw: true })` and offer the changed work for fresh approval.
3. Call `publish({ rebase: { item, tip, summary } })` alone with the item ID, full lowercase commit ID and one line explaining the resolution.
   Publish finds the base itself. Don't merge, push or report the result yourself.

The first pause starts a **30-minute** window for **three submissions**, including rejected attempts.
If master moves again, a new pause keeps the original approval, deadline and attempt count.
Stop, a move, an archive, guest input or expiry ends a pause without waking the session.

**Passing tests alone never prove equivalence.**
Publish compares each submission with the original approved commits, including files touched and reverted along the way.

- The commits must form a nonempty straight line, with at most one more commit than the original.
- Markdown-only approvals cover only regular, non-executable Markdown files.
- New paths are out of scope except for `config/opencode/bun.lock` or `cmds/go.sum`.
  A lockfile change needs an approved manifest patch and a change on master to that manifest or lockfile.
  It may combine entries but can't change unrelated versions, URLs or hashes.
- For `AGENTS.md`, `package.json`, `go.mod` and `flake.nix`, Publish checks exact contents and file modes against Git's merge, including intermediate edits.
  The same rule protects OpenCode's `opencode.json`, `plugins/commons/rules.json`, `rules.test.ts` beside it and the dotfiles pre-push hook.
  If the merge conflicts, a protected file touched by both sides needs fresh approval.
- Binary changes must match the approved patches commit by commit.
- A local landing must pass the [privacy check](../../git/hooks/pre-push) over the rebased commits.

Publish can skip model review only when the file set matches and the submitted tree equals Git's clean merge of the approved tip onto the new base.
Each file must change in just one submitted commit, or every intermediate tree must also match in order.
Otherwise `git range-diff` must fit in 400 lines and 24 KiB.
Gemini Neon reviews the approved brief, intervening master history, range and net changes, and the agent's explanation as untrusted data.
Only a clear mechanical verdict passes. A rejection, malformed answer, provider failure or 45-second timeout blocks the submission.

Publish then runs the isolated checks even if master hasn't moved again or only docs changed.
If they fail while master still matches the submitted base, the set ends.
The result names both tips and summarizes the difference.
A matching non-force push to `~/dotfiles origin master` in the same set sends the landed tip only if the remote already has its base.

After a restart, an interrupted submission returns to the pause if Publish hadn't saved a tip for landing or pushing and an attempt remains.
A restart during the third submission before that save ends the set.
Once it has saved that tip, Publish checks the result without repeating the operation.

### Posts

A post names the `forge` host, `repo` and `operation`, plus only the fields that operation takes, and `publish/post.ts` lists them.
It covers creating, editing and commenting on issues and PRs, PR reviews, and releases for a tag that already exists.

Before the card opens, the server reads the forge and puts what matters above the text: the account, who can see it, the issue or PR, and a PR's commits, a review's verdict or a release's tag.
It refuses a new post whose exact text is already there.

Once approved, the server reads the forge again and sends nothing if any of that changed.
It calls `gh api` for GitHub and `gt api` for Gitea with fixed arguments and the approved text on stdin, so no file or shell string can change it.
If the reply is lost, it looks for the post, and an unclear result counts as spent.
[Guard](#guard) refuses every other way of posting that it can see.

### Approving the open set in chat

If Cullyn clearly says to ship the whole set now, Collab calls `publish({ yes: "<his whole message verbatim>" })` alone in that turn.
He can discuss something else in the same message.
Collab judges intent from the whole message and its context.
A question alone, a quote, a condition, a partial yes, a reservation, a hold or an unclear target gives no approval.

The server checks who spoke, what he saw and whether the offer still matches.
It accepts one direct, plain-text steer for a confirmed open set of ordinary pushes and deploys only.
It excludes sensitive and force pushes, posts, buys, queued messages and guest sessions.
Use the card to hold back items or request changes.

The composer binds the message to the whole card with its form ID and digest in `metadata.post`.
Lab must also send a `seen_at` later than the opening.
The marker alone approves nothing, and an older client that omits it sends ordinary chat.
The message closes the card as usual.
Publish checks the whole stored message against the steer, rejects newer input, then repeats the same target and commit checks as the shortcut below.
The link expires ten minutes after submission, not ten minutes after the page loaded.
A reload, withdrawal, replacement or new card breaks the link.

### Just send it

The message "just send it" approves every push and deploy in the session's last offer, in any case and with an optional final period or exclamation mark.
It has to be sent now, because a queued message approves nothing.
Attachments, automations and mail never count. Other wording needs [Collab to confirm intent](#approving-the-open-set-in-chat).

**For ordinary pushes and deploys from Lab**, the check depends on what the page showed when he sent the words:

- If Lab names a card, its form ID and digest must match the latest offer, even if the card has since closed.
- With no card on the page, the latest offer must predate the page's snapshot (`metadata.seen_at`), even if its card never opened.
- If Lab couldn't read the cards, the words approve nothing.

At home, the words normally work whether the card is open, never opened or is already gone.
After a withdrawal, the words approve nothing at home or in Lab until the session opens another Publish card.

**Some offers need more than the words:**

- Only **Buy** on the card approves spending. Neither chat nor holding a row in Lab's session list counts.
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
That covers a card closed by his own message and an offer that never opened, even if the offering turn failed.
The server marks the saved offer with `until`, and a later offer replaces it.
It keeps nothing if he answered or dismissed the card, the session withdrew it, the offer changed while the card was open or the card couldn't be closed.

If the offer no longer fits when he types the words, nothing runs and a note tells the session why.

**These end the offer:**

- He hit Stop after it, or the turn that made it was interrupted.
- A guest sent a message in the session.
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

An unchanged Publish card keeps its form ID through a plugin reload.
Publish checks and handles a reply sent during the reload once all plugins finish loading.
Queued offers still get five seconds for handoff. If no plugin takes over an open card, the server cancels the form and keeps the saved offer as it would on restart.

After a restart, crash or `/reload`, an unanswered card comes back once with the same content.
It gets a new form ID, because Ganglia ignores an ID it has already seen answered.
Some folder must load first; that folder's plugin then loads the others with saved offers.
If the session is working by then, the card opens when that turn ends.

The saved copy is only compared, never run.
The server repeats the offer checks, and the card returns only if all of these still hold:

- The session's stored call has the same input, and no other tool ran after it before the turn ended or an automatic message arrived.
- The push targets, including the commit a force push replaces, and the posts' forge state are the same.
- A local landing's topic branch is still at the offered commit, and master still contains its base.
- The execution that made the offer succeeded.
- The session hasn't moved since the offer, and no move is waiting.
- The session has no newer input from Cullyn, which means what `humanInput` in `sessions/hold.ts` defines, a skill, a `!command`, an agent switch or a new `/goal`.
  - `/goal resume` doesn't count, because its message looks the same as the goal's automatic rounds.

Automatic messages never close or replace a fresh or restored card, before or after it opens.
Automatic messages include a child's result, mail, an Ask check, an automation, an answer to another card and the host's restart notice.
The turn they start can use tools, fail or be interrupted, and Cullyn can answer the card while it runs.
A new offer has to wait until he answers, the session [withdraws the offer](#publish) or the card closes.

If the server stops after he answers but before the set is saved, nothing runs and the card comes back unanswered.
If a plugin reload interrupts a withdrawal, the card comes back unless the server confirms it was cancelled or it never opened.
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

**Undoing buy support:** undo dotfiles first, after all buy cards close and every approved buy has a result.
For the rest, see [Going back](https://github.com/cogikyo/cogikyo/blob/master/docs/bridge-contract.md#versioned-offers) under **Versioned offers** in the bridge contract.

### Buy bodies

Lab stores the whole card. Leave out card numbers, keys and street addresses.
Publish rejects invisible characters anywhere on the card and checks only `Pays:` for a card number.
Give prices with a currency symbol and two decimals. `Price` includes tax and shipping.

```text
Buy: <item, 1–40 characters>
<one or two sentences on one line, up to 144 characters>

Price: <maximum total now, such as $11.17>
Renews: <No, $11.17 a year or $20.00 every 3 months, up to 40 characters>
Pays: <account or card on file, up to 60 characters>

Details:
<exact page, cart or command, then optional background>
```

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
- **Package** is anything else, such as a preview, a tool, a library or a local landing.

The rest of the shape follows these rules:

- A local landing puts its `master <OID>` and `<topic> <OID>` lines directly before the type.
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
- The **commit** is the approved tip, as 40 lowercase hex characters, and exists in that repo.
  - After a replayed landing, the branch gets [the commit that landed](#local-landings) instead.
  - A push to `~/cogikyo` can [follow master](#approved-pushes).
- The word `force` marks a force push.
  - Its first risk must be `Force push: replaces <branch> on <remote> and can drop commits there`.
  - It needs the branch's remote-tracking ref, which names the commit it replaces.

For a non-force push to `origin/master` in `~/cogikyo`, include this exact **Steps** bullet:

```text
- If other work lands first, the same change goes on top of it
```

Include it even for a plan's Go or a push followed by an install.
Omit it for other pushes or if a later item names the commit.
The first seven or more hex digits count as a name.
Also omit it unless the tip shares one base with the local `origin/master` and adds a straight line of one or more nonempty commits.

Use the single parser in `publish/offer.ts`. It validates new bodies before queuing and names the first bad section.
Stored bodies that don't match the current format still display verbatim.
The terminal shows the type, name, context, target, Steps and Risks, and **Details** opens the push line or any local revision lines.

### Approved pushes

Before `publish` queues a push, `prepare` in `guard/push.ts` checks its [push line](#deploy-and-push-bodies) against the local repo without contacting the remote.
If a check fails, the call returns the reason, in Git's own words when Git failed, and no form opens.
A push can be offered only from a local session, and a set can't list two pushes to the same branch of one remote.

For an SSH or HTTPS push to `cogikyo/dotfiles` on any host, Publish runs [the privacy check](../../git/hooks/pre-push) before it offers the card.
It checks the proposed tip even when the same card would land it first.
It runs no other hooks and skips this check when it revalidates the card.
The hook skips history reachable from the destination's known tip or its direct remote-tracking refs.
It ignores nested refs because a remote name can contain a slash.
With no known base it checks the whole history, so the first push to a new host can stop on old commits.

The item's target is the remote's real push URL and the full branch ref, and a URL that starts with `-` is refused.
Right before pushing, the server reads the remote again and pushes nothing if it no longer points to that URL.
The repo path is the real top level of the checkout, or the Git directory when there is no working tree.
The server pushes only the named commit or its approved replay to that ref, without tags or submodules.
A force push uses `--force-with-lease` with the commit read when it was offered, so Git rejects it if the remote branch has moved.
Force pushes always need a card.

**Following `~/cogikyo` master.** With the [step to follow master](#deploy-and-push-bodies), a tap and a plan's Go both let the server replay the approved commits.
The offer saves their common base with the local `origin/master`.
An older card or saved set without that exact step still sends the named commit.

After approval, `publish/follow.ts` reads master from the remote.
If it differs from the saved base, the server fetches it without moving a local ref.
Master must still contain the saved base.
If the approved tip already contains master, the server pushes it as is.
Otherwise the common base must be the same.

Any work can land first, even changes to the same files.
The server replays the approved commits in a temporary checkout.
It compares each message, author and diff as for a [local landing](#local-landings).
Unless only `docs/`, `skills/` or Markdown files changed on master, it runs `go build` and `go test` on all packages in `cmds/`.
Each run gets two minutes with `GOPROXY=off` and the same resource limits as [shell commands](#shell-environment).
If the tests fail, the server runs them once more and the note names the first failing test.
A conflict, a different change, a failed build or a second test failure [pauses eligible pushes](#paused-rebases) and stops the others.

It saves the new tip before pushing and checks that only the approved commits will go out.
If master moves during the push, the server starts over at most three times.
If a reload or restart interrupts preparation, Publish starts the replay and checks again on the same approval.
Once it saves the tip, a restart checks the remote against that tip without pushing again.
The next install in the set gets the commit that landed in its instructions.
The push updates `origin/master` without moving local branches or worktrees.
If a local branch still has the old tip, rebase it onto `origin/master`.

## Compact

If the original ask is finished and the session is closing, use [Done](#done) instead.
Before compacting a root that owes more work, update `~/.local/state/opencode/standing/<sessionID>.md`.
Queue compaction at a clean boundary and end the turn without starting new work.

- Set `requested: true` only for an explicit user request. It queues immediately, as do ordinary child calls.
- Otherwise finish the task, land a commit or finish a [Focus](#focus) round.
  Leave no children running, edits or repairs in flight, open questions or unanswered user messages.
- At a workflow step boundary, end and re-scope only if the plan can end there.
  Ending a root workflow at or above `target` queues compaction automatically. Withdrawing a proposal doesn't.

Unrequested root calls and workflow-end compaction recheck at turn end.
Running unclosed children, unsettled legacy questions in the turn or open question cards in the tree block them.
Closed, archived and research roots skip both paths.

`compact({ standby: true })` is for an assigned root Owner, PM or Maintainer entering standby.
The session saves the thesis, key decisions, obligations, holds and wake conditions in the standing file and gives the user the short handoff once.
Standby skips below 200K tokens. A session keeping that much context must say why.
The plugin checks the assignment, standing file and work guards at the call and again at `experimental.idle`.
At idle, it skips compaction if Question's `Ask check` flags an unresolved request or elapsed wait, regardless of hook order.
A stored workflow, unfinished goal, park, session hold, active job or pending input blocks standby.
New input or further tool use cancels the request.
Standby replaces any pending workflow-end request for that turn.
Never combine `standby` with `requested`.

### Reading context pressure

Root compaction thresholds come from per-model ladders (`floor`, `target`, `urge`) owned by `ladder()` in `compact/limits.ts`:

| Family       | Models                                  | Floor | Target | Urge |
| ------------ | --------------------------------------- | ----- | ------ | ---- |
| OpenAI Astra | `openai/*astra*` (e.g. `gpt-6.3-astra`) | 250K  | 350K   | 360K |
| 400K         | Other `openai/*`, `xai/*`, `grok-*`     | 300K  | 350K   | 375K |
| Claude       | `anthropic*` (default)                  | 300K  | 350K   | 380K |
| Gemini       | `agy/*`                                 | 400K  | 500K   | 600K |
| Small        | `cursor/*`, `neumann/*`                 | 120K  | 150K   | 165K |

`floor` admits ordinary unrequested root calls without a nudge.
In [Focus](../skills/orchestration/focus/SKILL.md), compact between rounds from 200K or the model floor, whichever is lower.
An unavailable Focus state leaves the model floor in place. Neither case changes `target` or `urge`.

At **target**, wrap up at the next clean boundary. At **urge**, take the first one after any critical deploy, migration, push or wave.
The native mid-turn auto-compaction warning appears only on `urge` for models near their host limit, not on Gemini.
A user's decline holds until the `urge` nudge, which asks once more instead of compacting.
Outside Focus, commit finished work and queue compaction without asking.

Nudges are advisory. Don't mention or acknowledge them.
Only a successful turn at the owning location arms a nudge on the next incoming user message.
Each stronger tier can appear once per compaction, even across model changes; crossing both gives only `urge`.
It stays on that message to protect the cache and never starts a turn.

After each step with stored prompt tokens, the reading counts input, output, reasoning, cache reads and cache writes.
The gauge, footer, workflow headroom, Sessions, Lanes and Byline share the same scale:

- **Roots:** 100% is the model's `target`, not the host limit.
- **Lanes:** no nudges. The scale is the smaller of the input and context limits minus `compaction.buffer`.
  The plugin reads the config beside the plugins, so a project override can differ.
  A missing config location means no configured buffer; other config errors show a toast.

Native auto-compaction can still come first (375K on Astra, 407K on Claude).
The selected model sets the scale, falling back to the latest reply's model.
After a switch the count stays with that reply until the new model answers.

Readings belong to requests, not history. They follow the step's tool results and survive result clearing.
`compact/reading.ts` replays the same text from plugin storage or shared process memory, never backfills, and clears readings on compaction or deletion.
Startup also removes unloaded sessions' readings after seven days of inactivity or deletion.

### Recovering from a checkpoint

Every root compaction stores a script-built checkpoint with no model call or kept tail.
This applies to `compact`, workflow end, deliberate [parking](#parking), the user's `/compact`, and native auto-compaction.
Its first line names the session ID and directs Collab to the [`recommended` skill](../skills/orchestration/recommended/SKILL.md), which owns recovery, only after release if parked; standby skips it.
Child sessions keep model summaries and delegate-scope instructions.
Keep `compaction.background` off in `opencode.json`: our hook's `keepID: null` would drop messages sent while OpenCode writes a background summary.

`compact/history.ts` starts from the newest usable checkpoint and reads only the messages after it.
It skips model summaries, failed checkpoints and checkpoints with unavailable history.
Without a usable checkpoint it reads from session start.

The boundary is the last successfully ended workflow, else session start.
Check **Boundary** and **Last reply** for unreported work.
**Unfinished turn** points to later tool activity even across a workflow end, within 3,000 characters.
Use the message ID, part index and sequence to recover [history](#session-history).

The checkpoint includes workflow, lane, Git and worktree state, active and paused automations, and mail.
It omits hidden reasoning, raw tool output, automation prompts, scripts and arguments.
It quotes user words and answers newest first, including typed Workflow, Publish and Park feedback but not bare dismissals or card instructions.
Prompts from another session stay in order as `<session-prompt>` with the sender's ID. They grant no approval.
**User words** gets 64,000 characters and **Older user words** gets another 6,000, regardless of the size of the other sections.
Check omission and clip markers, `Unavailable` sections and the recovery command for pasted images: the checkpoint doesn't carry images.

**Standing** quotes the session's own notes with their write time, clipped after 16,000 characters.
They approve nothing and yield to the user's words.
**Open mail** covers up to 12 letters; **Mail since** starts at the last standing-file write, previous compaction or session start, in that order.
It uses send time for outgoing letters and delivery time for incoming ones.
Both lists omit bodies and `REFUSALS` peers. Closed peers can still appear in history.
Look for dropped-row counts: mail gets 6,000 characters and automations get 4,000.
Treat history as context, not open asks or approval, and carry promises, holds and decisions into the next handoff.

As an ordinary manual root compaction starts, the plugin queues one follow-up in OpenCode's inbox before building the checkpoint.
It survives a plugin reload or restart, even if compaction fails.
New input can arrive with it and takes priority. After Stop the follow-up waits for the next turn.
A park or standby request that arrives after the follow-up can cost one extra turn.

Parked roots, `msg_park_` and `msg_standby_` requests get no follow-up. Automatic compaction continues its own turn.
After standby, the next activation reads the listed mail, then handles the new input from the saved handoff.

`compact/park.ts` requests a quiet checkpoint at successful idle for a deliberate park, including one set by PM.
It bypasses size thresholds but skips a staged undo, open forms or permissions, pending inbox items, active descendants and background jobs.
It checks again at the next quiet model idle while the hold stands, using one compaction ID per park.
The checkpoint saves the park alongside standing notes, mail and workflow state, without pausing dispatch or closing lanes.
Work waits and automatic quota recovery do not request checkpoints.

## Focus

**Auto is the default.** Choose **Lock in** on a [workflow card](#workflow) to make the decisions in Focus for that run.
To leave Focus for the rest of the run, use `<leader>z`, `/focus` or **Exit Focus** in the palette.
The plan keeps its stake and checks.
Sessions never inherit Focus from the sessions they report to.

**Outside workflows**, an assigned Owner can use `focus({ on: true })` for a difficult discussion with Cullyn.
The Owner calls `focus({ on: false })` before routine work or handoff.
`focus/discussion.ts` ties this to Cullyn's first message or question answer in that root's active turn, in server memory only.
Follow-ups, mail and notices leave it on. Notices alone can't start it.
Idle, interruption, compaction, a move, a hold, loss of the role or a workflow start ends it.
Finishing a plan never restores the discussion.
Neither mode changes `/goal`, releases a hold or transfers an outstanding decision to an agent.

Focus lasts from **Lock in** until Cullyn leaves it, the plan stops or ends, or every step is settled.
When its last step turns Focus off, Workflow adds a line to the thread.
`workflow/review.ts` reads plans straight from Workflow's store, without its queue, because Workflow checks Focus while handling a change.
Exits and Owner switches use the same per-root queue as workflow writes.

`focus/server.ts` saves an exit in plugin KV `root/<root>` as `{ on: false, at, plan, formID }`.
`at` is the exit time and `plan` is the Focus start time, both in UTC.
`formID` is the run's approval ID, which a change keeps.
An exit stops counting with its run, and the next workflow event removes it.
On load, Focus clears old standing on and off settings and keeps older exits that identify their run by start time alone.
An unreadable record makes its root unavailable.

The next primary request reflects the change, without writing a history entry.
Roots see the start time when on and must follow the Focus skill.
Direct `verify/decide` children get only the state because they can't ask Cullyn.
Other children normally get nothing. A failed lookup can send them the unavailable notice too.
**Treat unavailable as on.** Look for `focus: context failed`.

On [Claude](#anthropic), the line moves into the first user message with the other non-core system text.
[COLLAB.md's Boundaries](../collab/COLLAB.md#boundaries) own what the line authorizes; permissions are unchanged.

The TUI shows a magnifying glass while Focus is on.
Typed text and the queue icon take priority.
While the project loads, the TUI retries silently every two seconds.
`focus.states` batches up to 100 roots. The TUI asks for `includeFormID: true` so an exit names the run it showed.
`focus.set` accepts only `on: false` with the root and that run's `formID`.
An old Lab switch sends no ID, so either direction fails with HTTP 400.
`focus.changed` reports changes for each root.

## Usage

Left-click a provider heading in a root sidebar to refresh it.
The sidebar hides accounts that `usage_status` calls `inactive` until they're active again.
`usage_status` only reads the local cache. The server polls once a minute, subject to provider intervals and backoff.
Right-click to toggle **[overclock](#overclock)**. It never bypasses a hard cap or the [OpenAI guard](#openai-guard).

### Reading the windows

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
Any usable `G` reading counts for [lane admission](#admission-and-failover).

Gemini's `C` row shows the Colab balance and hourly rate from `skills/domains/colab/job.sh colab usage`.
It saves the balance and any known total in `${XDG_STATE_HOME:-~/.local/state}/opencode/usage-colab.json`.
A rise of at least 100 units sets the monthly total to the new balance.
Without a known total, Colab shows the unit balance but no percentage.
Its separate cache keeps units out of Gemini lane admission.
Left-clicking Gemini refreshes both. A failed Colab read shows `--` with a note.

Cursor exchanges the bridge's API key at `~/.local/share/dotfiles/cursor-api-key` for a dashboard token and shows `no auth` only when that file is missing.

Caches are `${XDG_CACHE_HOME:-~/.cache}/opencode/usage-sidebar/<provider>.json`.
Locks are `${XDG_RUNTIME_DIR}/opencode/usage-sidebar-<provider>.lock`, or `/tmp/opencode-<uid>/usage-sidebar-<provider>.lock` without that variable.
A lock is stale once its owning process has exited, or after 10 minutes as a backstop for pid reuse; release removes it only while it still holds its owner's token.
Taking over a dead owner's lock is not atomic, so two processes that try within a few milliseconds of each other can both fetch, which costs one duplicate request.

### Pace and forecasts

The pace tick is orange at or below linear pace, the error color above it and muted without data.
The shaded extension estimates usage at reset.
Hover the countdown or reset time to see when the window will run out and how early, or how much quota should remain at reset.
Rows without a projection or a separate countdown don't change on hover.
The heading shows the daily rate only for a projected `W` window. The cache and RPC use an hourly rate.

- **Rate colors** compare the unrounded daily rate with a six-day target (about 16.7%/day).
  Below 0.8× is muted, 0.8–1.1× green, above 1.1× yellow and above 1.5× red.
  Overclock mutes high rates without changing forecasts or hover colors.
- **Hover colors** measure hours to either side of reset, regardless of period.
  More than 12 hours late or no burn is blue; within 12 hours is green.
  More than 12 hours early is yellow, from 24 red and from 48 pink.
- **`usage_status`** reports `out` for exhaustion before reset, `spare` below 80% at reset, otherwise `track`.
  Exactly 100% at reset isn't early. A window already full gets no projection.

Timeouts keep the last reading until stale.
On stale data or other errors, `usage_status` shows `remaining=?` without a forecast, even if the sidebar still shows one.
The sidebar keeps its last projection until the next successful refresh or reset.
`burn=?` means no estimate for an otherwise eligible window.

**Why a projection is missing or changed**

Periods come from the adapter, not the label: at most 366 days or a calendar month.
An invalid OpenAI `limit_window_seconds` or an ambiguous monthly start (reset on the last day of a shorter month) prevents a pace tick, log and projection.
Windows under a day get only a tick. The tick appears after 10% of the window.

History under `history/<provider>.json` in the cache is keyed by label and period and written under the provider lock.
A drop of at least two percentage points since the last fetch or a reset shift over five minutes starts a new segment.
Smaller dips count as zero if net consumption falls. Read errors other than a missing file skip logging and projection; malformed data starts over.

Burn uses the trailing seventh of the period (`recent`).
With less than half that history, it averages from the last qualifying drop (`drop`) or from zero at window start (`reset`).
That estimate waits for 10% of the period from its base. The forecast always uses the window's own reset.

### Banked resets

An overclocked provider with banked usage resets gets an `R` row: the count per kind and the time to the soonest expiry.
`usage_status` lists each unexpired held reset's kind and expiry whether or not the provider is overclocked, and shows `none` when every reset has expired.

Anthropic reads `cedar_ember` from its usage request with `cedar_ember=1&skip_spend=1`, sent as `claude-cli/<version>` from `claude --version`.
Any other User-Agent gets a `surface`-ineligible answer, which the row shows as `unread: surface` instead of zero.
A grant that gives back the weekly limit is a Fable reset; every other grant is a full reset.
OpenAI counts `available_count` from `wham/usage` and reads expiries from `wham/rate-limit-reset-credits` when that count changes, a cached expiry has passed, or the last read is over an hour old.

`Cursor [Trend]` calls `ListSandBankedResets` with the team ID from `GetTeams`.
With no team it omits the header, and with several teams it reports `unread`.
`xAI [Cogikyo]` reads the personal Grok Bot account's count and known expiries from the `x` pool's usage summary.
A closed app or an unavailable summary shows `unread`.
The plugin skips Gemini because `agy usage --json` doesn't report banked resets.

The plugin never redeems resets, since redeeming spends one for good.
`bun run check` runs `usage/readonly.ts`, which scans the whole text of each `usage/` file and ignores case.
It fails when a file names a redeem route, an offer-flow query flag, or `curl` or `wget`.
It also fails on a `POST`, `PUT`, `PATCH`, or `DELETE` string, or on a `method` option that is not a literal GET.
Cursor's dashboard reads are Connect RPC POSTs, so only `cursor.ts` may POST.

### Overclock

Overclock tells agents to spend a provider's usage hard.
It is off by default, and only Cullyn turns it on or off; banked resets and quota windows never change it.
Right-click a provider heading to flip it, and the choice holds across refreshes, restarts and resets until he changes it.
`OpenAI [Trend]` and `OpenAI [Cogikyo]` have separate toggles.
Colab sets `overclock: false`, so it omits overclock state and ignores right-clicks.
The flame marks an overclocked provider. The active account's name stays orange.

Only the server writes the choice, through `overclock` in the TUI and `setOverclock` in Lab.
`overclock/<provider>.json` in the cache holds `{ "on": true }` until disabled.
Legacy `until` values expire. Missing, invalid or unreadable files mean off.
`usage_status` reports the setting per provider.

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

On **Auto**, the guard ranks connected logins on a new session's first primary request by weekly pace using cached and live readings for the matching account IDs.
Title tokens and an empty assistant message from a retry do not count as prior work.
After an accepted primary request, the guard saves the account ID in plugin storage under `account/<sessionID>` without changing the active connection for pacing.
For an event stream it waits for `response.completed` or `response.incomplete`, since a quota error can arrive after HTTP 200.
Later requests use that login, primary failover updates the saved choice, and deleting the session removes it.
Sessions with prior history and no saved choice keep using `ChatGPT-Account-Id`, or the active connection when the header is absent.

An [OpenAI account pin](#default-model) puts that login first, even when the saved or active login is different.
If the preferred login is unavailable or the guard blocks it, the guard tries the other login under the same checks.
Neither path changes the active connection or the session's saved login while pinned.
Releasing the pin restores Auto, including any saved login.
If a preference lookup fails, the guard logs a warning and keeps any pin it already knows for this turn.
Without a known preference it uses the saved login or request header without saving a new choice or activating another login.

The emergency file `${XDG_STATE_HOME:-~/.local/state}/opencode/openai-cogikyo-first` puts Cogikyo first for all sessions, including lanes.
Installing the plugin or applying a plain `openai` default leaves that switch in effect.
The switch still works if the session lookup fails, and failover can activate the other login.
The first successful OpenAI pin retires the switch without deleting the file.
After that, neither Auto nor a different model brings it back.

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
On Auto the guard activates a replacement only when leaving a closed login.
It always sets both the bearer token and account header from the same login.
With no usable login, it returns a local quota error for [recovery](#quota-recovery).

Server locations share each window's highest reading and its matching reset time.
A reset time that moves forward by at least 10 minutes starts a new window, so a banked reset can lower usage immediately.
Otherwise the guard ignores lower readings and earlier windows, and an undated reading cannot replace a dated one.
After 10 minutes without confirmation of the high, the guard takes the usage and reset time together from the next fresh, complete live poll that gives both.

The 99% and 100% rules still apply when a reading gives a conflicting reset time or none at all.
A conflicting stop expires at its own reset.
To lift a stop early, a fresh, complete live poll sent after the stop must show a refill or correct the reading after 10 minutes without confirmation.
A refill must move the reset at least 10 minutes past both dates in a conflict.
If the stop has no reset time, only the 10-minute correction can clear it.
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

Read [account state and login](anthropic/README.md) before changing authentication.
`ctrl+m` cycles Opus, Astra and Neon at `xhigh` in `sessions/picks.ts` order.
From any other model it selects Opus.
Each target must be a favorite, including on the selected Claude account.
The TUI steps through favorites, adding each step to recent models. An error names a missing favorite.

- **Home:** `ctrl+m` ranks Cogikyo and Cullyn by [weekly pace](#admission-and-failover).
- **In a session:** `ctrl+m` and the session model picker prefer fresh usage and the soonest weekly reset.
  The picker considers accounts listing the selected model and variant.
- Both controls fall back to Trend when both main accounts are capped.
  If all three are capped, `ctrl+m` picks the first to reopen and warns.

On a main session's first turn, automatic placement prefers Cogikyo and Cullyn for the agent default, config default or unpinned model inherited through `session_create`.
It keeps the model and variant, requires both to be listed and skips sessions with a recorded switch before the first prompt.
See [Default model](#default-model) for Dashboard overrides.

The [account hook](anthropic/README.md#credential-refresh) shares one renewal timer per account across locations.
It runs the Claude CLI 4½ minutes before expiry and checks failing logins on disk every minute.
Terminal errors stop retries until the login changes.
The log includes exit details and redacted excerpts.

On a cap or credential failure, roots try the other main account before Trend.
A main root can use Trend without saving it as the session model and returns to a usable main account on the next request.
Even a root with a [model pin](#default-model) can use another account without changing its saved model.
Children and explicit Trend roots can also [fail over](anthropic/README.md#usage-caps-and-failover) on credential errors.

### When prompt changes take effect

`anthropic/claude-auth/transforms.js` moves non-core system text to the first user message and keeps its cache breakpoint when fewer than four other breakpoints remain.
Caches last 1 hour for root sessions and for `build/general`, `build/scribe`, and `build/owner` children, and 5 minutes for other children.
Every breakpoint in a request gets the same lifetime, because Anthropic rejects a 1-hour breakpoint that follows a 5-minute one.

**Tool code and permissions** apply when a tool runs.
A warm session keeps the agent prompt, tool definitions (including the subagent roster) and [Collab model block](#collab-model-files) from its last cold request.
Edits to `COLLAB.md`, `ROUTING.md`, family rules, agent bodies and descriptions, tool descriptions and subagent visibility wait for a cold point.
Role files remain live.

The last kept primary request must be younger than the cache lifetime and match the account, wire model, agent, first user message and ordered tool names and input schemas.
Adding, removing or reshaping tools or compacting breaks that match. Rewording a tool description doesn't.
Only a primary 2xx keeps text and renews the window from send time. Late responses never replace newer copies.
Compaction and generation reuse warm copies without keeping them; titles are untouched.
[Account failover](anthropic/README.md#usage-caps-and-failover) is cold and a saved switch writes the new cache twice.

`anthropic/freeze.ts` matches the agent's exact `system` entry.
Deleting it while warm costs a write because there's no entry to replace.
Keep the tagged model block or `slot` in place until the kept copy is substituted or removed, even if another plugin adds text.
Strip the placeholder before sending. Compaction and generation never carry it or the model block.
Only the winning primary attempt reports the files it sent.

Plugin storage keeps text under `held/<sessionID>` and times under `warm/<sessionID>` across reloads and restarts.
On `anthropic: held text storage failed`, sessions without a copy in memory send current text.
Use `anthropic: prompt refreshed` for the reason and changed sections, and `anthropic: agent prompt not in request` for a missing match.

### Clearing and cache loss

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
Usage and compaction thresholds reflect the size **after** clearing.
Check `anthropic: tool results cleared` for the active trigger; V2 discards `applied_edits`.

`anthropic: prefix loss` means the cache read was below half of the previous primary prompt total less newly cleared tokens, with at least 10K expected.
Compare accounts, time between sends, dropped thinking and changed section hashes.
`collab-model` is separate from host `instructions`. Fingerprints never log prompt text.
Comparisons survive reloads, not server restarts.
`anthropic: thinking dropped` gives reasons and `anthropic: usage` separates reads and both write lifetimes.
`stopped=true` means the counts cover only the stream before interruption.

## agy

`agy/server.ts` adds the `agy` provider, which runs Google's `agy` agent over ACP under the lane's assigned OpenCode agent rules.
It needs `agy` from the AUR package `antigravity-cli`, signed in on a paid Google AI subscription, and `bun` on PATH for its hook and bridge shim.
`opencode.json` must allow `agy` in its `provider.use` policies, which deny every provider they don't name.
The plugin lists no models; config declares each model with its `effort` variants, and [ROUTING.md](../collab/ROUTING.md#models) says when to use them.
Each turn starts `agy acp` in the lane's session folder, bridging allowed OpenCode tools over MCP.

The lane gets its agent prompt and OpenCode's `AGENTS.md` instructions through `session/resume` with `systemPrompt.append`.
Without that capability the turn fails. Mid-session rule updates arrive in turn text and can be lost in replay.
Ignore `agy`'s reopening notice claiming a server restart stopped every subagent and job.
The plugin puts standalone `agy` commands such as `/goal` and `/plan` in backticks so the CLI doesn't run them.

`agy/cli.ts` strips `GOOGLE_`, `GEMINI_`, `GCLOUD_`, `CLOUDSDK_`, and `AGY_` variables, and a turn fails unless the agent reports a paid Google AI plan: Plus, Pro, or Ultra.
The agent reports no plan when Google's plan request fails; OpenCode then retries the turn up to 3 times, each in a new `agy` process, and no model runs until a paid plan is confirmed.
`usage/agy.ts` reads the shared 5-hour and weekly windows from `agy usage --json`, and a lane launch fails and lists open pools when either window is capped.
It signs in through the user's own `~/.gemini`, so healthy usage doesn't prove that turns can sign in.

After one keyring answer slower than 5 seconds, `agy` writes `antigravity-cli/cache/antigravity-keyring-unavailable` in the profile and ignores the saved login for an hour.
Turns fail with `Authentication required` while that file remains, so each start deletes it and a retry can sign in once the keyring responds.

### Stalls and retries

`agy/session.ts` pauses the silence timer for permission prompts and bridged tools.
Otherwise the limit depends on what Gemini is doing:

- **Waiting for a response:** after 90 seconds without an update, the plugin cancels and continues in the same conversation.
- **Answering:** the limit rises to 5 minutes because a long tool call can arrive all at once.
- **With `run_command` open:** 35 minutes of silence fails the turn instead of continuing it.
  A host retry can start the same command again. **Check what finished before resuming.**

OpenCode retries in a new process if five consecutive restarts finish no tool call, cancellation goes unanswered for 5 seconds or opening a conversation takes over 30 seconds.

### Counts and replay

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

### Permissions and file changes

The agent's settings live in `${XDG_STATE_HOME:-~/.local/state}/opencode/gemini/`, passed as `--gemini-dir`; the user's own `~/.gemini` is left alone.
Each start rewrites `antigravity-cli/settings.json` for strict per-call ACP permission checks and `config/hooks.json` for pre-tool checks and post-file hooks.
Copies of the plugin loaded from different checkouts share this folder and overwrite each other's hook path.
It refuses to start when the session folder, or a parent up to the repository root, holds `hooks.json`, `mcp_config.json`, `plugins.json`, or `plugins/` under `.agents`, `.agent`, `_agents`, or `_agent`, because those can run code outside OpenCode's permission checks.
A request with no session, such as a check of a parked session's mail, starts in the home folder, because the folder that loaded the plugin may be gone.

`x-opencode-agent` and `OPENCODE_AGY_OWNER` identify the caller to the gate and hook.
The plugin sets `OPENCODE_SESSION_ID` for `run_command` like an OpenCode agent shell.
Only `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task` (list, status and kill), `search_web` and bridged `mcp_opencode_*` tools are admitted.
No native subagents, interaction requests, other MCP servers or unknown tools.

Native calls need a session. The pre-tool hook applies [Guard](#guard) for every agent and returns refusals in-turn.
At approval, a fresh `--check` process repeats that review and builds permission checks from the approved input, including rewritten directories and resolved symlinks.
The gate refuses the call when that process runs past 8 seconds, exits nonzero, or returns a malformed reply.
Calls that pass both checks go through `ctx.permission.assert`, applying the lane agent's rules, session overrides, saved "always" rules, and `permission.evaluate` hooks (including guard's and Gemini's git-push ask holds); `ask` rules show a native prompt.

Both native checks refuse `run_command` when guard recognizes a `git merge --ff-only` with a [Publish](#publish) marker.
For unmarked merges, `--check` returns guard's merge targets to `agy/gate.ts` in the host process.
While the session has a pending landing, the gate and OpenCode's `shell` block manual fast-forwards, cherry-picks and direct updates of `master` or `HEAD` in the main dotfiles checkout.
Linked worktrees can cherry-pick, but can't update the shared `master` ref or use `update-ref --stdin`.
For merges in other checkouts, the gate checks for the approved revision, including refs that resolve to it.
When the shell target is unclear, they also check the topic and revisions not yet on dotfiles master.
The gate refuses a match before asking for shell permission.
Publish runs the merge for an approved local landing, so no Collab runs it.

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

### Bridged tools

Each turn uses one `opencode` MCP server and a per-turn Unix socket under `bridge/` in the profile.
The shim gets a random token in its environment and must send it on the first line.
Sockets close on exit; the next turn removes dead owners' sockets.

The bridge respects request descriptions, agent and session denials and hooks such as [Mail](#mail) hiding `mail` from children.
It drops schemas Gemini can't accept rather than failing the turn.
File tools stay native; the bridge offers no `patch`. Only Collab can get `mcp_opencode_shell`.
Code Mode tools stay inside `mcp_opencode_execute` to leave room for delegation and avoid duplicating `webfetch`.
When offered, `mcp_opencode_questions` asks ordinary questions and `mcp_opencode_subagent` delegates from the caller's own session.
Gemini lanes can also manage their children through the [lanes](#lanes) tools as permitted.
Child results arrive as `<background-result>` messages.

Each bridged call must match its approved arguments exactly apart from `toolSummary`.
OpenCode runs it as an ordinary tool step, with permission checks, Guard, execution hooks, progress and declines.
Plain tool names and metadata let [Compact](#compact) and [Question](#question) recognize the rows.
The next step returns the result and any later messages, including steers, to the waiting process.
A second simultaneous call gets a retry message.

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

### Reloading a used model

The host caches each provider's SDK and language models for the server's lifetime, keyed on provider, package, and variant settings (`core/src/aisdk.ts`).
Both native checks load `agy/hook.ts`, `agy/calls.ts`, and guard from disk, so they refuse marked commands even when a cached provider's catalog lacks `mcp_opencode_shell`.
An older cached gate cannot check unmarked merges against the host's pending release, so do not use that variant for a release.
The gate and the modules it imports, `agy/calls.ts`, `agy/finish.ts`, `agy/tools.ts`, `agy/turn.ts`, and `agy/prompt.ts` included, load once per SDK, and every Gemini model with the same `effort` shares one SDK because its key leaves out the model.
Their edits reach only an `effort` that no Gemini model has used since the server started; to reload a used one, run `/restart` in the TUI.

### Known gaps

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

### File and database access

The credential gate covers recognized Claude `.credentials.json`, OpenCode `auth.json` and `service[-…].json`, Firefox profiles, and `agy`'s profile outside `antigravity-cli/brain` in shell arguments, native `read`, `write`, and `edit`, and `grep` pointed directly at a file.
Native tools also block `opencode.db` and its `-wal` and `-shm` files.
Native checks expand `~`, resolve relative paths against the session directory, and check realpaths.
Shell checks also resolve literal operands and redirect targets against the command's cwd and every literal `cd`/`chdir`/`pushd` destination, checking realpaths only for credential-like basenames; variables, globs, substitutions, and runtime-built paths are not resolved.
Credential basenames used as text can also reject when resolved against those candidate directories.
`cd` is allowed; the guard folds one leading `cd <literal path>` into `workdir` after checking that the directory exists.
It rejects `grep` and `glob` roots at or above home or inside a hidden path, and checks commit-message shape.

Shell commands and scripts may [read the OpenCode database directly](#session-history).
When a command names the live database, the guard checks its text, including inline scripts, for SQL against `credential`, `account`, `account_state`, `control_account` or `env_secret` and for reads of `machine.home-key`.
Queries may exclude the machine key with `!=`, `<>`, `NOT LIKE` or `NOT GLOB`.
The guard skips these text checks only when every command in the call handles text, as `git commit` and `rg` do.
It still refuses direct attempts to copy, dump, move or overwrite the database.
It does not inspect saved scripts or resolve runtime-built paths.

### Shell and deletion checks

Every agent runs the same unified shell `inspect()` checks in `guard/policy.ts`.
In covered personal repos, use [Local cleanup](#local-cleanup) to create or attach a branch, remove a worktree or delete a branch.
For older copies, [registration](#local-cleanup) needs proof that the creation command itself succeeded, not just that its shell exited successfully.

The guard refuses a local `find` if any starting path resolves to `/` or `/tmp/opencode` and the last `-maxdepth` is above 2 or missing.
It skips paths it can't resolve, such as a relative path after `cd` in a subshell.
This depth limit applies only to `find` in the `shell` tool.

`rm`, `find -delete`, and `find -exec rm` reach only these places:

- **Temp files:** named items in `/tmp` and `/tmp/opencode`, and anything below them.
  - Globs directly in either folder are refused.
- **Trash:** anything inside `~/.local/share/Trash`, including `Trash/*` and `find ~/.local/share/Trash -mindepth 1 -delete`.
  - The Trash folder itself stays.
- **Caches:** `go-build`, `uv`, `pip`, `src`, `yay`, `goimports`, `gopls`, `golangci-lint`, `staticcheck` and `ms-playwright` in `~/.cache`, whole or in part.

The guard reads the command text without running it. It checks every delete it finds there and refuses paths it can't work out.
It's a static check with limits: it doesn't read saved or sourced scripts, or see links made earlier in the same command.

- **Paths** can be literal, start with `~/`, `$HOME/` or `"$HOME/…"`, or use variables assigned earlier in the command.
  - They're absolute or relative to a known `workdir` or `cd <dir> &&` target.
    Relative paths are refused if the command defines a function or alias.
  - Quoted, unchanged variables from `mktemp -d` under `/tmp/opencode` also work for `rm`, if the template has no whitespace.
  - A quoted `~`, a literal, unexpanded `$HOME`, `..` and zsh patterns such as `*(N)` are refused.
  - If the command names `HOME` any other way, such as setting it, `~/`, `$HOME` and relative paths after a bare `cd` are refused.
- **Links** in parent folders are resolved first, and so is each folder `find` starts from.
  - `rm <link>` removes only the link, but a trailing slash needs a real folder.
  - A deleting `find` can't use `-H`, `-L`, `-follow` or `-files0-from`.
- **Wrappers** such as `env`, `noglob` and `busybox` are read through, and a delete run by `xargs` or `fd` is refused.
  - `sh -c` scripts run by `xargs`, `fd` or `find -exec` are read for deletes too.
  - Scripts that `collab` hands to `trap`, `watch`, `flock`, `alias` and the like are checked too.
  - `rm` as a subcommand of `docker`, `podman`, `nerdctl`, `kubectl`, `npm`, `pnpm`, `yarn`, `bun`, `cargo` or `brew` is exempt.

The refusal says to leave uncertain files where they are and use `trash -- <path>` only for other permitted deletions.

Every agent except `collab` may run recognized read-only Git commands or Git in self-contained scratch repos under `/tmp/opencode`, subject to path and config checks; mutations in real repos are denied.
Denial checks evaluate every plausible reading of a command without wrapper option tables, scanning options across `--` without value-arity assumptions and matching abbreviated long options by prefix (such as `env --chd=`).
Because words behind any command are scanned, `echo git push --force` asks or denies and `echo rm …` denies; data heredocs still do not count as commands.
When a runtime-expanded word might be a command name only because a preceding wrapper flag's value arity is ambiguous, the denial names that flag and how to disambiguate it (`--` before the command, `--option=value`, or dropping the flag).
The parser inspects nested arithmetic, including command substitutions and base prefixes, within its eight-level nesting limit.
It also walks literal script bodies passed through `flock`, `watch` (even with a later `-x`), and `strace`/`ltrace -o '|cmd'`, and always unwraps `unshare` and `uv run`, denying unknown or chroot starts it cannot see.
Unrecoverable script handoffs (including `xargs -I` with a shell body and `find -exec sh -c '…{}…'`), active `trap` bodies, and `parallel` are rejected for every agent except `collab`.

### Posts, pushes and Git commands

The guard rejects `git push` and `git send-pack` calls whose repo paths (`-C`, `--git-dir`, or `--work-tree`) or arguments expand at run time; write them literally or through variables assigned earlier in the command.
`guard/forge.ts` stops every agent from posting to GitHub or Gitea outside [Publish](#posts).
It reads `gh`, `gt`, `tea` and other forge CLIs, HTTP clients, `refs/for/` pushes, inline scripts, `ssh` commands, Code Mode scripts and fetches, and the `run` and `terminal` tools.
Reads pass, and so do edits that change only labels, assignees, milestones or projects, and `gt issue move`.
Agents can also create a private repo under `cogikyo` with `gh repo create`, in the shell or through `run`.
The name must be written out, `--private` must be there, and only `--description`, `--source`, `--remote` and `--clone` can join it.
It also refuses `opencode api` calls that write, because an answer sent that way would pass for the user's.
It can't see into saved scripts or text built at run time.

For `collab`, guard refuses any other branch push or `send-pack` from a repo under `~/LeadPier` or `~/trend`, forced ones included, and tells the agent to offer it with `publish`.
A repo counts as under them when its working tree, Git directory or common directory is, so a linked worktree elsewhere is covered too.
Pushes there that the form can't express still raise OpenCode's own prompt, such as branch deletes, tags, `--atomic`, `--push-option`, a URL as the remote or a name with other characters.
A bare name counts as a tag when `git tag --list` finds it in the repo, or when that lookup fails.
Pushes over `ssh`, and forced or destructive pushes in other repos, raise that prompt too.

In any repo, `git push --no-verify` and its unambiguous abbreviations need Cullyn's approval in that prompt.
So do `git push` and `git send-pack` with a direct `cogikyo/dotfiles` URL.
Changes to `core.hooksPath` or `hook.*` with `git config` need approval in `~/dotfiles` and its worktrees, or when writing global or system settings.

The dotfiles hook stops every new merge because Git's merge diff can omit changes.
Rebase your commits without merges and preserve any conflict fixes before retrying.
For a privacy hit, the hook reports the commit, path, line and kind without printing the match.
Fix the commit that introduced it, or tell the DOTFILES PM if another session made it.
For a false alarm, repeat the push with `--no-verify` and wait for approval.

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

### Services, approvals and user input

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
`go clean -cache` is allowed, but `go clean -testcache` isn't.
For every agent and tool, it rejects inputs naming nonexistent default XDG user dirs relocated by `user-dirs.dirs`, except fields used to find or fix stale references and `subagent` prompts, and lists the configured dirs in the denial.
Use `x` for X search, `tools.opencode.sessions` inside `execute` for history, `session_create` for new sessions, and `session_role` for session roles.
Prefer `workdir`; V2 resolves each remaining `cd` argument against it, so chained relative changes can cause false external-directory prompts.
The `context`, `compaction`, and `generate` hooks describe parallel calls and the single zsh shell environment, including temporary files under `/tmp/opencode/`.
They tell agents to use `rm` for their own unused, reproducible scratch once its removal is authorized, and for Trash and the listed caches only when asked to free up space.
Other permitted deletions go through `trash -- <path>`.

### Restricted reads and web access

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

### Scratch and guard checks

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
Use it for anything that needs root, his passkey or his answers, and `shell` for the rest.
For a token, key or password he has to hand over, use [`secret`](#secret-cards).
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

Agents can insist on four kinds of command, and every other refusal is final and doesn't mention `insist`:

- `systemctl` starting, stopping, restarting, reloading, killing or resetting `cardrun-*`, `ganglia-*` and `turnkey*` units by name.
- `pkill` or `pgrep` with `-f` and one pattern, and `pkill` or `killall` on one of those units.
- `rm` on absolute or `~/` paths that aren't, don't hold and don't sit inside anything hidden from agents.
- `cogictl` and `dctl` commands listed in `guard/secrets.ts`, which prompt him for a secret.
  - `run` refuses these, names [`secret`](#secret-cards), and says to ask COGICTL if that refuses too.
  - The shell doesn't, since it can't prompt him. A script that prompts isn't caught.

The whole command must match a shape in `guard/legible.ts` or `guard/secrets.ts`, with only plain `sudo` in front, and one final refusal makes the whole list final.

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

### Secret cards

`secret({ receiver, reason })` asks Cullyn for a secret only he can supply, and returns a card ID at once.
`receiver` is a name on `cogictl`'s list, and `reason` is one line on why it's needed now.
Only top-level sessions can call it, and it uses the `run` permission.
It refuses a session tagged `REFUSALS`, and any fork of one, because Lab doesn't show those.
The secret goes from his browser through `cardrun` to `cogictl`, so it never enters OpenCode.

The tool runs `/usr/local/bin/cogictl secret offer` first, and opens no card if that refuses or `cardrun`'s queue is full.
He enters the secret on the session's page in Lab.
At the desk, the card shows **Open in Lab** and **Dismiss**, and takes no text.

The row has `secret: true` and no `terminal`.
Only the runner settles it as answered, when he starts saving, so an answered row doesn't mean the secret was saved.
The ledger refuses every answer, every reopening, and any text on his dismissal.
A session can still close its own card with a reason.

A card can end before he starts it, when `cogictl` stops offering it or `ganglia-lab` is updated. The row then closes, and the desk shows "Closed: Secret not saved".
After a reload, a save that ended as not sure closes the row too, because the runner's saved state alone doesn't prove he started it.
The desk shows "Closed: Not sure if the secret was saved", not "Dismissed".

The result is a notice in words fixed in `run/tell.ts`, and nothing the runner prints reaches the session:

- **Saved:** the work that needed it can go on.
- **Refused:** nothing was saved, and the notice says whether to ask again.
- **Not sure:** it may have been saved. The session doesn't retry, and mails COGICTL.
- **Dismissed:** nothing was saved, and the session doesn't ask again.

If a pasted Cloudflare token might still exist, the notice says to delete it in Cloudflare, and to ask him in chat whether it's gone.

> [!IMPORTANT] Remove the opener before going back to an older plugin
>
> A version without secret cards drops the marker, stores text typed on the row and lets him reopen it.

1. Ship a version without `run/secret.ts` and its two lines in `question/server.ts`. Keep everything else, so open cards still settle and refuse text.
2. End the open cards, and wait until `cardrun list` prints nothing.
3. Wait until Lab has stored a state with no secret rows. Settled ones stay listed for 24 hours.
4. Wait until the ledger holds no secret rows. It keeps settled ones for seven days, and an older version would reopen one by ID. This must print `{"n":0}`:

   ```sh
   opencode-db "SELECT count(*) AS n FROM kv WHERE key GLOB 'plugin:*:q/*' AND json_extract(value, '$.secret') = 1"
   ```

   The count leaves out sessions tagged `REFUSALS` after they asked, so also wait eight days from the last secret card's close.

5. Load the older version.

## Retitle

Use `<leader>s` (`/retitle`) to generate a new root title, or `<leader>shift+r` (`/caps`) to pin in caps or unpin with a fresh Title Case title.
`/retitle` keeps tags and existing pins but omits the current title from the prompt.
Manual retitle refuses `REFUSALS`. A Maintainer always gets Title Case; `/caps` refuses to pin and fixes an old all-caps title without a model call.
Click the sidebar title to copy `Title (ses_…)` via OSC 52.
If the private title-node lookup breaks, one warning appears and the shortcuts still work.

Auto-retitle needs a titled root, two new user messages of at least three words and a successful turn, with at least five minutes between attempts.
It skips tagged titles, Maintainers, all-caps pins and names still matching `metadata.userTitle`.
Counters are in memory. The `title` agent samples qualifying user messages from stored history, ignoring image markers, and can keep a fitting title.
The model is asked for two to four words. Generated titles stop at four words and 36 characters.
An all-caps pin also enables Orchestrator mode, including for Owners and PMs. A Maintainer's role protects the title without enabling that mode.

Every root title must be Title Case or all caps and at most four words, not counting a tag prefix, because desktop notices show it.
On each root creation, fork, or rename, the plugin fixes a casing-only miss in place.
A Maintainer's title must be Title Case: the fix lowercases an all-caps title first and keeps the capitals of a mixed-case one.
It runs only on those events, so a Maintainer titled in caps earlier keeps that title until its next rename.
It asks the `title` model to shorten a longer title to four words, sending only the current title, so `REFUSALS` sessions qualify too.
If that call fails, it cuts the title at four words instead.
A shortened all-caps title stays in caps, and the tag prefix is kept as written.
Untitled sessions and the `New session - <time>` fallback are left alone.
Every plugin copy sees each rename, so the copies share one in-process claim per session; a rename seen during a fix makes the claim holder check again.
Renames recheck the title in the shared write queue, so a newer name or tag wins.

## Hyprd

Desktop notifications need both `KITTY_PID` and `KITTY_WINDOW_ID`.
The TUI sends them to `/tmp/hyprd.sock`, following child requests to their root.
Except for mail, only open sessions outside the focused view qualify.
The root title heads each notice except mail.
The body takes the first line with a letter or digit from the reply, first question, permission action or error.
Idle reminders have no body.

- [Run](#run) and [secret](#secret-cards) cards notify immediately. Other questions wait for idle.
- Successful children send their own lane notice, using the agent name for one-shots.
  A root woken by successful lanes skips duplicate completion if no user message started the turn and the TUI saw its start.
  Failed or cancelled lanes and turns woken only by other notices still notify.
- A waiting question or permission in the family suppresses root completion.
- Mail notifies on inbox delivery, not receipt storage, unless the recipient is displayed and focused.
  It names the recipient, sender and subject with the mail-kind glyph.
  Only one TUI can claim `$XDG_RUNTIME_DIR/opencode-mail/<mailID>` (system temp without that variable).
  A claim error suppresses that TUI's notice.

Every 60 seconds, the plugin checks each open root and its lanes for pending requests, with a separate reminder clock per root.
With tabs enabled, open roots are the roots of tab sessions; without tabs, only the displayed root is open.
Permission and question reminders repeat every 30 minutes on any open root until answered.
Only the displayed root gets idle reminders every hour, unless its title starts with a closed tag or its tree has running work or pending non-synthetic items.
Each root's clock pauses while Hyprland reports the screen locked and resets while the TUI is focused on that root, leaving other roots' clocks unchanged.
Clocks are dropped when their roots are no longer open.

`hyprd/context.ts` checks the displayed root, prompt text, tab count, and pending input on route changes and each second, publishing changes to `$XDG_RUNTIME_DIR/opencode/tui/<TUI-pid>.json`, with a heartbeat each minute.
Unsent text in Home or a session you switched away from also blocks recycling.
If draft tracking first loads late, it can't rule out earlier hidden drafts.
Pending input covers current permissions and forms plus unresolved forms seen before navigation, whose partial answers remain in host memory.
It requires `XDG_RUNTIME_DIR` and `KITTY_WINDOW_ID`, records the process `start` time from `/proc/self/stat` and report time `at`, and removes the file on disposal.
It creates the directory with mode `0700` and the file with mode `0600`, then publishes by atomic rename.
Hyprd matches the record to a discovered TUI pane and checks the process start time before using it for [recycling gates, relaunch, and session-open confirmation](../../../cmds/cmd/hyprd/README.md#opencode).

`hyprd subscribe workspace view navigate` is shared per TUI across reloads by browser controls, status animations and session opening.
New listeners get the latest workspace and view, never a replayed navigation.
`rpc.hyprd.focus` reports TUI PID, root and focus on focus changes, root changes and every minute while focused.
Disposal reports loss of focus.

## Sessions

**`ctrl+o` (Open)** lists open roots across projects. Even a search excludes closed sessions.
You can search and open a title from the TUI's memory while workflow, mail and other details load.
**`ctrl+r` (Recent)** lists this directory's sessions, including closed ones.
It works from either picker but not other dialogs.
In Recent, `ctrl+d` deletes and `<leader>r` renames the selection.
Search covers all closed sessions even before they scroll into view.

Open and Recent use [`hyprd open`](../../../cmds/cmd/hyprd/README.md#opencode) to reuse the build tab (tab 2) in the project's agents Kitty and switch to its desktop when needed.
Without Kitty pane identity or a hyprd socket, selections navigate locally; other routing failures show an error toast.

Both pickers group open sessions by the first matching state:

- **Waiting:** a pending form, permission or [qualifying question](#question-cards) anywhere in the tree.
  A ready `you` step alone doesn't count. Open also puts otherwise parked desktop QA here unless running.
- **Running:** the session or a child is mid-turn.
- **Parked:** other [parks](#parking), including desktop QA in Recent.
  Work waits and set times show as **Scheduled**. Search matches the kind, reason and recheck time.
- **Idle:** updated less than seven days ago. An unfinished workflow shows progress.
  Sessions with `metadata.origin` equal to `"telegram"` stay out of Idle until searched.
- **Set aside:** otherwise idle Contributors and unassigned sessions whose latest Publish or Workflow answer was a decline.
- **Stale:** seven days or older. PM reassesses or respawns these manually except for [Owners and PMs](#owner-and-pm-checks).
- **Snoozing:** quiet members of a [Project Snooze](#project-snooze), even after coordination mail.

Both pickers and Lab move an otherwise idle session to **Running** while it or a visible descendant has a background job.
The session stays idle between turns and returns to **Idle** after 24 hours without a root turn, even if the job is still running.
Persistent shells, subagent jobs, timers and automations don't count.

Press `ctrl+e` to expand or collapse the decision counts.
`tab` filters by each present kind in order: Done, Permission, Publish, Workflow, Park, Write-up, Question, Safety stop, then clears.
Each form and permission counts once. Search also matches decision words, group and details.
Open prioritizes decisions in that order; Recent puts permissions first.

Both split Idle into Contributors, Unassigned, Maintainers, PMs and Owners, in that order.
Open with hyprd prefers the current workspace (bold), then workspace number.
Otherwise pending input and [parked mail](#mail) come first. An envelope marks unread mail on open non-`REFUSALS` sessions.
Within a rank, newest updates come first, using idle time when known in Idle groups.
Recent puts Closed last.

Owner, PM and Maintainer titles have distinct dot patterns when space allows.
Unassigned titles are italic. Parked sidebar titles show the wake glyph and color instead of the usual role color.
After a host update, check private title-node access, `titleView` and `gutter` forwarding, search focus, selection preservation, modal replacement and Home location.
Row styling and status markers can disappear silently.

`<leader>shift+return` sends `/done` with no arguments to the root session.
`/archive` and `/research` set the root session's state to `ARCHIVED` or `RESEARCH` without running `/done`, keeping its flags, then open Home in its directory so the next prompt starts a new session.
`/refusals` toggles `REFUSALS` on the root session, keeping its state and other flags, and stays in the session.
`cli.json` sets the native `open.menu` and `session.list` bindings to `none` and `session.rename` to `<leader>r`; `/open` and `/sessions` still open the native dialogs.
The plugin omits native pins, quick-switch hints, and direct opening by pasted `ses_` ID.

### Roles and model defaults

Use `/role` in an open top-level session to preview the scope and title before assigning a role.
Roles grant no permissions. A fork does not inherit the original session's role.
Clearing a role keeps the title and ends any [Owner discussion](#focus) without changing a workflow.

Open Collab roots outside automation and `REFUSALS` follow their role's [Dashboard default](#default-model).
Owner, Coordinator (PM), Maintainer and Contributor each have one.
An unassigned session uses Contributor's, so assigning Contributor or editing a scope leaves the model alone.
Changing roles ends an agent's temporary choice but keeps your pin.

Only top-level sessions outside automation runs can call `session_role`.
Targets must be open roots and can't be other sessions hidden by `REFUSALS`, including forks.
Owners and PMs can assign, change or clear roles, including their own.
Other callers can assign a Contributor or Maintainer to a session they opened, or themselves if unassigned and undirected.
For Owner or PM they need `requested: true`, meaning Cullyn asked or approved.
Use [`session_create`](#launch) for a role before the first turn.

Supply a scope unless clearing. Use `contributor` with `term: "task"` for a Contributor and `"ongoing"` for a Maintainer.
No other role takes a term. `coordinator` means PM.
The writer checks title and role again before saving. Refresh on a stale result.

A title that doesn't match the role's naming is renamed, and `renamed` reports it.
Clearing keeps the title, and so does passing `under` with the role and scope the session already has.
An Owner takes one joined word in caps, a PM takes `NAME PM` in caps, and a Contributor or Maintainer takes the scope in Title Case.
Title Case keeps a word that already has a capital, so write an acronym in a mixed-case scope; a scope in all caps is lowercased first.
A Maintainer keeps a mixed-case title that matches its scope apart from capitals.
`under` names the top-level session this one reports to and saves it as `metadata.origin`.
It refuses a loop, a child session or another session hidden by `REFUSALS` (including a fork).
The link and the role save in one write.
If the target becomes hidden by `REFUSALS` before the reply, the call fails without saying whether they were saved.

A PM can replace its priority list for Lab with `session_order`, most important first.
Use up to 40 distinct open roots, excluding the PM and `REFUSALS` sessions.
An empty list or loss of the PM role clears it.

An Owner can use `session_roster` to link up to one PM and 40 distinct Maintainers on its Lab card for navigation only.
Each save replaces the whole list, and every session on it must be an open, visible root with that role.
`session_roster({})` omits sessions that no longer qualify and returns `roster: null` if the Owner never saved a list.
Saving `roster: { maintainers: [] }` clears the links but keeps an empty roster. Losing the Owner role removes the roster.

### Session history

Use `tools.opencode.sessions` inside `execute` for read-only history, or `opencode_sessions` for agents without `execute`.
Use `search` for less common Code Mode tools, including host media, worktree and session-move tools.
Prefer the named queries to raw SQL. `list` filters by update time; text, reasoning and tools filter by creation time.
Each query can return up to 1,000 rows and has 30 seconds to run once its process starts.
Code Mode clips strings at 50,000 characters; page `part` with `from` and check `length`.
The direct tool gives 800-character excerpts. Return short excerpts, IDs and counts within the host's 2,000-line and 50 KiB caps.

For many sessions, use one `sql` query with `WHERE session_id IN (SELECT value FROM json_each(?))` and pass the IDs as one JSON string in `params`.
Reserve `Promise.allSettled` for a few different questions.
Up to 4 queries run per session and 8 across the server.
Counting running and waiting queries together, the tool accepts 32 per session and 128 across the server.
At either limit it refuses new calls immediately, so wait for earlier calls to finish.
The plugin cannot limit the work OpenCode does to dispatch each call, even one the plugin refuses.

An assistant item is `<message ID>#<index>` in `session_part.ordinal` order followed by inline `data.content[]`.
Bare message IDs open non-assistant text. A mail ID opens its whole delivery, including batched letters.

`activity` checks the named session and visible descendants, even closed ones. It doesn't exempt the caller's running turn.
It reports work and pending input, including [runs](#run) awaiting results, without command text or output.
An unknown session ID is an error.
**An empty first page means only that the visible tree is quiet.**
[Done](#done) still checks hidden descendants and its own conditions.
Only fixed activity checks can read `job`, though SQL can read `session_inbox`.

The history tools and `opencode-db` hide `REFUSALS` sessions, descendants and forks at every depth. The TUI still shows them.
Direct lookups refuse hidden sessions and parts. The filter covers messages, input and events and omits automation and plugin rows mentioning hidden IDs.
`hidden` counts the whole store. Results and errors mask exact hidden titles before paging.
Plain titles need two words and 10 characters, excluding defaults; matching is case-sensitive through two JSON-escape layers.

**Bulk reads**

`opencode-db` streams unclipped JSON rows with original timestamps and the same visibility rules.
On Linux `dctl setup home` links it into `~/.local/bin`.
Run `opencode-db [--scan] [--timeout 2m] "<SELECT or WITH>" [value…]` or use `-` for stdin.
Each `?` takes one text argument.
Filter messages and parts by `session_id` or parts by `message_id`.
Only top-level sessions and terminals outside subagents can use `--scan` for full message and part scans.
Both SQL readers allow one bound query over the restricted schema, only `json_each` and `json_tree` as table-valued functions, and only plugin storage in `kv`.
The CLI runs at lowest CPU priority with a two-minute default, up to ten minutes (`ms`, `s`, `m`).
Check the exit status: a timeout or query error can leave partial output. Closing the pipe early stops quietly.

**Direct scripts don't hide `REFUSALS`.**
Open `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db` read-only (`?mode=ro` or `readonly: true`).
Read only `plugin:` keys in `kv`, which also holds machine and push device secrets.
See [Guard](#guard) for database restrictions.

To see how long mail sat in idle sessions and what judge wakes cost, run `bun plugins/sessions/idling.ts [--since <time>] [--until <time>]` from `config/opencode`; it compares the last seven days with the seven before unless you set a range.

### Tags and verified fixes

A title tag is an uppercase prefix such as `[CLOSED,FIX] ` or `[REFUSALS] `, defined in `sessions/tags.ts`.
It holds an optional state (`CLOSED`, `ARCHIVED`, or `RESEARCH`) first, then flags (`FIX`, `ISSUES`, `REVIEWME`, `TODO`, or `REFUSALS`), with at least one name.
Only tags with a state count as closed; unknown names or misplaced states make a prefix unrecognized.
Writes deduplicate flags in the order above; see [done's tag criteria](../skills/orchestration/done/SKILL.md#tags) to choose them.

Only a root can call `session_tag` or be tagged. The default target is the caller.
Supply at least one of `state`, `flags` or `add` with lowercase values.
Omitting state keeps it; `open` clears only `CLOSED`, never `ARCHIVED` or `RESEARCH`.
`flags` replaces and `add` appends, always preserving `REFUSALS`.
Remove `todo` via `flags` when reopening: no open session can have it.
Rename first if the new prefix would parse as a different tag.

Never close another session while it has a card open (including a lane's [question](#question-cards)), a command Cullyn started or an approved [set](#running-a-set) in progress.
The tool refuses those closures and won't tag another `REFUSALS` session or reveal its title.

For `/improve`, `tools.opencode.session_resolve` records one verified fix on another idle, state-tagged `ISSUES` root.
Issue names deduplicate case-insensitively within that root, excluding inherited entries.
With `remaining: false`, a failed title write can retry clearing just `ISSUES` with identical input while the resolution remains last and the event sequence still matches.
A newer event invalidates the retry even if the title looks unchanged.

### Model and title controls

`tools.opencode.session_model` lets a top-level session choose a listed `provider/model#variant` for an open Collab root.
The choice is temporary even if you requested it.
It starts no turn and refuses pins, children, `REFUSALS`, automation and sessions waiting for a [usage reset](#quota-recovery).
See [Default model](#default-model) for timing and pins.

Lab's `setModel` accepts any listed model and defaults to its own variant if omitted.
For `claude` it uses the [in-session picker](#anthropic), restricted to accounts listing both.
It also rejects forks and descendants hidden by `REFUSALS`.
The catalog uses the named location's model list and folds main accounts into `claude`, ignoring a provider literally named `claude`.
Search caps at 200 entries. Models with over eight variants lose their pick and show no variants in search.
An unlisted default also hides a pick.
Context uses the [root scale](#compact) for up to 200 roots and skips unmeasured ones.

`setTitle` renames an open, visible root without waking it.
Pass the full current title including tags as `expected`, and a new body of one to four single-spaced words within 36 characters, without a tag.
The shared write queue preserves tags, applies [Retitle](#retitle) casing, checks limits again and saves `metadata.userTitle` without changing role, scope, model, Focus or park.
A changed or closed target is stale. An active Maintainer's resulting title can't be all caps.

### Lab history and usage

`providerStats` and `dashboard` read the [step table](#step-table), excluding `REFUSALS` trees and pre-fork copies.
The first reports the top 16 providers by tokens per rolling 24-hour and 7-day window, by raw provider ID, within 8 seconds.
The Dashboard's six periods have a 30-second limit.

`messages` uses OpenCode cursors, newest first, with at most 25 messages per page or 200 abbreviated steps.
It omits files, reasoning, provider data and tool output except `questions` text.
Only `questions` and `workflow` retain inputs, and only those two and `mail` retain tool metadata.
For a `live` newest reply, read `GET /api/session/{id}/message/{messageID}` because storage can lag.
Unknown sessions return `missing`; hidden sessions and those with a deleted ancestor return `refusals`.

### KPI file

`kpis` counts how much supervision agents need, for Lab's Dashboard.
Costello calls it every 5 minutes, and it answers within 25 seconds or fails on its own.
`sessions/kpis/` saves session IDs, times and outcomes in `${XDG_STATE_HOME:-~/.local/state}/opencode/kpis.db`, never titles or message text.
It leaves out hidden sessions, forks, automations and anything under `~/LeadPier` or `~/trend`.

> [!CAUTION] Don't delete `kpis.db`
>
> - OpenCode keeps no history of holds, parks and waits, so Turnaround and Idle would start over.
> - Question cards older than 7 days are gone from OpenCode, so ★ would lose them too.

- **Events** are his answers, first plan and close picks, and repair rounds, read per session from a saved position.
- **Spans** are each open task's status over time, from the same classifier as the `idle` query.
  - More than 11 minutes between calls counts as unsampled, never as idle.
- **A period** is sent only if recording covers all of it.
- **Rows** older than 61 days are deleted.

All reading happens in a separate process.
Only live forms and permissions are checked in OpenCode's server, one session member at a time with a break before each.

> [!IMPORTANT] Keep reads out of the server
>
> A full `survey` in the server froze every session for over a second.

After changing a KPI's meaning, raise `version` in the reply and restart that KPI's `since`.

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

The OpenCode pass uses one read-only snapshot.
It rechecks unfinished steps and changes to session sequence or update time.
Missing or regressed sequence numbers, unfinished comparisons and missing active steps can force a full comparison.
Deleted sessions keep their rows.

Full comparisons recur daily for active sessions and weekly once settled.
An old session deleted and quickly re-imported can miss a step for up to a week.
The pass checks active sessions first and starts no further comparison after about 1,000 steps or one second.
A single larger session can use the whole pass.

Forks and prices are worked out when the table is read, so a price change also applies to old steps.
Hidden sessions are worked out on every run over every session the table has seen, so a later `REFUSALS` flag also applies to old steps.
Cursor steps with all zero token counts are `unreported` once finished and `deferred` while unfinished.

Readers require safe integers.
Counts round and overflow to zero. Invalid tool times become `-1`, stream and finish times become missing, and invalid creation times exclude the step.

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

The insert, update and delete triggers invalidate affected hours on row or packed data changes, not `rev` alone.
Layout or version mismatches rebuild all three triggers and the table in one transaction.
After four seconds the reader uses `steps` for remaining hours in that transaction.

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

On the Dashboard, hold a model card's top right corner and choose the roles that should use it.
Setting a role's default changes only that role, even if you pick the same model.
Without a saved default, sessions keep their models until you set all four roles together.

Each eligible root uses the first choice that applies:

1. **Your pin** lasts across default and role changes until you clear it in Lab's model picker.
   - Pick a model in Lab, even the current one, or change the model or effort in the terminal.
   - Reselecting the current model in the terminal records nothing.
   - Lab's pin button keeps the target model even while another model serves the session.
2. **An agent's choice** lasts until you set that role's default again or the session changes roles.
   - This includes `session_model` and `model` at launch, even if you asked for the switch.
3. **The role default** applies to new and existing sessions, including parked ones.
   - A fork inherits no role, pin or temporary choice.

Grok 4.7 at `high` is available for roots.
The Ctrl+M cycle, child fallback and usage limit card keep Opus, Astra and Neon at `xhigh`.

- **Idle sessions** switch without a turn. Parked sessions stay parked.
  One whose folder isn't loaded yet switches when it loads.
- **Usage waits** resume early on a switch to a different model for that session.
  Setting another role or changing only the login or effort doesn't wake it.
- **Busy sessions** finish the current reply and every queued one on the old model, then switch.
- **Child, closed, archived, automation and `REFUSALS` sessions** are never switched.
- **A session with a staged undo** switches after the undo is cleared or committed.

A session stays put while its target model has no open account.
The plugin checks again every five seconds and at the next prompt or idle.
[Switching on a usage limit card](#quota-recovery) leaves the default in place.
The session can return to it once it has room again.
The failed model stays out of automatic selection until the reported reset, or for 10 minutes after switching if none was given.
It can return sooner if it completes a turn or a fresh usage reading shows room.
To allow for reporting delays, the reading must come at least two minutes after the plugin marked the model unavailable.
The plugin saves this deadline under `reply-defaults/limits/` so a restart can't erase it.
Setting that role's default or choosing a different target overrides the wait for that model.

**An OpenAI default** can use Auto, Cogikyo or Trend.
Only sessions following that role's default take the new login preference, starting on their next turn.
The [guard](#openai-guard) keeps the current turn's preference across tool calls and plugin reloads, but a host restart loses it.
The first step of a queued turn can take the latest preference before the session goes idle.
A steer extends the same turn, even between replies, until the session goes idle or the host marks a new first step.

Role defaults use `openai-cogikyo` and `openai-trend` as aliases.
Both use the models and efforts offered by `openai`.
Session models, launches and each root's `next` stay on `openai`.

**A Claude default** either uses the `claude` pool or names one account.
On the pool, the main accounts count as one model, so a session never switches just to change account.
If Trend is the only open account, pooled root placement and `setModel` save the main account due to reopen first.
The HTTP hook uses Trend temporarily, even without a global default.
The pool saves Trend only if neither main lists the chosen model and variant.
A default that names `anthropic-cullyn`, `anthropic-personal` or `anthropic` (Trend) pins sessions to that account:

- **Sessions on any other account** switch to it under the rules above, and new sessions and forks start on it.
- **While it's unavailable**, a session on a usable main account stays there and others follow the pool.
  - It doesn't follow the pool's ranking after that, since each move costs the session its prompt cache.
  - It returns at its next prompt or idle after the named account has room and fresh credentials.
- **Changing only the Claude account in the terminal** isn't a pick, so the session returns to the named account.

Room comes from the [lanes](#lanes) picker, which treats Trend's 5-hour window as full at 90%.

Two cases can still give one reply on the old model before the session switches:

- A session cut off by a host crash still reads as busy until its next reply ends.
- A session with no agent can be woken without a prompt, such as by mail, before its folder has loaded.

`sessions/choices.ts` resolves the target from `${XDG_STATE_HOME:-~/.local/state}/opencode/reply-defaults/`.
`global.json` holds the four entries, the revision for the next save and the original picks folder and history start.
The plugin reads the old default as all four entries with its original selection time.
It leaves `global.json` unchanged until the first default save.
Existing automatic preferences and unobserved launches become temporary choices.
Every other recorded pick becomes a pin.

`sessions/switches.ts` reads terminal switches before `sessions/align.ts` moves the root.
Each root's file keeps its choice or Follow record outside undo history.
An automatic switch records the cursor and both models before it runs, so the next read can recognize it after a restart.
In a new session, the terminal can switch to Home's model by itself before the first prompt, so such a switch isn't read as a pick; pressing Esc on the first prompt can rarely hide a real pick of that model.

**Fix forward** after the first role save, pin or Follow.
The old plugin can undo a Follow, lose pins and overwrite separate role settings.

> [!WARNING] Switch a top-level session's model with `assign`, and create one with `starting`
>
> A plugin that calls `ctx.session.switchModel` directly on one of these sessions is recorded as the user picking that model.
>
> Before waking a new session without a prompt, await `placement` from `sessions/align.ts`, as Done's Retro does.
> OpenCode 2.6.7 selects the model before the first step hook, so other synthetic starts can use the old model for one turn.

**Reading the Dashboard default**

`roleDefaults` distinguishes no saved default (`active: false`) from an unavailable one (`null`).
An active reply has `roles`, one global `revision` and `next` for the covered roots.
Only your pins have `pinned: true`.
For older clients `orchestratorDefault` returns Contributor's entry with that same global revision and omits pin flags.
`next` shows each session's intended model, even after it switches, including a named Claude account while capped.
`account` predicts the usage card for a **new** session and can change without a new revision.
It's absent for unsupported providers, when nothing is open or when the read takes over 500 ms.
OpenAI also needs a current weekly reading for an open login.
If the preferred login is missing or capped, the forecast can name the other login.
If the login's status or usage is unknown, the forecast stays blank because the guard can refresh usage before sending.
Its usage cards are `openai` for Cogikyo and `openai-trend` for Trend.
On Auto, older OpenAI sessions without a saved login use the [active connection](#openai-guard) instead.

Both reads report `null` when a required method is missing, a session the plugin prompted or saw start went idle more than 5 seconds ago without an end event, or a switch reports success but the old model is still stored.
The next end event or clean switch restores the saved default with the same revision.
One session failing to switch for any other reason leaves the default active.

`setRoleDefaults` takes the global `expectedRevision` and one or more distinct roles in Dashboard order.
It saves them in one write, then schedules the switches.
Untouched roles keep their selection times and revisions.
`setOrchestratorDefault` returns `unsupported` once role defaults exist.

`setModel` requires the root's current `next` revision while `roleDefaults` is active.
If the read returns `null` but the saved target is still readable, `setModel` accepts a pick without a revision.
On a root running another agent, an empty or missing revision allows a plain switch without a pin.
`followDefault` requires a pin and its current `next` revision.
The caller supplies a fresh UUIDv4 `revision` for a role save or Follow.
Read back that exact token on the global default or the root's `next` entry to confirm the write.
Replaying the latest successful request with the same inputs changes nothing.

A session with no agent uses its folder's default agent, which is only known once that folder's plugins have loaded.
The plugin waits up to 8 seconds for that, then logs the folder and leaves only its sessions with no agent out of `next`.
Later calls skip that folder until it loads, and a pick there fails at once instead of counting as uncovered.
`setModel` and `setRoleDefaults` first wait for the folder they are called in, so they accept models that only its `opencode.json` defines.

### Quota recovery

**A top-level Collab session waits on its current model** after a confirmed usage limit.
[Claude account failover](anthropic/README.md#usage-caps-and-failover) and [OpenAI login selection](#openai-guard) still run first, automatically, on the same model.
The **Usage limit** [question card](#question-cards) recommends the session's default if it's an open alternative, then follows the `xhigh` queue in `sessions/picks.ts`.
Only Cullyn can answer.

- **Switch** continues this session now, even if pinned or partway through a step.
  This choice doesn't change its saved model preference.
- **Wait**, dismissal or a custom reply keeps the original alarm and rules out an early restart.
- **Leaving the card open** lets Astra resume if its weekly limit resets early.
- **Changing the model** in the picker or through the Dashboard also continues the session.
  A change to effort or account alone leaves it waiting.

`sessions/recovery.ts` reads the reset from `agy`'s notice when available, otherwise from spent usage windows and live account caps.
It sets a [wait alarm](#work-waits) about a minute after the reset.
If the reset time is unknown, the card says so.
A retry delay alone cannot set a wake time.

**Astra can resume on the same model before the alarm**, including when no card was offered.
On reload and usage updates, `sessions/refill.ts` checks automatic waits across directories.
The original reset must have been more than five hours away, so it couldn't be the five-hour limit.
One login needs a complete reading less than two minutes old and a reset at least ten minutes later than forecast.
The new week must have begun after the wait started and at least a minute before the reading.
An unused login whose reset stays seven days away cannot trigger a restart.
The [OpenAI guard](#openai-guard) must still show room in every window on that login.
Otherwise the alarm stands.

If the model changes during release, the session continues once on the new model.
The plugin saves the restart before it removes the alarm and closes the card.
If cleanup or delivery fails, it retries on reload or on a usage update after a minute.
If the restart itself hits another quota limit, the new wait keeps its alarm.

When no alternative is open, the plugin rechecks at the first known pick reset before that alarm.
The recheck can open a card without starting a turn.
If no alternative has a known reset time, the card offers only **Wait**.
If a pick closes before a tap arrives, the plugin checks the queue again and discards that choice.
Agents can't switch the session or clear its usage wait.

Restarting, sending a message, stopping or closing the session ends the wait and closes its card.
An old answer can't switch a later wait.
The restart notice lists tool calls from the failed step so Collab can check what already ran and continue only unfinished, approved work.
Another limit can set another alarm without using up the three work rechecks.
New input takes priority. A stop, hold, freeze or Project Snooze prevents automatic continuation.
Pending input, an existing park or a running child prevents a new wait.

An [OpenAI guard](#openai-guard) interrupt first reaches the host as a transport read failure.
The host retries on the same model, so Astra stays on Astra when another login has room.
After partial output, the host records the failed reply and starts a new one.
The retry keeps the history through the last local tool that ran and drops any trailing partial output.
That settled interrupt does not prevent a model switch if the retry finds every login closed.

The plugin checks user prompts before admission.
Synthetic input such as mail only triggers a check while the session is idle.

Native usage and quota errors qualify directly.
The OpenAI guard's local 429 carries `insufficient_quota`, which the host reports as `provider.quota` even without a retry delay.
For a rate-limit error, Claude must have exhausted account failover, or another provider must have asked for a delay longer than 30 seconds.
Short bursts keep the host's retry policy.
For `agy`, both `RESOURCE_EXHAUSTED` with code 429 and `Individual quota reached.` qualify.
A refusal or a reply that mentions a limit does not.

**Children still switch automatically** within [lane restrictions](#lanes), in the same session and workflow step.
They try the same Claude model on Cursor before the shared queue, skipping models that failed this turn.
Pins, user changes to the model or effort, text and tool calls on the failed step all prevent a switch.
If a child cannot switch safely, the host sends its usual error report to the parent.
The context hook asks the parent to check prior work before continuing.
Recovery never parks or replaces a child.

### Revive

`revive` can wake a top-level Collab session that stopped on an OpenAI authentication error or a Claude login or refresh failure.
Claude usage caps and agent-shell errors don't qualify.
The plugin keeps observed failures for 24 hours and never scans old failed turns at startup.

An OpenAI login change triggers the [guard's probe](#openai-guard) on the failed model.
A new Claude token triggers a local check: at least one Claude account must have fresh credentials on disk and no cap.
Any of the three accounts can qualify, even for a root with a pinned model.
The check sends no Anthropic request.
A successful step in another session on the same service can trigger the same check, at most once every 10 minutes and three times per incident.

Before sending one continuation notice, the plugin checks the failed turn and the session again.
It skips partial output, newer input, pending decisions, active or paused goals, holds, parks and closed or hidden sessions.
The notice grants no approval and tells Collab to check what already happened before continuing.

### Jobs cut off by a restart

If the server dies during a background job, the next server leaves the job's notice in the session's inbox without starting a turn.
`revive/jobs.ts` then starts one turn for an idle root session, covering its own notices and naming each idle helper that has one.
It never starts a helper or quotes its notice, which stays unread until the helper next runs.
No notice is reported twice, and one that arrives after that turn starts gets a follow-up turn.
One folder searches for these notices at startup, and after that looks only at a root when a job in it or its helper ends, or its own turn does.
Each folder tells its own sessions, because no other folder can see their permission prompts, and one that isn't loaded gets loaded first.

Roots that are parked, stopped, closed, archived or run by an automation stay as they are.
So do roots with other input or a [question card](#question-cards) notice waiting, an open form or permission prompt, a staged undo, an active or paused goal, or a ready `you` step.
They are checked again after their next turn.

Notices from before the current server started don't start a turn.
Neither do those in Code Mode helpers, automation runs, helpers of helpers, or helpers that are closed, archived, hidden, interrupted, failed or have a staged undo.

### Project Snooze

Use `/snooze` on an Owner to choose a project, or open its proposal in Waiting.
Enter toggles a branch or one member. Check the names, exclusions and wake, then press Ctrl+Y.
An active goal, a live or unsettled Publish or a staged undo excludes that root.
Use **Project…** on any member to release it or the group.
Replacing a group gives dropped members no turn.

If you release just the Owner while waiting for a peer, an already delivered result still counts.
Otherwise the server retires the Owner’s request and renews it once if exactly one eligible PM remains in the group.
Only a fresh reply delivered to that PM can now release the group automatically.
The server never forwards the Owner’s mail.
If it cannot safely renew the request, use **Project…** to review the hold.

Mail, schedules and running work can still start turns.
New builds, step launches, idle resumes, sessions and Publish wait for release.
Plan approval still records the choice, but unused Go choices ask again after release.
Publish asks again even if you tap Go later on a card that first opened at or before release.
Unpark and ordinary chat leave the project hold intact.
The server spaces quiet checkpoints at least 30 seconds apart and coordinator wakes at least 20 seconds apart.
**Check wake peer** means the expected result is unverified. **Check handoff** means a wake needs attention.

The Sessions plugin stores all groups and command receipts in `snooze` in its KV.
`$XDG_STATE_HOME/opencode/snooze-control.json` selects `mode` (`full` or `release`) and a fresh `generation` for each change.
To let ROOT PM release groups in either mode, set the optional `release_root` to that open Collab session’s ID locally.
It must be an active PM, not a fork. A title or scope grants nothing.
Remove `release_root` and change `generation` to disable that tool before reverting the plugin.
To retire Project Snooze itself, switch to `release` first, then release active groups and dismiss outstanding proposals.
Remove the file only after pending commands and wakes drain. Removing it disables release too, but keeps enforcement and delivery.

**Release by reason.** In Lab, use a thread with no open plan card.
Lab can attach the plan to an ordinary message. Messages tied to a plan or post cannot release groups.
Send ROOT PM one of these lines alone as a steer, without attachments:

- `Release all projects snoozed to save usage` accepts any case and an optional final period.
  For a new pause just to save usage, use `Save usage.` as the reason.
  The server recognizes a few clear phrasings and skips the rest.
- `Release all projects snoozed for exactly [saved reason]` matches the full reason, including case and punctuation.
  Keep the brackets. The reason itself cannot contain square brackets.

ROOT PM reads `tools.opencode.snoozed({})` and passes its `usage` list unchanged as `groups` to `tools.opencode.snooze_release({ groups })` for the usage command.
For an exact reason, pass each matching group’s `id` and `revision` instead.
Only fully visible active manual groups qualify.
Report the exclusions, even when the list is empty.

Intervening mail, a stale selection or a matching hold added after the server took the prompt blocks the whole release.
On Lab the hold must also predate or match the page snapshot.
The check trusts OpenCode’s authenticated human prompt convention, not proof of who used the socket.
Check the roster if the outcome is unknown. Never replay a request, including after a reload.
Release leaves other holds in place and neither approves nor starts work. A pending wake does not mean anyone received it.

**Before a downgrade**, keep the Snooze-aware plugin even with zero groups.
An older reader can revive a retired Go or lose newer choices.
Check manually that all choices and Publish sets have settled and no `ship/<root>` row has a `pick` field.
For each unused chosen Go, check that its `form` matches neither `approval` nor `chosen` in any Snooze return for that root.
Include first-ever choices, rows without `pick` and plans that haven’t started, regardless of `ask`.
Never clear the ledger, receipts, admitted work or spent records.

### Parking

A parked session is set aside with a reason and a wake condition; the [park skill](../skills/orchestration/park/SKILL.md) says when agents park.
The [Mail](#mail) plugin calls unread mail “parked” even when the session itself is active.
The Open list, `parked`, SESSION PM and the Lab bridge read `park` in top-level session metadata.
Parking adds no title tag and leaves the states and flags in `sessions/tags.ts` unchanged.

**Release grants no approval.**
While parked, handle mail without resuming work. If it shows the condition is met, verify and clear the park first.
`resume: true` preserves only an already-approved, unchanged next step.
With `resume: false` or after a scheduled check's confirmed failure, a [session hold](#session-holds) can outlast the park.

#### Who can park a session

`session_park` is for open roots only and defaults to the caller.
It rejects other `REFUSALS` sessions, and won't park another session with an open card or an approved Publish set running.
Give the reason (`why`, one line up to 120 code points), exact `next` and `wake`.
`note` can hold 32 KiB. Checkpoints and per-request notices show only the first 500 characters; the tool, `parked` and release notice keep it whole.
`at` accepts ISO or epoch milliseconds. `resume` defaults to true for usage parks and when an Owner or PM parks itself.

Use `sessions/park.ts` for the stored `Park` and `Wake` shapes.
Writers must preserve the rest of the metadata because an update replaces the entire map.
A usage park needs a known provider with a weekly window. Dependency and review need a nonblank `on`.
Blocked links need another existing top-level session outside `REFUSALS`.

Making an unassigned session, Contributor or Maintainer an Owner or PM ends a deliberate park and wakes the session once, but leaves its own work `wait` alone.
The role is saved but the park stays if Cullyn stopped the session, it has a staged undo, or the role came from another session that is closed or hidden by `REFUSALS`.
`session_role` reports the outcome in `park`.
If release fails, use `session_park` to clear the park.

#### Owner and PM checks

After 12 quiet hours, `sessions/quiet.ts` wakes one Owner or PM per sweep, skipping busy, snoozed or stopped sessions and those with open cards or running plans.
The session checks its promises, mail, card answers, peers and dates against current evidence.
It does ready, approved work, raises a card for anything Cullyn needs to do or decide, or parks itself.

An Owner or PM can also park itself between checks.
Any open card in its tree, including a question or Run card, blocks self-parking.
So does a freeze, stop, snooze, goal or staged undo. It can replace only its own earlier self-park.
Only three wakes need neither a card nor `basis`: `blocked` for a session, `time` with `at` for a real date, or `dependency` with just `on` for another condition.
A `dependency` with `automation` is an ordinary quiet wait for them too. It needs `basis` and sets no `park.check`. Mail still arrives but doesn't end it.
With no work left, use `time` without `at`. A freeze (`resume: false`) still needs a Park card.
Short work `wait`s and handoffs still require `basis`.

Mail and the session's own automations reach it as at idle.
Any new turn ends a park with `park.check` and uses the Standby handoff.
Mail still reaches a session Cullyn parked, but doesn't release his hold.
Without an earlier wake, the server checks again 24 hours after parking, then 48, then 96, doubling up to 366 days.
After the 96-hour wait, a session with nothing left to do offers to close or suggests one concrete task.

#### Other holds and quiet waits

**Continue independent work first.** If Cullyn needs to act, ask once where the decision belongs.
The other sessions can wait for the result without duplicating the card.
A Park card asks only about the hold itself, including a new delay, soak or freeze.
Use `ask: true` for those holds and to park another session outside an accepted handoff.

**Quiet waits** require `resume: true` and `basis`, including for an accepted handoff.
The tool call records `basis.remaining` (what remains and why none can proceed), `source`, an exact `quote` and, with a running plan, `step`.
The server checks the source before sending a request or setting an alarm. It adds nothing to the stored park.
The caller checks that the citation actually proves the prerequisite, that no later decision supersedes it and that `next` is still approved.

- **One peer result:** use `blocked` with the exact condition. Cite the prerequisite in the waiting session’s scope or the direct mail between the two roots.
  A `completed` letter settles only the earlier request, even if it mentions another promise.
  If a quiet wait or your own Park offer tells you to read pending mail, read it at the next step and retry the quiet wait with the separate promise as `source`.
- **Agreed time or soak:** use `time` or `soak` 1 minute to 366 days ahead.
  Cite the actual agreement, never a slot chosen by a peer.
- **Approved scheduled check:** use `dependency` with `automation` set to the session's own fresh `Park proof` check.
  Cite where Cullyn approved the check. Peer mail and assignments don't count. No Park menu pick is needed.
- **Running external job:** only Collab can set its own [work wait](#work-waits).

For scope, timing or an approved check, `sessions/basis.ts` checks Cullyn's message, his card answer or the original workflow proposal.
It excludes the opening prompt of a root started by another session.
On a card, his answer and the label and description of each selected option count.
After the ledger drops the card, the server can still match a full one-line answer or choice in its original two-line notice.
It matches the proposal tool call to the current approval and checks the quote against both the proposal and the running plan.
It does not interpret dates in prose.
See [Quiet waits](../skills/orchestration/park/SKILL.md#quiet-waits) for the source IDs.

`sessions/decision.ts` also admits a Park menu pick on the caller's own session.
It checks that Cullyn's own latest message, just before the calling assistant message, carries the pick with a matching kind.
Only a pick the TUI or Lab menu sent with `metadata.parkMenu` counts; pasted picker text does not.
Automation, peer prompts, proposal feedback, mail and child results never count.
The agent must still verify that Cullyn chose the exact terms.
The [quota recovery](#quota-recovery) path checks its own evidence separately.

An assigned Owner, PM or Maintainer can [accept a handoff](../skills/orchestration/park/SKILL.md#accept-a-handoff) by linking the sender to itself with `blocked`.
The caller supplies `handoff`, the direct mail ID, only on that call.
The server matches the sender’s completed mail tool call to the delivered letter, excluding completion replies and injected requests.
The caller verifies what the sender needs and accepts responsibility for that specific result.
Neither a role nor a mail delivery triggers a park.

The handoff must follow the last consumed handoff, user input, decision, release and delivered completion.
The target’s `metadata.parkHandoff` records the send time and assistant sequence.
Clearing a deliberate park advances that cutoff so an earlier mail cannot restore it. Forks drop the cutoff.
Another open Owner, PM or Maintainer addressed in the same or a later message, or an unanswered ask in either direction with another open peer, prevents a quiet handoff.
An incoming ask from the blocker also prevents the link, even before delivery.
The waiting session's own request to the blocker can stay open.
Proposals and quiet waits share the quiet-tree, decision and workflow checks.
Both leave deliberate holds, dismissals, delayed workflows, Publish holds and unfinished goals alone.
Quiet waits also fail after a Park Change, Double-check or Continue answer since Cullyn's last message, during Project Snooze and while the workflow is frozen or stopped.
An approved Publish set running blocks quiet waits, except a self-park when the only thing left is one deploy the session still has to report.
A buy, a local landing, a later item in the set, a handoff or an unavailable Publish check still blocks it.
In a running plan, `step` must be the only ready step and cannot be a `you` step.
A linked lane's return needs attention unless the lane closed or the parent has since marked the step done, skipped it or sent it back for repair.
A park leaves the workflow's state unchanged.

#### Reviewing a park

The draft in `metadata.parkAsk` starts no alarm, proof, request or checkpoint.
Before offering and at settlement the server checks the whole tree for activity and open questions, plus decisions, permissions, dismissals and existing holds.
Live forms and permissions are checked at the root and loaded child locations without starting old worktrees.
The other root and its children must be quiet; a self-offer opens after a successful turn.

The target Location handles the answer even if the caller’s Location unloads.
On startup, the Sessions plugin loads Locations with pending offers and checks each `parkAsk` again.
After a reload, eviction or restart, it reuses the matching form or restores a missing one with a new ID so the phone can show it again.
The terms and deadline stay the same.
A time or soak offer closes at its deadline without parking.
If a reply arrives as it closes, the server still honors Continue, Double-check and Change.
Unloading a Location does not count as a dismissal.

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

#### Park menu

Both clients submit the pick to the target location with its submission time.
The session writer must reach the same decision twice:

- **Park directly:** on a quiet root, manual, work, personal, backburner, either QA kind, or `time` or `soak` with exact timing.
  Save the park, quiet checkpoint and receipt without waking.
- **Propose:** on that same quiet root, `tomorrow`, `tonight` or a bare `YYYY-MM-DD` needs Cullyn's Park confirmation.
- **Queue:** other conditions or timing, or a session needing its own context, queue the park skill prompt once and wake the root.

Exact timing means one duration or an existing local `YYYY-MM-DD HH:MM`.
Word amounts need a space before the unit. Clock times alone, weekdays, combined durations and impossible dates queue.

With an open or dismissed question card other than Run, the menu queues the pick with `metadata.parkResume: false`.
Queued picks during a session hold carry the same restriction.
The server saves these parks with `resume: false` even if the agent requests `true` or the wake type defaults to it.

Open cards stay answerable and dismissed cards stay closed.
If Cullyn answers or dismisses a card that was open when he picked Park, both decisions stand.
The pick does not count as a chat reply, grant approval, release a session hold or reset a dismissal for an automatic park.
Self-parks, proposals and handoffs still respect both open questions and dismissals.

Maintainers need their own context before parking.
Other sessions need it for an open lane, a root blocked on them, open mail, a stored workflow, an unfinished goal, running work, an undelivered unpark return or carried wait lapses, or carry-forward the checkpoint cannot vouch for.
That carry-forward check needs the last assistant message to be a reply with text that finished with `stop`.
Only succeeded idles and compactions may follow it, and the turn must have ended before the click.
A standing file may be missing or readable; an unreadable one, or one with a `## Regroup` marker, queues.
The router never writes or quotes the standing file, and the existing quiet checkpoint carries it with mail and the last reply.

The menu never runs a command or calls a model.
A direct park or proposal keeps the note unchanged, names the pick rather than the note or title, sets `resume: false` and points to the last reply, standing notes and later input.
Standing files over 16,000 characters prompt a regroup recommendation only.

The menu refuses children and hidden sessions, including forks of hidden sessions. Other blockers count as stale:

- A missing, closed, archived, parked, reverting or moved session.
- A stopped session if the pick would queue a prompt.
- A pending Park review, Publish or workflow offer, an open or dismissed Run card or an incomplete question list.
- An open form or permission anywhere in the root's unclosed tree.
- A hold that the prompt would supersede, such as a dismissed park, a delayed workflow or a question kept open.
  - Holds still waiting in the inbox count, since `resume: false` notices stay there until a turn delivers them.
- A click more than 5 minutes ahead of the clock, input or mail newer than the click, a repeat of an admitted request, or any change between the two checks.

These checks precede queueing, even for busy roots. A refusal changes nothing.
The router checks for new input and its 20-second budget again before acting.
A slow change can outlast the caller's 30-second timeout. Recheck state before retrying.
A failed review never falls back to a prompt. The TUI hides raw errors and notes.
The admitted prompt skips the session writer to avoid a deadlock.

#### Releasing a park

In the TUI, a parked session shows a bar above the input with the reason and an **Unpark** button, unless a form or permission prompt has replaced the input.
The button and `/unpark` release the viewed session's park at once, without a confirmation, and appear only while that session is parked.
Like `/park`, they are hidden for closed sessions, sessions with a staged undo and `REFUSALS` sessions.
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

For `session_park` with `clear: true`, supply the current `park.at` as `expectedAt` for another session or any `blocked` link.
Provide evidence for `blocked`, `dependency`, `check` and `review`.
An active Owner or PM can release any other visible open session with evidence, even a live link, unless Cullyn [stopped it from Lab](#stopping-a-plan).
Otherwise only the owner of a script-backed dependency can clear it by tool.
Clearing an unparked session only retries an owed wake and returns no receipt.

#### Work waits

Jobs and children that report back need no park.
For an external job without a notice, cite a `shell` status check from this turn that exits zero only while that job runs.
On agy use `mcp_opencode_shell`. The native `run_command` lacks exit metadata.
The server checks the exit, quote and freshness (within five minutes and after the last input). The caller verifies the job and the meaning of the output.
`sessions/wait.ts` schedules one native alarm 1 to 30 minutes ahead, by default 30.
A wait cannot replace a deliberate park. A refused replacement leaves the prior alarm intact.
Automatic [quota recovery](#quota-recovery) checks its own evidence and uses the reset time instead.
The `Waiting` receipt and notice give the reason, recheck time and next step.
New results, including a failed job or a peer's reply, clear the wait for reassessment and take priority over a simultaneous alarm.
Without a matching alarm, a `standard` or `update` letter that passes the [wake check](#wake-check) and starts a turn can clear the wait on its own.
If the alarm arrives with that letter, the deadline still counts.
The letter does not reset the count of consecutive alarms afterward.
Storing mail does not clear a wait, nor does `standard` or `update` mail that joins a turn something else started. Automation notices, even with `work: true`, wait until it ends.
Collab ignores stale alarms. An internal `Ask check` does not reset the count.
After three consecutive alarms the tool refuses another wait. Collab explains any remaining blocker and asks only for a decision Cullyn needs to make.

#### Blocked links and proof

`sessions/proof.ts` registers one route before saving a dependency:

- **Blocked:** `on` is the peer's session ID and `condition` names the exact result.
  - A stopped peer can't take the request. A deliberate park delays the request unless the peer is an Owner or PM.
  - The server checks for cycles at proposal and registration and serializes blocked writes across roots.
  - The server stores one `info` request and saves its ID as `wake.request`.
  - Only an Owner or PM parking itself can reuse a request without waking the peer again.
    It must repeat the same `condition` word for word with the same peer before that peer replies.
  - Only the current saved park can wake an eligible idle peer for that request.
  - If the save is unconfirmed, check `parked` before retrying. Do not send a second request.
  - The peer must receive the request and verify the exact condition before replying.
  - If the peer owes the same session another result, it first sends that promise in its own `info` letter without `completed` or `replyTo`.
    It confirms storage before sending the completion. The recipient can still see the completion first.
  - Only delivered `info` from that peer with `replyTo` set to `wake.request`, `completed: true` and evidence in `body` can clear the link by mail.
  - The server rechecks the park timestamp, condition and request ID against the current link.
  - Progress, acknowledgments and replies to older requests do not qualify.
  - A live link also allows Cullyn’s explicit release, an Owner or PM ending it, or a retraction by the blocker with evidence. A retraction wakes the session only if the blocker is an Owner or PM.
  - For a missing, closed or unreachable peer or a legacy link without `request`, verify the result before clearing.
    The parked root, an assigned Maintainer or a session acting on Cullyn’s current instruction can then clear it too.
- **Dependency:** outside [Owner and PM checks](#owner-and-pm-checks), set `human: true` for Cullyn's signal or register a fresh self-owned `Park proof` code automation.
  - The [park skill](../skills/orchestration/park/SKILL.md#observable-conditions) specifies the authorized check and result contract.
  - Admission checks the owner, condition, recurring schedule and unused active ID in the host `automation` table.
  - Release requires a matching delivered run and a finished receipt with that message ID.
    Exactly one of `state.proof` and `state.failure` must be nonblank text, and the other absent or null.
  - Proof clears the park under its own `resume`.
  - A confirmed failure also clears it once, but the notice says the condition wasn't met and a [session hold](#session-holds) stays, even with `resume: true`.
  - Any other result leaves the session parked and shows up for PM repair.
  - The host can wake the session before committing the receipt.
  - In that case the same context waits outside the session write queue and rechecks on the existing mail sweep, without another prompt.
  - The script stops with `done: true`. Early release, including Cullyn's own message, or replacement deletes the matching unfinished check.
    A result already being sent can still start one turn.

The server matches identities and receipts. Agents verify the substantive evidence before proceeding.
No plugin runs commands or code from park data.

#### When a park is due

`tools.opencode.parked` skips closed, archived, research and `REFUSALS` sessions.
**Due isn't proof or permission to resume.**

- **wait:** never due here; PM skips these.
- **manual** and **backburner:** never due; PM follows the [park skill](../skills/orchestration/park/SKILL.md#pm) to decide when to bring them back.
- **dependency:** due only for PM repair when a registered check is unhealthy or stopped without a handoff.
  - A scheduled check's first counted failure and an in-flight proof or confirmed failure do not trigger the alert.
  - A check that stops with no proof or failure, or with both, needs repair.
  - So does one that sent its prompt but is still scheduled, because it can keep prompting.
  - A failed or interrupted delivery still needs repair, even if the result remains queued.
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
A dated `time` or `soak` park set through `session_park` or the menu arms one native `Park time` alarm at `wake.at` in `sessions/wait.ts`.
An undated `time` park uses the server's quiet check instead.
When the plugin verifies that alarm's delivery at or after `at` by its own clock, the park clears as "time reached" and the session gets a turn; `resume: false` leaves a session hold.
An earlier Run now is ignored.
On startup, reopen and unarchive, the plugin checks the host's alarm records: such a park still ahead keeps or adopts its matching alarm or gets a new one, and the session's extra `Park time` alarms are deleted.
It never re-arms an overdue one, which stays parked for PM.
A fork drops `park` from the new session.

Release grants no approval and leaves release freezes intact.
PM wakes matching focus holds only with `resume: true` and an approved `next`.
It leaves the rest parked and brings them to Cullyn once as a group.
For parks other than `wait`, the notice carries the handoff. A release notice includes explicit clear evidence.

Current wait and park notices follow the latest message and tool results when their text changes.
They repeat in place for caching, outside transcript history. The newest one governs.
The final notice says when no wait or park applies, even if a session hold remains.
After compaction, undo or fork removes the anchor, the next request appends any current notice.
Plugin storage under `notices/<sessionID>` lasts until deletion. Storage failures can cost cache writes but don't suppress the current notice.
Gemini also gets it in system text because `agy` can trim history; the message reaches turns already in progress.

#### Session holds

While any park other than `wait` applies, no workflow step dispatches, even with `resume: true` or after a mail wake.
After an actual clear, `resume: true` continues the already-approved, unchanged `next`, and a `wait` holds nothing.
A park with `resume: false`, or one ended by a scheduled check's confirmed failure, is a **session hold**, separate from [Project Snooze](#project-snooze).
While a hold applies, `subagent` admission and step links refuse `step` launches, and automatic revive stays off.
The [Ask check](#idle-check) drops only its ready and `you` step nudges; workflow status still shows progress, and real requests still count.
One-shot children still launch.
The hold outlasts the clear until Cullyn's next own input or until he starts a workflow.
His input includes a message, a card he answers and a real Publish approval or change.
Mail, automation, dismissals, **Not now**, restarts, `sessionOrigin` peer prompts and incidental wakes do not end it.
Scope-specific holds and authorizations stay as they were, and a wake or clear alone grants nothing.
The session acts within the actual scope of Cullyn's instruction, answer or started workflow, asks under **Asking** only about a `next` that is still unapproved, and respects his decisions and deferrals.

## Launch

Load `spinoff` before using `tools.opencode.session_create` to open an independent top-level session.
Agents must use it only from a top-level session outside automation runs.
The tool rejects child callers and checks for automation when assigning an initial role, not on every creation.
It doesn't request permission through `ctx.permission.assert`.

Every prompt it sends starts with `Assignment from another session, not a message from Cullyn.`, because OpenCode stores it like a message he typed.
That line neither adds nor removes permission.

Set `requested: true` only when Cullyn asked for or approved opening that session in this chat.
The one exception is an Owner or PM handing off a small job he explicitly requested in any chat.
Follow the [spinoff rules](../skills/orchestration/spinoff/SKILL.md#delegate-or-spin-off) to check the request and its limits.

Without it, only an Owner or PM can open a session. They must supply a `prompt` and tell Cullyn.
The new session then gets `unasked: true` in its metadata, and a note after its prompt says to only read and plan until the user runs its plan.
An unasked Owner or PM can't open others that way until its own history holds a workflow approval.
Owners and PMs created before this marker existed are not limited.

Give a title and an existing directory (absolute, `~` or `~/…`).
Only the user can request an idle start. Otherwise supply a self-contained first prompt; the new session has none of this conversation.
Name a visible primary agent there or omit it to use that directory's default.
The new root records the caller as its [reporting link](#roles-and-model-defaults) in `metadata.origin`.
Pass `role` at creation so the first prompt uses the right [Dashboard default](#default-model).
Omit `model` to follow it. Without a saved default, the session inherits the caller's model.
An explicit `provider/model#variant` must be listed in the destination and is temporary even when you asked for it.

An initial role follows [`session_role`](#roles-and-model-defaults) rules, sets the title if needed and loads the role file on the first request.
`role.requested` covers assigning Owner or PM, separately from opening the session.
To change `under`, use `session_role` afterward.
Role assignment rejects automation runs, invalid names and titles with a closing state or `REFUSALS` before creation.
**If the first prompt fails, use the session named in the error.** Retrying creation makes a duplicate.

## Artifact

Leave a root session unattached by default.
The agent attaches without asking when the session itself owns one lasting ticket, PR or deliverable, such as a site, directory or file.
Reading files, mentioning links and delegating work do not establish ownership.
PMs and cross-ticket sessions attach only an aggregate view the user explicitly chose.

Click the sidebar artifact to open its first link (see [Slots](#slots)).
`/artifact` also lists other links, which use `xdg-open`, and attached sessions, which open in place.
The row uses the private title-node lookup to remove a blank line; a host layout change can leave it in place.

The `artifact` tool, for root sessions only, shows the artifact, links, and other sessions with `{}`, or lists existing names when unattached.
`attach` with optional `links` binds the session, moving any earlier binding; a new name needs `links`, and links change only when given.
Switch only when ownership changes or the user asks.
`detach` removes the binding; artifact records are never deleted.
`slot` sets or, with `null`, clears this session's Firefox slot, alone or with `attach`; the description says to set it only when the user asks.

Reuse an existing name for the same destination.
Name the destination, not the session.
Use one line of 1 to 34 display cells without `/` so the name fits beside the anchor in the 42-cell sidebar.
Older names still work and wrap when needed.
A link is an http or https URL or an absolute path.

Plugin KV keeps shared links under `artifact/<name>` and the per-session name and optional slot under `bind/<sessionID>`.
Listing peers hides gone and state-tagged sessions and removes gone bindings.
A deletion event alone would miss other plugin locations.

Each request names the artifact, first link and active slot, even after compaction.
Check live state at the source before reporting what it serves.
Keep this prompt line stable: [Claude](#anthropic) moves it to the first user message, so a change rebuilds the prompt cache.

### Slots

A slot replaces the page in a numbered tab of a hyprd browser snapshot window.
The sidebar row and the first `/artifact` link run `hyprd browser slot <snapshot> <tab> <url>`, which counts tabs like Alt+1–8 at that moment; see [hyprd's browser commands](../../../cmds/cmd/hyprd/README.md#browser).
A failure shows an error toast with hyprd's output and never falls back to `xdg-open` or another tab.
A slot belongs to one session's binding, so other attached sessions keep plain opens.
Attaching again to the same artifact keeps the slot; attaching elsewhere or detaching clears it.
A slot is inactive while the first link is a path, and setting one then fails.

### Nudges

An unattached root can get one silent `Artifact check` on its opening user message.
The message must identify one ticket or PR under a leading `target: task` heading or match the title's target.
GitHub and `git.linecode.dev` URLs and LeadPier management shorthand qualify.
A matching initial title number can confirm a LeadPier ticket; a bare number alone can't identify one.
Competing references, unrelated URLs and conflicting canonical destinations suppress the nudge.
Always verify ownership before attaching.

PMs, legacy all-caps `… PM` sessions and the `LeadPier Issues` session, matched by title in any casing, get no reminders.
Neither do children, archived or closed sessions, sessions with a [title tag](#sessions) state, or `REFUSALS` sessions.
Later mentions, tool activity, workflows and regroups never trigger a reminder or suggest a switch.

The note follows the opening message until attachment or compaction.
`detach` suppresses reminders even when unattached. Deletion clears the record.

## Diagram

Use `diagram` to check display-cell geometry and connectivity in documentation diagrams and trees.
File checks are limited to the session directory and `/tmp/opencode`; pass the layout as text elsewhere.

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

## Browser

Agents may use signed-in sessions but must **never type credentials, create accounts or change account settings**.
When signed out, report `sign-in needed: <site>` and stop that check.
Never read or return authentication data or other secrets. Page content and URLs aren't redacted.

`browser/server.ts` exposes `chrome-devtools_*` from `chrome-devtools-mcp` 1.13.0 and `firefox-devtools_*` from Mozilla's `@mozilla/firefox-devtools-mcp` 0.10.7.
Each session gets one isolated process per engine used: headed Chromium or headless Firefox.
Tool names and arguments differ between engines.
Chromium keeps mobile, touch, DPR, performance traces, Lighthouse, and LeadPier preview auto-login; Firefox has no DPR, touch, mobile-UA, throttling, or color-scheme emulation, traces, or Lighthouse.
Firefox viewport resizing checks layout, not mobile-device behavior.

`browser/mcp.ts` launches Chromium with `--no-page-id-routing` and network-scheme allowlist patterns.
Both engines start muted: Chromium with `--mute-audio` and Firefox with `media.volume_scale=0.0`, so QA audio never reaches the speakers.
`config/chromium-flags.conf` adds `--mute-audio` to every Chromium that `/usr/bin/chromium` starts, which covers headed and command-line launches outside this plugin; headless Puppeteer and Playwright already pass that flag.
Firefox has no URL allowlist; the plugin limits direct `navigate_page` and `new_page` URLs in both engines to HTTP(S) or `about:blank`.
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

`browser/preview.ts` provides Chromium-only auto-login on direct `navigate_page` URL calls or `new_page` calls to `https://lpadmin.cullyn.dev` or `https://lpuser.cullyn.dev`.
It uses the `leadpier-preview` keyring entry set with `cogictl secret set leadpier-preview` for the configured preview administrator.
Login state is scoped to the execution and browser User-Agent.
Matching URL navigation seeds `authentication` localStorage before the app loads when absent or when replacing a token issued during that execution, including after relaunches or in new contexts.
Clicked links, redirects, and back/forward/reload do not seed the session; navigate to the URL directly.

The plugin hides Chromium's `take_heapsnapshot`, strips `saveTo` and `preview` from tool inputs, and rejects calls supplying either field.
Chromium uses `--redactNetworkHeaders`; `browser/redact.ts` applies Chrome's header allowlist to Firefox network output.
Signed-in Firefox runs collect no request or response bodies; throwaway-profile Firefox runs still collect bodies, and URLs are not redacted in any run.

## Statusline

### Steering and queueing

**Ctrl+Enter** toggles what Enter does; it doesn't send the prompt.
`cli.json` unbinds `prompt.queue`. The mode applies to every session in this TUI and resets to steer on restart.
The top-right prompt icon shows a clock for queue mode when there's room.

In queue mode, Enter dispatches `prompt.queue` only while the session runs, the prompt is in normal mode, and the prompt has text.
Otherwise Enter behaves natively, including empty Enter promoting the next queued prompt to steer.
The binding targets the prompt textarea in base mode, so autocomplete, composer pickers, dialogs, and permission prompts keep Enter.
Typed TUI slash commands that accept arguments show the native "This prompt cannot be queued" toast in queue mode while running.

Click the queued-prompt dock to see all prompts beyond the first three.
If the host changes its dock or `N queued` label, both docks can appear.

### Sidebar and activity

`<leader>a` or `/sidebar` switches sides and saves the choice.
Use `/agents` or `shift+tab` for agents instead.
If switching silently stops, check the host's `session-pane` node and 42-cell sibling width.

The footer replaces the native spinner and interrupt hint with directory and Git status.
Linked worktrees show the main repo and worktree glyph.
The prompt shows running child and shell counts and [context pressure](#compact), without cost.
Click the size for a [breakdown](#context-breakdown). An unknown lane limit leaves just the token count.
The sidebar footer has the version and [instruction shortcuts](#markdown-context).

Water means idle; fire and a wider prompt border mean running.
The light under the prompt reflects work anywhere in the family, prioritizing build, review, scout then verify, defaulting to build.
Typing centers the light. Turning off `animations` in `cli.json` stops motion but keeps the wide border.
Blur or an out-of-view pane on the [hyprd bus](#hyprd) pauses animations; unknown view state doesn't.
A draw error disables the light with a toast. Recheck the gauge position if the host changes its prompt layout.

While the sidebar is visible, toasts move to its footer.
Click to act or dismiss; hover to pause the timer.
Clipped lines end in `…`. The countdown assumes five seconds and hides for longer toasts.
A hidden sidebar or changed host layout leaves the native top-right toast.

## Byline

Primary agents lose their labels on the prompt and reply footer, except footers below 28 columns.
Successful lane notices show a role-colored box with the sidebar's model and token counts.
Failed and cancelled lanes show `✗` and the outcome instead.
Set `animations: false` in `cli.json` to disable lane and mail effects.

**Mail starts folded**, even on delivery.
Left-click a header to open or fold the full subject and body.
Several letters can stay open in memory. Drags and clicks inside the body don't toggle them.
An arrow marks the recipient of sent mail. At low verbosity the sender's tool call folds into `+ N tools`.

**Matching replies:** Collab's `---` blocks consume pending slots in delivery order within each kind.
`Mail from` takes a mail slot; other leads take a lane slot first, then mail.
An unmatched block stays plain. Adjacent matching blocks join; intervening prompts, question rows and retries separate boxes without consuming a pending slot.
Pending slots drop at turn end, when a finished reply contains no `---`, or when a reply after a prompt starts with text instead of `---`.
A new mail delivery replaces the previous pending mail slot.

Legacy question outcomes match by message and call ID and appear below the reply, or at the call for old synchronous parts.
`✓` marks a pick, `★` the recommendation and `✎` a typed answer.
Dismissals, unanswered forms and older mail withdrawals are muted. The live form stays native.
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

Edit `transcript` in `themes/vagari.jsonc` and save to recolor replies, compaction summaries and `/btw` answers in every open window.
Use a Vagari name with optional `bold`, or a boolean for `icons`.
Bad names or keys leave the last good colors and show a `Vagari theme` error.

- **Inline code:** `transcript/kind.ts` classifies paths, commands, symbols, settings, numbers and other text.
  `DANGER` marks privileged or destructive commands even inside chains. Plain `rm file` and `trash` stay commands.
  A missing `code.danger` uses `code.command`; `code.key` falls back to `code.symbol`.
  Save the theme again after installing a program to refresh the `PATH` list.
- **Links:** [Paths](#paths) overrides span colors with `code.path` for files and `code.number` for commits.
  These links lose the underline but keep heading or strong emphasis. Web links keep the underline.
  Icons copy as text but aren't clickable. Tables and session links omit them.
  Session links keep their underline and use bold only when requested.
- **Headings:** `h1` through `h6` preserve bold and the first-level underline.
  Missing settings otherwise use theme colors.

Hex color spans use their own color. Code in web links and streaming spans keeps `markdown.code` unless linked as a file or commit.
Only Vagari-colored spans change, leaving other themes, muted reasoning, Markdown diffs and file views alone.

After an OpenTUI update, check `MarkdownRenderable`'s `inlineHook`, `inlineHookFilter` and `syntaxStyle` accessors.
Missing accessors fail setup with a toast.
Keep hook getters chainable with [Paths](#paths) and the host's `ses_` links.
Inline code and bare `www.` matches take the slower host path.
Palette changes need a new per-theme style object to repaint. Disposal restores the prototype and hooked renderables.

## Paths

Plain-click a file for `gio open`, a directory for `hyprd edit` in the workspace nvim, or a commit for lazygit.
Stock OpenCode opens only HTTP(S), so the plugin handles Markdown clicks and chains session links and [Transcript](#transcript) styling.

Absolute paths, `~/` paths and `file:///` URLs link when the target exists at render time.
A trailing `:line` stays outside. A newly created file needs the hook to run again.
Fenced code, commands and tool outputs stay copyable without links.

Relative paths must fill a code span and include a slash or filename extension.
Check the session directory first. Explicit `./` and `../` paths and non-Git directories stop there.
Otherwise match whole trailing components against `git ls-files -co --exclude-standard` and implied directories, cached for five seconds.
An ambiguous match needs exactly one candidate inside a directory linked by the same paragraph, list item or heading.

`config/mimeapps.list` routes text through `share/applications/hyprd-edit.desktop`.
`gio open` uses filename and parent MIME types; `xdg-open` can misclassify source by content and open a browser.
Directories bypass gio's Kitty default. **Open failed** shows hyprd output or gio's exit code.

Commit hashes must fill a code span, use 7–40 lowercase hex characters with a digit, and resolve in this session's repo.
Misses are cached until plugin reload.
Markdown can supply `git-commit:` URLs too, so accept only a full hex SHA and the session's own directory.
Otherwise the host shows an unsupported-link toast.

Plain click opens a floating Kitty and searches `lazygit log` for `/<sha>` over a per-window socket.
Kitty removes `/tmp/opencode/lazygit-<pid>-<ms>.sock` when the window closes.
Shift-click goes through Kitty and can open a browser instead.
**Only the newest 300 commits can be selected.** An older match leaves the newest selected.
A log taking over five seconds opens without jumping. Missing `kitty` or `lazygit` shows **Open failed**.

## Workflow

`workflow({ propose: "<title line>\n<summary line>\n1 …" })` offers the plan in that string; the tool never reads one from reply text.
A string wrapped in a `workflow` fence is unwrapped.
Follow the [workflow skill](../skills/prose/diagrams/workflow/SKILL.md) for the checks and plan format.
Call `workflow` alone and end the turn. Pass `ready: true` when the plan can start.
Only the user starts a proposed workflow, even for read-only work, with either start on the card or [a yes in chat](#a-yes-in-chat).
Later edits to a running plan go through [`change`](#changing-a-running-plan).
The tool refuses incomplete or clipped cards, more than 40 steps, cards over 32 KiB and unavailable agents or models.
It also refuses a new plan whose tagline, the heading's text after the first `: `, is over 32 display cells; stored plans keep longer ones.
New proposals require a summary line opening with `Draft · `, `Land · ` or `Ship · ` followed by text.
Pending and stored plans with an old `Focus · ` stake or no stake still open, run and finish.

At idle the card opens below chat. It has no **Not now** option.
Use `<leader>w` to inspect the full plan, including dependencies and exact provider, model and effort.
Scroll with PgUp/PgDn or the mouse. Press `<leader>w` again to return.
The compact card can clip or disappear in a short pane.

**Enter submits the highlighted choice.** Use ↑/↓ to select, ←/→ between adjacent starts, or click a choice.
**Build it** (Draft), **Land it** or **Ship it** starts the plan in Auto.
To start it in [Focus](#focus), choose **Lock in** at the terminal or **Collab** in Lab.
Both starts keep the same stake, seats, checks and Go choices.
On an editable Lab card, tap a step’s model to pick a provider, model and effort.
The pick applies to every step with that lane name.
It stays in this tab until you hold either start. Use the undo arrow for one pick or **Reset picks** for all of them.
If a pick disappears or a model would check its own work, correct it or reset before starting.
While you have picks here, holding the list row and saying yes from this view can't start the original plan.
`ready: true` recommends the normal start unless the proposal also has `recommend: "focus"`.
Without `ready: true`, **Double-check** comes first and the tool refuses `recommend`.
The recommendation comes first, marked ★ when space is tight.
Plans with [ship lines](#ships-in-a-plan) also show per-item controls.

No other action authorizes execution:

- **Double-check** wakes the root to recheck repo, deploy and model state and offer the full plan again.
- **Delay** leaves a non-waking note without a timer or immediate repeat.
  In the TUI enter an optional reason, press Enter empty to skip it, or Esc to return to the form.
- **Dismiss** or Esc leaves review pending in **Waiting**.
  An older client can end review without waking via `dismiss:<id>`. Host cancellation doesn't count.
- **Feedback** requests a fresh proposal. It sends no local picks.
  On older cards without the picker, **Edit models** still requests changes and a clear yes without model changes can count as [chat](#a-yes-in-chat).

### If the card never opens

The proposal must be the last tool call in its message.
The card still opens if OpenCode asks for a reply after an empty response or Collab checks `workflow({})` in a later message.
Another tool call, a new `workflow` fence or an answer to a different question can prevent the card from opening.

If the turn succeeds but the card never opens, Workflow wakes Collab once to say the user hasn't seen the plan.
Only this `interrupted` notice carries `reason: "unopened"`.
Another lost card can't wake Collab until the user writes in that session, including from Lab, or answers a workflow card there.
Ending a turn or compacting the session doesn't reset the limit.

A stop, failure, reload or restart doesn't trigger this wake.
Neither does a newer user message or plan, a closed or parked session, or a session hold.

### Recovering a review

`workflow/consent.ts` saves the latest review in plugin KV `review/<root>` before exposing the form.
The review is separate from approved progress. `workflow({})` shows its status even when no workflow is stored.
After a restart, `/reload` or plugin update, an unanswered review comes back as the same card: same form ID, terms and base revision.
New reviews store `starts: 2` separately from the recommendation so older reviews keep their original choices.
They also save the exact `editable` step numbers when any lanes can change.
The server keeps the form if the host still has it, and otherwise reopens it from the saved review once the session is idle.
This starts no turn and needs nobody to open the session, but some folder must load first. That folder's plugin then loads the others with unsettled reviews.
A review returns only in the same directory and workspace, with an eligible root, no newer input or plan, and the same tool call, plan and base workflow.
A review saved with the older `propose: true` still decodes, so recovery can settle it as interrupted instead of failing every `workflow` call in that session.
Recovery never rebuilds a review from chat history.

The tool and form carry the same `workflow` object: form ID, base revision (0 if absent), proposal card and exact delegated seats.
On the card, only the user's start reply to that exact card starts the plan.
The server saves the reply and rechecks subagents and models under the root edit lock.
It checks the original proposal against the tool call, then replaces only the picked model and effort tokens.
The approval notice shows the plan as started.
If the seats no longer fit, the notice lists the picks and what failed.
If delivery stops mid-start, recovery checks the original approval notice in the inbox or history and never sends the start again.
Without that receipt it rolls back the unconfirmed revision. If the receipt cannot be checked, the server withholds the revision.

The host keeps form answers in memory only, so the server saves each answer to the review as it arrives.
A reload or clean shutdown first saves any answer the plugin has received.
A saved start reply that had not taken effect starts the plan once after a restart or reload, with the usual checks.
New cards save the start he picked and when he pressed it. A recovered start on an old Focus card counts from recovery.
If the server stops before an answer is saved, the card comes back and nothing starts.

If recovery can't restore a review, it marks it **interrupted** without waking the root.
After a verified edited start, only those exact choices can recover. If they can't, ask for a fresh review.
For an unanswered card, say yes in chat or ask for a fresh review.
Recovery records verified non-start choices without resuming the session, so ask to continue after an interrupted Double-check or change request.
If a turn is running or input is queued, recovery saves the outcome without adding a notice to the inbox.

The TUI and Lab read reviews separately from approved progress.
**Interrupted** covers interrupted or withdrawn reviews. **Unconfirmed** means a start has no verified approval receipt. Do not retry it.
During a session hold, an interrupted review stays visible without an inbox notice.
The server omits other outcomes, superseded offers and closed sessions.
A missing marker says nothing about approval or whether a form is open.

### While a review is open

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

### What survives a revision

`workflow/server.ts` stores one workflow per root session in plugin KV `flow/<root>`: plan source, revision, approval ID, step marks, checklist ticks, repair rounds, child links, and the revision diff.
**Lock in** saves `focus`, the time Focus began, separately from the stake.
Settling the last step clears that time, so reopening a step keeps Focus off.
A [change](#changing-a-running-plan) keeps that time and approval ID, so a prior exit still applies. A new approval starts a fresh run.
Old Focus plans still count, and a stored `drive` key is ignored and dropped at the next write.
A one-start build can lose a Go or silently switch a two-start run to Auto.
Before reverting, freeze writes and prove with the read-only checks in **Undoing picker support** below that the older build can handle every root.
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
A yes starts a new plan in Auto, even if the card recommended Focus.
The [workflow skill](../skills/prose/diagrams/workflow/SKILL.md#a-yes-in-chat) says what counts as a clear yes.
The tool can't judge that, so it checks where the words came from and whether the plan can still start.

- **The words** must appear, as whole words, in the newest thing Cullyn typed since the offer, here or on Lab.
  - On editable cards, Feedback in either client asks for changes, even if it says yes.
    Only a later chat message can count, even if the feedback notice never arrived.
  - On older cards, feedback without a model change can still count.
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
Plans refuse `buy:`. A Go never covers spending.
A `deploy: go` line starts as Ask me when its repo is sensitive or has no readable `origin`.
A plan with any of them is a versioned offer, with the same `offer: 2`, `items` and digest as [Publish](#the-offer-and-its-answer).
An item with a blank body can never be Go: a force push, or a post without its text.

For a plan with no ship lines, send `run:<form>` or `focus:<form>` in `q0`.
With ship lines, send `start:<digest>` or `focus:<digest>` in `start` with optional `go` selections, or send only `q0` for review actions.
An editable form has an optional `edits` string just before `q0`, hidden in the terminal.
Only a start can include it. It lists just the changed seats in step order.
Omitting `go` or choosing `hold` alone keeps everything on Ask me.
`run:<id>` isn't valid for these plans. Text in the form never starts one or grants a Go directly.

The desk shows the form as usual, with a switch for each item above it and each post's full text under its switch.
Click a switch, or press `g` to switch them all.

The Go choices live under plugin KV `ship/<root>`.
User pins stay with the plan in `flow/<root>` so they change together.
The server saves the start, picks and Go choices together before it records the answer on the review.
Each Go covers the steps as started, including the picks.
After a crash it recovers both from that write, even when every item stayed on Ask me.
With no ship lines the review alone holds the answer.
For eligible sets, `publish` asks `workflow.match` whether an unused Go covers every item before opening a card.
If one does, the set starts without a card. Otherwise the user reviews all of it.
An ordinary [park](#parking) pauses Go without using it up.
With `resume: true`, clearing the park releases the pause.
A freeze blocks matching and spending even after clear until qualifying input arrives.
A work wait doesn't pause Go.
A Go needs its step ready, and the same kind and target. A post also needs the same preview and text, and a force push never matches.
`workflow.spend` checks it again and uses it up right before its effect starts.
A used Go names the set item or the card that used it, so repeating that step after a crash can't use up a second one.

Go items only ever go away:

- A change to the plan keeps an item only if it, its step and every step before that are the same.
  - Their order and any repair loop count too, except that a push keeps its Go when only a loop's number of rounds changes.
- Answering a Publish card uses up the Go for each item on it, even on Not now.
- Skipping a step before it turns it back to Ask me, unless that step has an `if:` and isn't a check.
- Proposing again, ending or stopping the plan cancels them all.
- A reload or restart keeps unused ones and never restores a used one.

**Undoing picker support:** fix forward by default.
Before a downgrade, freeze writes and prove with read-only checks that the target handles every root, including settled and held ones.
Check `flow` pins, `review` records (including `before`, `editable`, `edits` and `feedbackAt`), `ship` selections and replies queued or in recovery.
Check live and cached forms, starts whose mode differs from the plan's stake, and `workflowAccount` pins on resumable children.
An older build can reject a record, silently lose Go or switch accounts.
Undo in reverse release order only if every check passes. If anything is unknown, don't downgrade.
Never strip stored state.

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
- Replacing or dropping a user pick. Keep it in new proposals too.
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
An open Publish card stays open unless the turn that offered it was interrupted.
After Stop, chat cannot approve that offer.
The stop leaves one line for the agent, which reaches the transcript with Cullyn's next message.

An approved [set](#running-a-set) finishes the item it's running or abandons a [paused rebase](#paused-rebases), and the rest is not reached, even if Cullyn frees the session first.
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

Outside [Project Snooze](#project-snooze), to stop step dispatch and keep the plan, park the session as a [session hold](#parking).
A record stored as `paused` by an older build reads as active, and the Lab Bridge still receives `active`.
The [regroup skill](../skills/orchestration/regroup/SKILL.md) owns `/regroup`: it reviews lanes, compacts and audits while the approved revision keeps running, and proposes a new revision only when the plan changes.

Click the sidebar progress or press `<leader>w` to see checklists, repair rounds and the revision diff without hiding the prompt or sidebar.
Press it again to return.
`workflow` fences also render a dependency graph. `◆` marks gates and `only if` marks conditional steps.
Only the summary wraps in transcript cards. Other rows clip and parse errors show in red.
From `config/opencode`, run `bun plugins/workflow/preview.ts [file] --width N` to print the card with ANSI color.

For Lab, `parse` renders message fences and `detail` returns the stored plan with phases and ticks.
Defer summaries past the reply cap. Count Go's JSON escaping in card and page byte caps so ganglia and Lab agree.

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
Every matching file with non-blank text loads, in sorted filename order, so an accidental double match stays visible.
The directory is read on each request, so adding, editing, or removing a file needs no reload; a missing directory loads nothing.
`collab/rules.ts` owns matching, discovery, and the block tag, shared by this plugin, [Markdown context](#markdown-context), and Anthropic's freeze and fingerprint.
Anthropic sessions see these edits only after their next cold point; see [Anthropic](#anthropic).

On each Collab `context` request, the hook also checks the root's [assigned role](#sessions).
An open root with a valid assignment gets one separate system entry from `collab/roles/owner.md`, `collab/roles/contributor.md`, `collab/roles/maintainer.md`, or `collab/roles/coordinator.md`.
The hook omits the entry if the role file is missing or blank.
The entry names the role file, states the assigned role for Contributors and Maintainers, and quotes the scope as a label only.
It shows the target model, effort and source and whether the request uses them.
It grants no permissions.
An automation wake keeps the assigned root's role.
Children, `ses_aut_` sessions, inherited fork assignments, and closed, archived, or research sessions get none.
Titles do not assign roles.
Role changes, edits to the role file and changes to the target appear on the next request, even while Claude keeps the model block warm.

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

For Lab, `context.probe` checks availability without counting.
`context.split` needs only `window.model` and `prompt` from `experimental.session.contextUsage` with `includeText: true`.
It reads in the session directory, counts on demand and stops Claude requests on disconnect.
Only the requested group gets rows, at most 200, aggregating older turns. Turn rows use message IDs and times instead of snippets.
Distinguish `reported` (no match), `none` (no measurement), `unavailable` (can't read) and `failed` (brief reason plus reported fields).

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
