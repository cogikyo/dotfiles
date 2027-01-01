# hyprd

Hyprland daemon and CLI.
Connects to Hyprland's IPC sockets to manage windows, workspaces, and sessions, then exposes commands over a Unix socket.
CLI-only tools (dictation, voice, screenshot, and VPN) run directly without the daemon socket.

## Structure

The entrypoint, daemon, and event dispatch live in `cmds/cmd/hyprd/`.
Domain packages live in `cmds/internal/hyprd/`, with direct dictation, voice, screenshot, and VPN commands under `cli/`.
The user units are `hyprd.service` and `hyprd.socket` in `config/systemd/user/` at the repo root.
In the table below, domain paths are relative to `cmds/internal/hyprd/`, entrypoint files to `cmds/cmd/hyprd/`, and config paths to `cmds/`.

## Where to find things

| Task                                               | Start here                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| Startup sequence / "what happens when hyprd boots" | `session/init.go` → `Init.Execute`                                             |
| Session definitions (dotfiles, leadpier, cogikyo)  | `config/hyprd.yaml` → `sessions.*`                                             |
| How a session maps to windows                      | `session/layout.go` → `Layout.openSession`                                     |
| Window types that make up a session                | `cmds/internal/config/hyprd.go` → compiled `ThreeBody` map                     |
| Which session opens on which workspace at boot     | `config/hyprd.yaml` → `sessions` entries with `init: true`                     |
| Command routing (CLI → daemon)                     | `main.go` → `daemon.go` dispatch table                                         |
| CLI-only tools (no daemon socket)                  | `cli/` — dictation, voice, screenshot, VPN                                     |
| Dictation placement / caret reporting              | `cli/dictate.go` → `ime/`                                                      |
| Hyprland event → state update                      | `events.go`                                                                    |
| Adding a new daemon command                        | add file in `wm/`, register in `daemon.go`                                     |
| Adding a new CLI-only tool                         | add file in `cli/`, register in `main.go`                                      |
| Notification server, styling, and sounds           | `config/hyprd.yaml` → `notify.*`, logic in `notify/notifier.go`                |
| Notice state, toasts, and activation               | `notify/store.go` — open notices, history, toast and focus routes              |
| Kitty tab profiles (editor/agents/leadpier)        | `config/hyprd.yaml` → `tabs.*`, logic in `kitty/select.go` + `kitty/manage.go` |
| Interactive session picker                         | `session/picker.go` → `Picker.Execute`                                         |
| Firefox session snapshots                          | `browser/` — snapshot, restore, profile discovery                              |

## Startup flow

`hyprd init` imports the Wayland environment into systemd and D-Bus, starts the session target and user services, waits for the daemon socket, and sends `init`.
During the Hyprland session, `hyprd.socket` keeps `/tmp/hyprd.sock` open and brings `hyprd.service` back even after a manual stop.
Logout stops both units.
After a crash, systemd waits 100 ms before each restart, with no start limit.
If systemd supplies no listener or an older binary has removed its socket, hyprd listens on the same path itself.

The daemon applies the saved wallpaper mode and optionally waits for the network.
It waits for unlock before it restores eww widgets and the initial browser layouts, opens configured sessions, and selects the initial workspace.
It also starts Spotify and, if the display profile allows it, GLava.
Boot apps open after the password unlocks the session.
This prevents `misc:session_lock_xray` from showing new windows beneath a lock client that has not mapped yet.

greetd logs in `cullyn` automatically once per boot and starts Hyprland with `--locked-cmd "hyprd lock client"`, which locks before any output appears.
`start-hyprland` preserves the lock command on crash restarts, including safe mode without `hyprd init`.
The first lock-screen unlock also unlocks the login keyring.
After logout or a session ended by hyprd for repeated lock failures, greetd shows the `agreety` text password prompt, which starts Hyprland unlocked.

## Commands

```bash
hyprd                    # start daemon (foreground)
hyprd init               # import env, start services, run boot sequence
hyprd status             # check if running
hyprd status --json      # full state dump
hyprd rebuild            # rebuild binary and hot-restart (preserves state)
```

### Rebuild

`hyprd rebuild` builds from `~/dotfiles/cmds` or `$DOTFILES/cmds`, installs `~/.local/bin/hyprd`, saves runtime state, and restarts in place.
The daemon passes systemd's listener through the restart so new requests queue until the new binary accepts them.
It uses `internal/gobuild` settings shared with `dctl update cmd` and ISO builds: `-trimpath -buildvcs=false`, `CGO_ENABLED=0`, empty `GOFLAGS`, and `GOWORK=off`.
It refuses during a full lock, an active OpenCode refresh job, or a session open.
Use a scratch build for build-only checks; `hyprd rebuild` changes the running daemon.

### Window management

```bash
hyprd monocle                # toggle zoom and park the other layout members
hyprd float                  # toggle floating, centered at monocle size
hyprd split cycle            # cycle narrow, even, broad (reversed on broad-start workspaces)
hyprd split wide             # wide from start, mobile (if set) from wide, otherwise start
hyprd split default          # return to the workspace's starting preset
hyprd hide                   # move slave to special workspace
hyprd swap                   # exchange master/slave positions
hyprd cycle left|right       # cycle monocle windows, otherwise focus left/right
hyprd ws <n>                 # switch workspace with its transition animation
hyprd ws up|down             # move active window between workspaces 1..6, skipping music (6)
hyprd focus <class> [title]  # focus window by class, unhide if needed
hyprd bg static|video        # save and apply the wallpaper mode
```

`static` stops mpvpaper so hyprpaper's still shows, and `video` starts mpvpaper if it is not running.
hyprd saves the mode in `$XDG_STATE_HOME/hyprd/bg` (default `~/.local/state/hyprd/bg`); a missing file means video.
Init and lock release apply the saved mode.

On a machine with a battery, video and lock-time desktop GLava run only on AC power, which hyprd reads from `/sys/class/power_supply`.
It counts as on battery when a system battery reports `Discharging` and no Mains supply is `online`; USB supplies are ignored because a USB-C peripheral can report `online` while the battery drains.
The daemon polls that every 2 seconds and converges on each change and at startup, so `hyprd rebuild` also stops a video or GLava that the current power state forbids.
On battery the wallpaper stays static outside the first 60 seconds of a full lock, while the saved mode stays `video`, so plugging in restores it.
Unlocked GLava follows the display profile's `glava` and stops in share mode.

Monocle zooms the focused tiled window and parks its peers, including any shadow, as floats at the same size on `special:mono<n>`.
Its size uses the display profile's `monocle` fractions of the focused monitor's usable area, capped by the active outer gaps.
`hyprd swap` and `hyprd shadow` change roles without leaving monocle; `hyprd three-body <name>` and notification focus zoom an existing monocle member in place.
The left/right focus keys (`hyprd cycle left|right`) cycle through the entry order without changing roles.
Run monocle again to restore the tiled layout with the current master/shadow roles.
After a monitor hotplug, hyprd re-places monocle windows and re-centers off-screen floats at their current size.

### Three-body & shadow

```bash
hyprd three-body editor      # focus/launch editor window
hyprd three-body agents      # focus/launch agents (checks notifications first; under fullscreen, only pane notices)
hyprd three-body browser     # focus/launch browser window
hyprd shadow                 # toggle active/shadow slave
hyprd shadow list            # list windows parked on shadow workspace
```

Each workspace has a master, one visible slave, and at most one shadow parked on `special:shadow`.
The shadow floats at its workspace's slave size, so a toggle or `hyprd swap` trades slots without resizing the app.
On workspaces 1–5, a third tiled window becomes the visible slave and parks the previous slave as the shadow without changing the focused workspace.
If at least two of the three windows are Firefox windows, all three stay tiled.
Further windows tile normally.
`special:shadow` is never shown.
Outside monocle, focusing a parked window swaps it into its own workspace's slave slot instead, and an unowned one tiles on the target or active workspace.

### Grok Bot

```bash
hyprd grok-bot [x|trend]         # focus the pool's workspace (opens it if not open)
hyprd grok-bot open [x|trend]    # open the pool on its workspace without stealing focus
```

hyprd identifies the `x` Grok Bot window by `--remote-debugging-port=9223` and isolates it on the named workspace `grok-bot-x` (floating at monocle size, centered, like `browser-qa-<slot>`).
The `trend` instance (`--remote-debugging-port=9222`) stays on workspace 1 under three-body.

### Sessions & layouts

```bash
hyprd layout --list              # list sessions grouped by workspace
hyprd layout <name>              # spawn windows for a named session
hyprd layout <ws>                # open the active session for that workspace
hyprd layout set <ws> <name>     # set active session for a workspace
hyprd picker open                # open interactive layout picker overlay
hyprd picker close               # close picker without action
hyprd picker confirm             # confirm selection
hyprd project <args>             # project path management
```

### Tabs

```bash
hyprd edit <file>                # focus workspace nvim and open file
hyprd tab <1..8>                 # select tab in the focused window (Firefox skips closed groups)
hyprd tab <1..8> group           # open or close Firefox tab group n in the focused window
hyprd tabs init <profile> <pid>  # launch configured tabs and close the launcher tab
hyprd tabs refresh <name> <pid>  # close and recreate the selected tab
```

**Tab refresh closes the tab and its running processes before creating the replacement.**
Save work before running it.

### OpenCode

**`now` bypasses input-safety gates and can discard unsaved input or interrupt running work.**
`queue` and `now` stop the shared OpenCode service; relaunched TUIs start it again.

```bash
hyprd opencode queue          # wait for three quiet polls, refresh, notify on completion
hyprd opencode now            # bypass gates, refresh immediately, watch progress
hyprd opencode recycle        # recycle eligible TUIs without stopping the service
hyprd opencode status [job]   # show active or named job as JSON
hyprd opencode cancel [job]   # cancel a waiting or queued job
hyprd open <kitty-pid> <pane-id> <session-id> <dir>
hyprd workspaces <kitty-pid> [<dir>...]  # caller's workspace, then each directory's workspace
```

OpenCode's [Open and Recent pickers](../../../config/opencode/plugins/README.md#sessions) route sessions by project workspace.
Both verbs require absolute directories.
Directory lookup uses the longest configured session project prefix under `~`; `init: true` wins ties, then the lower workspace number.
Unmatched directories use `open.workspace`, set to 4 in `hyprd.yaml`.
`workspaces` returns space-separated workspace numbers in argument order, starting with the caller Kitty's workspace.

`open` always targets `build` (tab 2) in the project's agents Kitty, even if another tab shows the session.
From that pane it returns `here` so the picker switches sessions locally.
From any other pane it sends the target TUI a `navigate` event, focuses the pane and waits for confirmation before returning `opened <workspace> build`.

Hyprd starts the agents Kitty or restores `build` if missing.
At a login zsh prompt it starts `c --session` in that pane.
If the tab is split or runs another program, `open` reports an error and leaves the other tabs alone.

Opens share a reservation with recycling, refreshes, and hyprd restarts.
The daemon has a 50-second deadline against the plugin's 60 seconds, but a stalled Kitty or Hyprland call can still focus a window after the deadline.

Every 10 minutes, hyprd silently attempts to recycle OpenCode TUIs at least 4 hours old, unless a refresh job or hyprd restart is in progress.
It closes each eligible TUI and sends ` c --session <id>` to its pane's login zsh, or ` c` for Home when no valid session is selected.
Manual `recycle` uses the same gates without the age limit; `hyprd opencode status` shows auto results and per-pane skip reasons in `last_auto`.

Recycling skips panes in view or out of view for less than 60 seconds, panes with unsent prompt text in any session or Home, displayed unresolved permissions or forms, previously displayed unresolved forms, multiple OpenCode tabs, or no login zsh.
Unknown gate facts and missing or stale TUI reports block recycling.
If draft tracking first loads more than a minute after the TUI starts, it cannot see earlier hidden drafts.
Hyprd treats its draft status as unknown until you close that TUI and start a new one.
The statusline's working animations pause while the pane is out of view.

### Lock

```bash
hyprd lock full        # supervise the Quickshell session lock
hyprd lock client      # replace this process with the lock client (no daemon needed)
```

`hyprd lock client` runs locally without a daemon socket and replaces the process with the same `qs -c lock` command and environment used by `hyprd lock full`.
When the daemon starts, it adopts the client marked with `LOCK_MODE=lock` so unlock restores workspaces and widgets as usual.

`hyprd lock full` starts supervision asynchronously for `qs -c lock` with `LOCK_MODE=lock`; returning does not confirm that the session is locked.
The CLI waits without a timeout and keeps a private receipt open in `$XDG_RUNTIME_DIR` for each press.
Hyprd renames that file to the lock intent when it accepts the request, or writes `acquired` to the receipt if the screen is already locked.
If the connection breaks before the reply, the CLI retries only when its receipt shows neither result.
With an older daemon or no usable receipt, the CLI can only retry a lost reply.
A request while the session is locked or locking does nothing; one made after it unlocks, while the old client is still closing, stops that client and locks again.
The UI lives in `config/quickshell/lock/` at the repo root, and Quickshell's stdout and stderr are forwarded to hyprd's stderr.
Before each new launch, hyprd enters `lockbarrier` and keeps that submap until the launch emits `lock-secure: acquired`; a client that misses the 5-second deadline is stopped and retried.

Failed launches that never acquire the lock or fail in less than 3 seconds count as strikes; an acquired launch that fails after at least 3 seconds resets the count.
Three consecutive strikes trigger an attempt to end the session; if that fails, hyprd reports the error and continues retrying.

After acquisition, normal release requires exit 0 and an unlocked compositor; an `Aborting lock.` line prevents release and triggers a retry.
A watchdog checks for unlock every second and stops a client still alive 2 seconds after unlock is observed, allowing release without exit 0 unless an abort was logged.
There is no manual unlock command.

`$XDG_RUNTIME_DIR/hyprd-lock-$HYPRLAND_INSTANCE_SIGNATURE` preserves lock intent across daemon restarts; recording errors are logged.
The file's `user.hyprd.workspace` attribute keeps the original workspace through relocks and restarts until release removes the file.
Startup resumes pending requests and supervises surviving Quickshell clients marked with `LOCK_MODE=lock`, releasing only when a prior acquisition was recorded or observed and the compositor is unlocked.
Only a lock observed by the new daemon lets a relock request stop an adopted client immediately after unlock.
Otherwise hyprd gives the client 5 seconds to lock before stopping it if the compositor is still unlocked.
Startup also relaunches a lock when the compositor is locked without a client, and refuses to start if there is neither a client nor recorded intent and the lock state cannot be read.
`hyprd rebuild` refuses while supervision is active; a lock requested during its restart handoff is deferred to the restarted daemon.

On the first launch, the desktop cover runs after hyprd enters `lockbarrier` and before the lock client starts, with 2-second timeouts on cover helper commands.
It saves the workspace, switches to the empty workspace 7, stops desktop GLava when on battery, tags the remaining GLava windows `lock`, holds notification toasts, closes eww widgets, and applies the saved wallpaper mode.
The `glava-lock` rule in `config/hypr/hyprland.lua` drops tagged desktop GLava windows to 0.01 opacity.
The opacity stays above 0 because Hyprland skips drawing a window at 0, which stops its frame callbacks and would stall GLava.
Release removes the tag, restarts desktop GLava if the display profile wants it, restores the saved workspace, applies the saved wallpaper mode, restores widgets, and toasts the newest held notice.
It also reconnects the configured Bluetooth device, except when releasing the greeter's boot lock.
Lock and release do not touch Spotify or other media players.

Hyprland's `misc:session_lock_xray` keeps the wallpaper layers rendering under the transparent lock surface, so the lock shows the live wallpaper in either mode.
hyprd passes the cover workspace to the lock client as `LOCK_COVER_WORKSPACE`.
The lock UI shows the still image unless Hyprland reports that the focused workspace is the cover workspace, it has no windows, no window is pinned, no special workspace is open, and no layer-shell surface sits above the background layer.
Until its first check returns, the lock surface on the focused monitor stays clear, and other monitors show the still; the still appears if the check fails or takes longer than 1 second.
After the first check, each Hyprland window, workspace, monitor, and layer event shows the still and starts a new check, and a passing check hides the still again after 500 ms.

### Browser

```bash
hyprd browser launch
hyprd browser open <url>
hyprd browser slot <snapshot> <1..8> <url>
hyprd browser windows [--all]
hyprd browser snapshot [--all | <name> [active|ws<N>|largest|index]]
hyprd browser show <name>
hyprd browser list
hyprd browser restore <name> [--force] [--group <name>] [--ws <n>] [--dry-run]
```

Browser snapshots are the Firefox layout primitive for sessions.
Each workspace session gets one Firefox window, and all windows share the default Firefox Developer Edition profile, with its cookies, logins, extensions, and shortcuts.
The normal flow is:

1. Arrange the Firefox window and its tab groups.
2. Save it with `hyprd browser snapshot <name>`, or save every configured workspace window with `hyprd browser snapshot --all`.
3. Reference it in `cmds/config/hyprd.yaml` as `browser: <name>`, shorthand for `browser: {snapshot: <name>}`.
4. Open the session with `hyprd layout <session>`, or let `hyprd init` open all init sessions at boot.

Session layouts that use a browser must name a snapshot.
If you haven't saved it yet, the session opens a new-tab window tagged with that name.
hyprd saves each snapshot in `$XDG_STATE_HOME/hyprd/browser-sessions/<name>/snapshot.yaml` (default `~/.local/state/hyprd/browser-sessions/<name>/snapshot.yaml`).
The snapshot stays on this machine and out of Git.
Its `tabs` list holds loose URLs and `group:` blocks in tab-bar order, after an optional `pinned` list.

Command meanings:

- `launch` restores the active session's snapshot and focuses it, swapping a parked shadow into view; it fails if the restore fails.
  - Without a snapshot, it opens a new-tab window; `hyprd three-body browser` uses it.
- `open` opens a URL in the current workspace's Firefox, swapping a parked shadow into view first.
  - When the workspace has no Firefox, it opens a new window instead of using another workspace's.
- `slot` loads an http or https URL in numbered tab n of the current workspace's Firefox, then focuses it like `open`.
  - The workspace's active session must use the snapshot, and its Firefox must be the window hyprd tracks for it.
  - When monocle parks that window on the workspace's `special:mono<n>`, monocle shows it and stays active.
  - Tabs count like Alt+1–8 (`hyprd tab`): pinned tabs count, and tabs in collapsed groups are skipped.
  - It fails on a missing tab or a window ID or layout tag mismatch, and never opens, moves, or restores a tab or window.
  - When the tab already shows the URL, it only selects the tab.
  - A tab Firefox has not loaded yet gets the URL once its session restore starts, and the command fails after 2 seconds without it.
  - Firefox refuses it while another bridge request that changes windows is running.
- `windows` lists live windows with workspace, layout tag, tab count, and groups.
  - Without `--all`, it hides single-tab blank or new-tab windows.
- `snapshot` saves a live window to its `snapshot.yaml` and tags the window with the snapshot name.
  - The default `active` selector takes the focused Firefox, else the current workspace's, including a parked shadow.
  - `ws<N>` and `--all` prefer the window already tracked for that snapshot.
  - `--all` saves one window for each workspace whose session configures a snapshot.
  - When the window has tab groups, only grouped tabs are saved.
  - Capture strips HTTP(S) query strings and fragments so restored tabs load app defaults.
- `show` prints the saved `snapshot.yaml`.
- `restore` opens the snapshot as a new window, or moves its open window to the target workspace.
  - It never changes the focused workspace.
  - As the workspace's third tiled window, it takes the session's slave or shadow role unless another Firefox window is already tiled there.
  - `--force` resets the open window in place, and `--group <name>` replaces or adds one tab group in it.
  - `--ws <n>` overrides the target workspace, and `--dry-run` reports the action without taking it.

hyprd drives Firefox through a user-only Unix socket at `$XDG_RUNTIME_DIR/hyprd-firefox.sock`, served by `system/usr/lib/firefox-developer-edition/firefox.cfg`.
The bridge starts only when `hyprd.ipc.enabled` is set, as `config/firefox/user.js` does, and skips headless and OpenCode agent profiles.
`windows`, `snapshot`, and `slot` fail when the bridge is down.
`restore` starts Firefox when hyprd's profile is not running, fails when Firefox runs without the bridge, and never restarts Firefox.
hyprd tracks restored windows by Hyprland address and Firefox window ID, so page-title changes do not lose them; title matching only pairs untracked windows.

### Dictation

```bash
hyprd dictate                # toggle Hex dictation near the text cursor
```

Super+' runs `hyprd dictate`, which reads the focused app's text-cursor box through the `caret` Hyprland plugin's `hyprctl caret` command.
It puts Hex's pill above the cursor, or below it near the top edge, and clamps it to the focused monitor's usable area.
Without a caret on that monitor, it uses the pointer; without a focused monitor, it runs a plain toggle.
XWayland apps (including Spotify and Zoom) and rofi report no caret.

Positioning needs Hex's patched `--hud-at` option ([anomalyco/hex#1320](https://github.com/anomalyco/hex/issues/1320)); a stock Hex that refuses it falls back to a plain toggle.
Build the plugin with `dctl update plugin`; see [plugin rebuilds](../dctl/README.md#command-and-tool-rebuilds).

Apps report their text-cursor boxes only while an input method is registered, so the daemon holds a passive input method in `ime/`.
It never grabs the keyboard or types.
It answers each input-method `done` with an empty `commit(serial)` so Hyprland acknowledges text-input state; Chromium/Electron withhold cursor boxes until that acknowledgement arrives.

### Voice

```bash
hyprd voice                  # pause or resume the cogikyo voice loop
```

Super+Shift+' runs `hyprd voice`, as does the voice button in eww's audio pill unless it shows the [handset](../ewwd/README.md#voice).
The handset runs `cogictl voice off --wait=1s` directly so a click just after a call ends cannot start room listening.

If `cogictl voice call` reports `phone` or `unknown`, `hyprd` runs `cogictl voice off --wait=1s` to silence the room and end any phone call, even while the phone reconnects.
If the controller does not reply within a second, `cogictl` sends pause and hush directly.

With no phone call or an older `cogictl`, the shortcut toggles the room.
It pauses hearing and hushes speech when cochlea reports `listening` and thalamus does not report `hushed`; otherwise it resumes both.
Repeated resume requests do nothing while the first is still running.

### Screenshot

```bash
hyprd screenshot              # region screenshot to clipboard (wayfreeze + grim)
hyprd screenshot annotate     # region screenshot → satty annotation → clipboard
```

### Notifications

```bash
hyprd notify hook opencode            # read OpenCode notify JSON from argv/stdin
hyprd notify kitty-finish <command>   # emit kitty command-finish notification
hyprd notify invoke <id>              # run a notice's action and focus route
hyprd notify close <id>               # close a notice
hyprd notify replay <id>              # rerun a closed notice's route, or focus its app; it stays closed
hyprd notify dismiss                  # close the toast; a pinned toast only collapses (Alt+X)
hyprd notify clear                    # close every open notice, pinned ones included
hyprd quiet [on|off|status]           # hold toasts and silence sounds
hyprd subscribe notifications         # stream the bell pill and notification history
```

Hyprd is the session's notification server: it owns `org.freedesktop.Notifications`, and `hyprd status` reports whether it is the `owner` or `queued` behind another server.
`share/dbus-1/services/org.freedesktop.Notifications.service` lets D-Bus start `hyprd.service` when an app notifies before hyprd runs.
App notices and hyprd's own notices share one store, `$XDG_STATE_HOME/hyprd/notify.json`, which keeps up to 100 open notices, the last 30 closed ones, and quiet across restarts.

A notice stays open and counts in the bell until you act on it or close it, its sender closes it, or you focus the window that `notify.action_focus_apps` routes it to.
Its toast collapses when the toast time passes; transient notices and hyprd's short feedback, such as kitty command finishes, close then instead.
Pinned notices, such as OpenCode waits and health or setup prompts, toast until acted on or dismissed.
Quiet, share mode, and the full lock hold new toasts; on resume, the newest held notice toasts and the rest stay open.
Sounds play during the full lock but not under quiet or share mode.
The bell pill shows the toast's icon and summary with no bell beside it; once the toast has collapsed, it shows the icon and summary of the newest open notice.
With nothing open, or while quiet or share mode holds toasts, it shows only a bell, which is slashed under quiet.
Hovering the pill extends the message to the left on one line, appends any body to the summary, and adds the count of open notices.
A click on the pill opens a list inside it: the open notices, aligned right, then the closed ones under History.
A second click or leaving the pill closes the list.
With notices open, a right click on the pill closes the notice it shows, even a pinned one; with none open, a right click toggles the list.
A middle click anywhere on the pill toggles quiet.
In the list, a click on an open notice acts on it and closes the list, and a right click closes that notice.
A click on a closed notice that can replay runs `hyprd notify replay` and closes the list; the notice stays closed.
The compact bar opens the same list in the `notice-history` window, which closes when the pointer leaves it.

OpenCode events are `start`, `complete`, `lane`, `idle`, `permission`, `question`, `error`, and `viewed`; `viewed` clears the pane's notices.
The configured `lane` event shows a green 2.5-second toast and plays `civ6-notification`.
An OpenCode notice's summary is the request's `title`, or an event label such as `Jobs done` when the title is empty.
Its body is the first line of the request's `message`.
Hyprd tags OpenCode notices with desktop-entry `opencode`, and stores them and plays their sounds while locked.
The [TUI plugin](../../../config/opencode/plugins/README.md#hyprd) owns reminder timing; hyprd applies no idle backoff.

### System health

The daemon records process and systemd samples only on its minute timer, preserves that schedule across restarts, and evaluates health hourly.
It watches CPU use grouped by executable and working directory, steady memory growth, sustained system RAM use, per-user tmpfs quota, restart loops, failed system and user units, zombies, and journal noise.
A `cpu` finding opens when a group averages 0.5 cores over the hour, or 1 core for the shared OpenCode server.
`hyprd health` evaluates recorded history, up to a minute old, without sampling; failed units and quotas are queried live.
With a `--window` under an hour, it records and notifies nothing.
After a restart, it errors until the first sample.
A zombie counts after two consecutive samples find it unreaped.
Children of `opencode-pty` are excluded: it keeps zombies until command eviction to prevent PID reuse.
System RAM use is `(MemTotal - MemAvailable) / MemTotal`.
A `ram` finding opens when the latest 10 samples are all at or above 80%, and resolves only when all 10 are below 75%.
Quota checks read this user's usage and hard limits on `/tmp` and `/dev/shm` with `quotactl_fd`; `df` reports the whole tmpfs.
A `quota` finding opens at 75% of the limit and resolves below 70%.
Existing quota findings stay open if either read fails or either mount is at least 70% but below 75%.

```bash
hyprd health                                       # evaluate now and print open findings
hyprd health investigate [--dry-run] [id...]       # investigate selected findings (default: all open)
```

Findings and evidence are logged as `open` and `resolve` events in `$XDG_STATE_HOME/hyprd/health/findings.jsonl` (default `~/.local/state/hyprd/health/findings.jsonl`).
`--dry-run` prints the investigation route and prompt without opening it.

The monitor only reports; it does not apply fixes.
Only newly opened findings trigger a notification with an **Investigate** action.
Choose it to focus the dotfiles workspace and open OpenCode with the findings as an overlay on the agents kitty's `learn` tab.
Quitting OpenCode closes the overlay.

### VPN

```bash
hyprd vpn Trend            # toggle full/split; off goes to full
hyprd vpn Trend split      # keep it up; only the profile's routes use the tunnel
hyprd vpn Trend full       # keep it up; all traffic and DNS use the tunnel
hyprd vpn Trend off        # disconnect and stop keeping it up
hyprd vpn Trend status     # mode (split, full, or off) and connection state
hyprd vpn install Trend    # load staged .nmconnection into NetworkManager
hyprd vpn install          # load all configured staged VPN profiles
hyprd vpn install Trend --no-replace
hyprd vpn install Trend --reset-secrets
hyprd vpn export Trend     # stage the live system keyfile, autoconnect off
hyprd vpn status           # active VPN summary
hyprd vpn list             # list NetworkManager VPN connections
```

`up` aliases `full`, `down` aliases `split`; both enable the keeper.
Shell aliases: `uvpn` (full), `dvpn` (split), `ovpn` (off).

The profile stores the mode: `connection.autoconnect=no` means off; otherwise `ipv4.never-default=yes` means split and `no` means full.
The system `vpn-keep.timer` retries inactive VPNs with autoconnect enabled about once a minute; `off` disables those retries.
Switching between split and full reconnects the tunnel (about 10 seconds with L2TP).
The bar's VPN icon lights only while a VPN carries the IPv4 default route.

Configured VPN profile paths live in `cmds/config/hyprd.yaml` under `vpn.connections`.
`hyprd vpn install` copies a complete staged profile to `/etc/NetworkManager/system-connections/<name>.nmconnection` as root-owned mode 600, loads it, and checks that NetworkManager knows its UUID; an incomplete profile requires an existing connection.
It prompts for a missing VPN password or IPsec PSK, stores and verifies the secrets in NetworkManager, then deletes the staged copy after success.
`hyprd vpn export` stages the live keyfile through sudo, preserving routes and secrets but setting `autoconnect=false` so imports start off.
Run `dctl secrets sync`, then delete the staged file.

### Query and subscribe

Used by eww widgets and OpenCode for real-time state.

```bash
hyprd query [topic]      # get state as JSON (workspace|hidden|split|display|three-body|all)
hyprd subscribe [...]    # stream events (workspace split view navigate notifications)
hyprd view               # recompute which Kitty panes are in view
```

`view` reports panes in active Kitty tabs on visible workspaces, regardless of focus.
Panes whose view cannot be mapped are omitted.
Kitty's tab bar sends `view` on tab switches because Hyprland emits no event for them.
`navigate` targets a TUI with `kitty_pid`, `kitty_pane_id`, and `session_id`; it is a request, not replayed state.

`hyprd query display` returns the widest non-mirrored monitor's `monitor` name, `description`, and `ppi`, the resolved `profile` with its eww `layout` and `font_size`, and `hidden` (share mode or full lock is active).
Copy `description` into a profile's `match` to pin a screen to it.

### Display profiles

`displays` in `cmds/config/hyprd.yaml` is an ordered list; the first profile whose `match` holds for the widest monitor wins, and the last profile is the fallback.
A `match` holds when every field it sets holds: `description` equals Hyprland's monitor description, `min_width` is at most the mode width in pixels, and `min_ppi` is at most the horizontal pixel density.
A monitor without a usable physical size has no density, so `min_ppi` never matches it; this covers EDIDs that report 0 or only an aspect ratio, as TVs often do.
Each profile sets the eww window set (`eww`), unlocked GLava (`glava`), Kitty's `font_size`, `split` presets, `gaps_out`, `monocle` sizing, and `shadow`, each with normal and share variants where they apply.
`shadow` sets Hyprland's shadow `range` and `color_inactive`, and the alpha (`active_alpha`) of the active shadow, whose hue follows `hyprd accent`.
Split presets, narrowest master first, are `narrow`, `even`, `broad`, `wide`, and `mobile`; only `even` and `wide` are required, and an unset preset falls back to the workspace's start, then `even`.
Top-level `split` sets each workspace's start: `default`, overridden by number under `workspaces`.

On a profile change, hyprd applies the gaps and shadow, reseeds and refreshes the split, and restarts eww if the window set or monitor changed.
It writes the font size to `~/.local/state/hyprd/kitty.conf`, which `config/kitty/kitty.conf` includes, and runs `load-config` on every `/tmp/kitty-<pid>` socket.
Reloading the config, unlike `set-font-size`, also moves the size that new OS windows and the font-size reset use.
A Kitty that starts before hyprd has ever written the file logs the missing include and uses 17.
Edits to `hyprd.yaml` apply live through the same path.

eww integration:

```yuck
(deflisten hyprd `hyprd subscribe workspace split`)
(label :text {hyprd?.workspace?.current ?: "?"})
```

## Configuration

`cmds/config/hyprd.yaml` — overrides compiled defaults for:

- `background` — mpvpaper display, video, and socket; `hyprd bg` owns the mode
- `init` — network wait and initial workspace
- `notify` — sounds, toast times, accent styles, focus routes, and filters
- `displays` — [display profiles](#display-profiles)
- `tabs` — kitty tab profiles (editor, agents, leadpier)
- `sessions` — layouts grouped by workspace and keyed by name; `init: true` launches on boot in workspace order (at most one per workspace); `after: <session>` opens right after that init session finishes opening
- `open.workspace` — fallback workspace for session directories outside configured projects

The window roles referenced by session bodies come from the compiled `ThreeBody` map in `cmds/internal/config/hyprd.go`.
