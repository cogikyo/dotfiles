# ewwd

System utilities daemon for eww statusbar integration. Uses a provider-based architecture where each provider monitors a system resource and pushes updates to subscribers over a Unix socket.

## Commands

```bash
ewwd                     # start daemon (foreground, auto-opens eww windows)
ewwd open                # reload eww config and reopen configured windows
ewwd status              # check if running
ewwd status --json       # full state dump
```

When opening, ewwd selects `windows.full` or `windows.compact` from `cmds/config/ewwd.yaml` using [hyprd's display selection](../hyprd/README.md#query-and-subscribe), falling back to `full` if hyprd is unavailable.
With `--no-open`, startup opens widgets only if hyprd reports `hidden=false`.
Hyprd requests `ewwd relayout` when the layout or monitor changes; it restarts eww only while widgets are open.
`ewwd close` restarts eww empty.

### Query and subscribe

```bash
ewwd query               # all state as JSON
ewwd query audio         # specific provider

ewwd subscribe audio music  # stream events (for eww deflisten)
```

eww integration:

```yuck
(deflisten ewwd `ewwd subscribe audio music date weather`)
(label :text {ewwd?.audio?.sink?.volume ?: "?"})
```

### Actions

Triggered by eww button clicks and scroll events.

```bash
# Audio
ewwd action audio toggle_mute <sink|source> # toggle mute
ewwd action audio cycle_device <sink|source>
ewwd action audio change_volume sink up   # adjust by audio.volume_step
ewwd action audio set_volume sink 60      # set a volume, capped at sink_max or source_max
ewwd action audio reset_volume both       # reset preset volumes
ewwd action bluetooth toggle              # connect or disconnect headphones
ewwd action bluetooth reconnect           # explicitly reconnect headphones
ewwd action snapcast volume <client> 80   # set one Snapcast speaker's volume
ewwd action snapcast mute <client> true   # mute or unmute one Snapcast speaker

# Music (Spotify)
ewwd action music play                    # start playback
ewwd action music pause                   # pause playback
ewwd action music toggle                  # play/pause
ewwd action music next                    # next track
ewwd action music previous                # previous track
ewwd action music volume up [0.05]        # increase volume
ewwd action music volume down [0.05]      # decrease volume
ewwd action music seek up                 # seek forward 10s
ewwd action music seek down               # seek backward 10s

# Timer/Alarm
ewwd action timer timer start             # start countdown
ewwd action timer timer reset             # stop and reset to 01:30
ewwd action timer timer up <minutes>      # add minutes
ewwd action timer alarm start             # start alarm countdown
ewwd action timer alarm reset             # stop and reset to +6 hours
ewwd action timer alarm up <minutes>      # add minutes

# Backlight
ewwd action backlight set 40%             # percent, clamped to 1–100
ewwd action backlight step <up|down>      # ±2%, coalesced

# Disk
ewwd action computer refresh              # scan scratch, Trash and cache sizes

# Weather
ewwd action weather refresh               # refetch unless fetched <10m ago
```

The speaker and microphone controls use left-click to toggle mute, middle-click to cycle devices, right-click to open `pulsemixer`, and scroll to adjust volume.
While `audio.snapcast.sink` is available, the speaker control cycles only between it and the tracked headphones.
Otherwise cycling skips disconnected ports and output monitors, and keeps each device's volume and mute state.
When the tracked headphones' wear state changes, putting them on selects their Bluetooth sink once it appears.
Taking them off or disconnecting while worn selects the first available sink in `audio.fallback_sinks` (Snapcast, then HDMI).
Source switching is limited to `audio.headphones_source` (AirPodsVoice) and `audio.fallback_source` (Den), leaving other defaults alone.
The headphones source requires worn headphones and, if configured, a listed `audio.headphones_upstream` (AirPodsHiRes).
Manual source cycling pins the choice unless the headphones source is no longer wanted; it then switches to the fallback, since AirPodsVoice without its upstream records silence.
Unknown wear state, other disconnects, and connecting while not worn leave the default sink alone, including across an ewwd restart.
Cycling the sink by hand cancels a pending switch to the headphones.
With `audio.snapcast.sink` as the default, right-click on the speaker control in the `music` window grows the audio pill downward with speaker controls instead of opening `pulsemixer`.
A second right-click closes them, and so does moving the pointer off the pill.
The first row controls the sink's volume and mute; the remaining rows control each connected client from `audio.snapcast.rpc`.
The compact `bar` has no room to grow, so its right-click still opens `pulsemixer`.
The `audio` signal's `sink_kind` is `group` for the Snapcast sink, `headphones` for a Bluetooth sink, and `speaker` otherwise.
Each Snapcast speaker's `kind` is `node` for a client on a `node-*` host, `tv` for a client on this host, and `speaker` otherwise.
The bar picks each control's icon from these kinds.
Volume actions publish the requested volume at once and coalesce pending writes per control, hiding older readbacks until those writes finish.
Audio volume writes target the last observed default PipeWire node; when a refresh sees a new default, it drops queued writes but does not cancel a write already in flight.
Snapcast requests time out after 2 s; ewwd then reconnects and resends the volumes and mutes still waiting.
Rejected action requests print `error: …` and exit 1.
Audio volume and Snapcast actions return silently when accepted; failures after acceptance go to the daemon log.
If the tracked headphones stay connected and not worn for 10 minutes, ewwd disconnects them to save battery.
Each new connection restarts the countdown, since the headphones can reconnect on their own while off-head.
In `pulsemixer`, F1 selects outputs and F2 selects inputs; both controls open its default output tab.

Brightness changes made outside these actions, such as the brightness keys, open the `backlight-osd` window for 1.5 s while any widgets are open.

## Providers

| Provider  | Source              | Data                                       |
| --------- | ------------------- | ------------------------------------------ |
| audio     | WirePlumber         | default sink/source volume, mute, identity |
| snapcast  | snapserver JSON-RPC | connected speakers, volume, and mute       |
| bluetooth | BlueZ D-Bus         | tracked headphone connection and battery   |
| voice     | `vagus`, `cogictl`  | hearing, hush, thalamus hold, phone call   |
| music     | Spotify             | playback, Canvas, history, queue           |
| network   | /proc/net/dev       | upload/download speeds                     |
| date      | time                | time, date, clockface icons, weeks alive   |
| clock     | time                | wall-aligned hour, minute, second          |
| computer  | proc/sys/statfs, du | RAM, disk, CPU temperature, folder sizes   |
| battery   | sysfs power_supply  | charge, AC state, time to empty or full    |
| backlight | sysfs backlight     | brightness percent; OSD on key changes     |
| cycle-5   | time                | wall-aligned scalar display cycle          |
| cycle-6   | time                | wall-aligned scalar display cycle          |
| weather   | OpenWeatherMap API  | temperature, conditions, moon phase, wind  |
| timer     | internal            | countdown timer and alarm                  |

Each provider implements the `providers.Provider` interface and runs in its own goroutine. Providers that support user interaction also implement `providers.ActionProvider`.

### Disk

Right-click the disk in the full layout to measure the readable contents of `/tmp/opencode`, Trash and `~/.cache`.
The refresh icon replaces the disk until the scan finishes. Further right-clicks do nothing while it runs.
Hover shows the last successful scan's sizes and age (hours:minutes), even if a later scan failed.
After `ewwd` restarts, the sizes stay hidden until the next successful scan.
The disk gauge updates every second without running `du`.

### Voice

`voice` publishes `{"mode": ...}` for the voice button in the audio pill.
Local hearing and hush events expire after 25 s.
Missing hearing gives `down`, and dictation always gives `dictating`.
While listening, hush off gives `listening`, hush on gives `hushed`, and missing hush gives `thalamus-held` if thalamus has a hold, otherwise `thalamus-down`.
The hold comes from `cogictl organ status <host> --json` at startup and every 25 s without hush; failed reads count as no hold.
A missing `vagus` gives `absent` and the bar hides the icon.

While hearing is paused, `ewwd` checks `cogictl voice call` every 3 s.
Only a `phone` reply within 2 s shows the handset (`phone`), including while connecting or reconnecting.
Any other reply, error or timeout gives `paused`.
Leaving `paused` or losing the hearing signal discards the last reply and any pending check.

The handset shows what a click would stop, not whether the phone microphone is in use.
It runs `cogictl voice off --wait=1s` even if the call just ended.
All other voice icons and Super+Shift+' run `cogictl voice toggle`.
This stops a call or a start in progress and toggles room listening when the controller is idle.
If the state is uncertain, it stops voice.

### Music

Playback state comes from Spotify through playerctl; a hidden Spotify Connect observer supplies the active device's history and queue without appearing as a player.
Canvas and Connect access tokens use `sp_dc`, and Connect client tokens also need `sp_t` from Firefox; log into `open.spotify.com` in Firefox to refresh the cookies.

- `canvas_path`: local MP4 path for the current track's Canvas, or an empty string when unavailable.
- `history`: up to five previous tracks, newest first.
- `queue`: up to five upcoming tracks in playback order.

Each history or queue entry has `title`, `artist`, and `art_url` fields.
Canvas frames publish on a separate `canvas` topic as `{"frame": "<path>"}`, with an empty path when no Canvas plays, so frame ticks never republish `music`.

### Weather

The location comes from the public IP through ip-api.com.
How often ewwd looks it up depends on `form` in `/etc/dctl/machine`.
A desktop, or a machine with a missing or invalid record, looks it up once at startup and falls back to `LAT LON` in `~/.local/.location`.

On a laptop, each poll and each `refresh` looks up the location before fetching.
With a NetworkManager VPN on the IPv4 default route, lookup is skipped to avoid the VPN server's city.
Each successful lookup is saved to `~/.cache/ewwd/location`.
A skipped or failed lookup keeps the last known location; with none yet, as after a restart, ewwd reads `LAT LON` from `~/.cache/ewwd/location`, then from `~/.local/.location`.
`refresh` runs in the background and does nothing while another fetch runs or when the last successful fetch is under 10 minutes old.

## Configuration

`../config/ewwd.yaml` contains provider settings, API keys, and poll intervals.

`ewwd` also reads the canonical tracked Bluetooth address from `hyprd.yaml`.

## Structure

```
ewwd/
├── daemon.go            # lifecycle, provider coordination, command handler
├── main.go              # CLI entry, command routing to daemon socket
├── providers/           # audio, clock, computer, cycles, music, and other state sources
└── state.go             # generic thread-safe state store
```
