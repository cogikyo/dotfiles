# keys

Read-only Svalboard keymap viewer with app bind overlays.

`keys` is a Go HTTP server at `127.0.0.1:42070` that serves the page from `cmds/cmd/keys/`.

## Inputs

- Board definition: `share/keyboards/svalboard.json`, the Vial definition with matrix positions and custom keycodes.
- Keymap: `share/keyboards/svalboard.vil`, the Vial export with layers, layout options, and tap dances.
- Hyprland: live compositor binds from IPC, excluding submaps and Corne binds.
- kitty: its config loader, including defaults, `kitty.conf`, and included files.
- Neovim: headless Neovim loading the user config; global normal-mode maps only, without buffer-local maps.
- OpenCode: defaults and scopes from the installed binary, literal plugin `bind` values (including id-less inline binds) in `opencode/plugins/**/*.ts{,x}`, and command-ID overrides from the user config's `opencode/cli.json`.

An id-less plugin bind uses the ID of a named command with the same title in the same file, or its title when no match exists.

## Open

Press `Super+H` to toggle the floating Chromium app, or open `http://127.0.0.1:42070/` in a browser.
The shortcut is in `config/hypr/binds.lua`; the `keymap` window rule is in `config/hypr/hyprland.lua`.
The user unit is `config/systemd/user/keys.service`.

## Controls

Select an app, a layer, and a modifier combination with the buttons.
The **Keys** view shows the keymap without app overlays; **scoped** adds context-specific app binds when available.

- `Tab` / `Shift+Tab`: cycle apps forward / backward.
- `1`–`9`: select layers by their visible order, not their layer number.
- `[` / `]`: cycle modifier combinations backward / forward in an app view.
- Hold modifiers: preview that combination if it is available; release them to restore the selection.
- Click a prefix key marked `›`, or type its unmodified key, to view the next keys in a sequence.
- `Esc` / `Backspace`: go up one prefix level; the breadcrumb buttons return to an earlier prefix or the root.

The **Keys** view shows the [stats](#stats) controls and lists below the board.
The keyboard controls above are off while the session name field has focus.

- **Record** / **Pause** / **Resume**: start, pause, or continue the session.
  - The session name field names the session; `Enter` applies a new name while recording.
- **Reset**: archive the session into **Sessions** and clear it.
- **Clear all**: erase the session and the history; it asks for a second click.
- **Presses** / **Backspaced** / **Off**: select what heats the board for the selected layer.
  - Heat has four bands; one press puts a key in the lowest band.
  - Press heat compares each key with the most-pressed key on that layer.
  - Backspaced heat is a key's [backspaced](#stats) share of its presses, for keys with 5 or more presses.
- Click a row in **Sessions** to show that session on the board and in the lists.
- Hover a key to see its press and backspaced counts; the layer buttons show presses per layer.

**Backspaced keys** ranks keys by backspaced share and groups them by layer.
**Symbols** ranks printed symbols by presses, and **Binds** ranks Hyprland binds by presses and shows their misfires.

## Stats

Stats records per-session Svalboard keystroke counts without reading `/dev/input/event*` or joining the `input` group.
While recording, `keys` reads key events from the Svalboard QMK console (`if03` hidraw) and mouse-mode time and clicks from its shared HID node (`if02`).
When recording starts, it reads the live keymap once over Vial (`if01`, VIA get commands only) to credit each press to its layer and to report keys that differ from `share/keyboards/svalboard.vil`.
All hidraw nodes stay closed while idle, paused, or under a Hyprland session lock, and lock detection fails closed, so typed passwords are never read.

Only aggregate counters are stored, in `$XDG_STATE_HOME/keys/stats.json` (default `~/.local/state/keys/stats.json`, directory `0700`, file `0600`).
No key order, per-key timestamps, or n-grams reach disk, logs, or HTTP; backspace attribution uses a 16-key in-memory buffer that focus changes, clicks, navigation keys, shortcuts, and 4 s of idle clear.
The `/api/stats` routes answer only loopback requests and reject requests from other sites' pages.
A session that was recording when `keys` stopped restores as `paused`, so recording never starts without user action.

Two counts follow rules the window does not show:

- **Backspaced:** a run of up to 5 backspaces credits only the earliest key it removed.
  - Longer runs and a held backspace count as bulk deletes and credit no key.
- **Misfire:** a different bind of the same kind, such as another workspace switch, within 2 s charges the first bind.
  - A non-modifier key press, click, or pointer motion in between cancels it; focus changes do not.

## Update the keymap and names

After changing the keymap in Vial, re-export it over `share/keyboards/svalboard.vil`.
The server reads the definition and export on each state request, and the page polls for changes without a restart or reload.
App extraction is cached until watched config files or binaries change; Hyprland binds are read on each request.

`cmds/cmd/keys/names.js` holds curated bind names under each app ID, keyed by the original extracted label.
Each entry's `name` supplies the short label, and its optional `about` supplies hover text.
Reload the page after changing this file.

## Rebuild and restart

Run `dctl update --only keys` as your normal user to rebuild.
This builds from the working tree, installs `~/.local/bin/keys`, and restarts `keys.service` only when the binary is replaced.
To restart it separately, run `systemctl --user restart keys.service`.
